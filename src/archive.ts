import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";
import { expandLocalPath } from "./local.js";
import { runSshScript } from "./ssh.js";
import type { RemoteTarget } from "./types.js";

const execFileAsync = promisify(execFile);

export type CompressFormat = "zip" | "tar.gz" | "tar.bz2" | "tar.xz" | "tar" | "7z" | "gz";

export interface CompressResult {
  ok: boolean;
  outputPath: string;
  name: string;
  size: number;
  format: CompressFormat;
}

export interface ExtractResult {
  ok: boolean;
  destDir: string;
  archiveName: string;
  extractedCount?: number;
}

const ARCHIVE_COMPRESS_PY = [
  "import gzip, json, os, shutil, subprocess, sys, tarfile, zipfile",
  "",
  "src = os.path.abspath(os.path.expanduser(sys.argv[1]))",
  "fmt = sys.argv[2].strip().lower()",
  "out_dir = os.path.abspath(os.path.expanduser(sys.argv[3]))",
  "out_name = sys.argv[4].strip()",
  "",
  "if not os.path.exists(src):",
  '    sys.stderr.write("Source path does not exist: " + src + "\\n")',
  "    sys.exit(2)",
  'if not out_name or out_name in (".", "..") or "/" in out_name or "\\\\" in out_name or "\\x00" in out_name:',
  '    sys.stderr.write("Invalid archive filename\\n")',
  "    sys.exit(2)",
  "",
  "os.makedirs(out_dir, exist_ok=True)",
  "out_path = os.path.join(out_dir, out_name)",
  "if os.path.lexists(out_path):",
  '    sys.stderr.write("Target archive already exists: " + out_name + "\\n")',
  "    sys.exit(3)",
  "",
  "is_dir = os.path.isdir(src)",
  "base_name = os.path.basename(src)",
  "src_parent = os.path.dirname(src)",
  "",
  'if fmt == "gz":',
  "    if is_dir:",
  '        sys.stderr.write(".gz only supports single files; use .tar.gz for folders\\n")',
  "        sys.exit(2)",
  '    with open(src, "rb") as fin, gzip.open(out_path, "wb", compresslevel=6) as fout:',
  "        shutil.copyfileobj(fin, fout, 1024 * 1024)",
  'elif fmt == "zip":',
  "    with zipfile.ZipFile(out_path, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:",
  "        if is_dir:",
  "            for root, dirs, files in os.walk(src):",
  "                rel_root = os.path.relpath(root, src_parent)",
  "                if not dirs and not files:",
  '                    zf.writestr(rel_root.rstrip("/") + "/", b"")',
  "                for fn in files:",
  "                    fp = os.path.join(root, fn)",
  "                    if os.path.abspath(fp) == os.path.abspath(out_path):",
  "                        continue",
  "                    if os.path.islink(fp):",
  "                        continue",
  "                    arcname = os.path.relpath(fp, src_parent)",
  "                    zf.write(fp, arcname)",
  "        else:",
  "            zf.write(src, base_name)",
  'elif fmt in ("tar", "tar.gz", "tar.bz2", "tar.xz"):',
  '    mode_map = {"tar": "w", "tar.gz": "w:gz", "tar.bz2": "w:bz2", "tar.xz": "w:xz"}',
  "    out_abs = os.path.abspath(out_path)",
  "    def _filter(ti):",
  "        return ti",
  "    with tarfile.open(out_path, mode_map[fmt]) as tf:",
  "        if is_dir:",
  "            def _add_dir(cur_path, arc_prefix):",
  "                tf.add(cur_path, arcname=arc_prefix, recursive=False)",
  "                for entry in sorted(os.listdir(cur_path)):",
  "                    full = os.path.join(cur_path, entry)",
  "                    if os.path.abspath(full) == out_abs:",
  "                        continue",
  "                    child_arc = arc_prefix + '/' + entry",
  "                    if os.path.isdir(full) and not os.path.islink(full):",
  "                        _add_dir(full, child_arc)",
  "                    else:",
  "                        tf.add(full, arcname=child_arc, recursive=False)",
  "            _add_dir(src, base_name)",
  "        else:",
  "            tf.add(src, arcname=base_name, recursive=False)",
  'elif fmt == "7z":',
  '    bin7z = shutil.which("7z") or shutil.which("7zz") or shutil.which("7za")',
  "    if not bin7z:",
  '        sys.stderr.write("7z CLI not found (install p7zip / sevenzip or choose .zip / .tar.gz / .tar.xz)\\n")',
  "        sys.exit(2)",
  '    proc = subprocess.run([bin7z, "a", "-y", out_path, base_name], cwd=src_parent, capture_output=True, text=True)',
  "    if proc.returncode != 0:",
  '        sys.stderr.write((proc.stderr or proc.stdout or "7z failed") + "\\n")',
  "        sys.exit(proc.returncode)",
  "else:",
  '    sys.stderr.write("Unsupported format: " + fmt + "\\n")',
  "    sys.exit(2)",
  "",
  "st = os.stat(out_path)",
  'print(json.dumps({"ok": True, "outputPath": out_path, "name": out_name, "size": st.st_size, "format": fmt}))',
].join("\n");

const ARCHIVE_EXTRACT_PY = [
  "import bz2, gzip, json, lzma, os, shutil, subprocess, sys, tarfile, zipfile",
  "",
  "archive = os.path.abspath(os.path.expanduser(sys.argv[1]))",
  "dest = os.path.abspath(os.path.expanduser(sys.argv[2]))",
  "",
  "if not os.path.isfile(archive):",
  '    sys.stderr.write("Archive file not found: " + archive + "\\n")',
  "    sys.exit(2)",
  "",
  "os.makedirs(dest, exist_ok=True)",
  "dest_real = os.path.realpath(dest)",
  "name = os.path.basename(archive)",
  "lower = name.lower()",
  "count = 0",
  "",
  "def safe_join(base_real, member_name):",
  '    rel = member_name.lstrip("/")',
  "    target = os.path.realpath(os.path.join(base_real, rel))",
  "    if target != base_real and not target.startswith(base_real + os.sep):",
  '        raise ValueError("Blocked unsafe archive path: " + member_name)',
  "    return target",
  "",
  'if lower.endswith(".zip"):',
  "    with zipfile.ZipFile(archive, 'r') as zf:",
  "        for info in zf.infolist():",
  "            target = safe_join(dest_real, info.filename)",
  "            if info.is_dir():",
  "                os.makedirs(target, exist_ok=True)",
  "            else:",
  "                os.makedirs(os.path.dirname(target), exist_ok=True)",
  '                with zf.open(info, "r") as src_f, open(target, "wb") as dst_f:',
  "                    shutil.copyfileobj(src_f, dst_f, 1024 * 1024)",
  "                perm = (info.external_attr >> 16) & 0o777",
  "                if perm:",
  "                    try: os.chmod(target, perm)",
  "                    except OSError: pass",
  "                count += 1",
  'elif lower.endswith((".tar", ".tar.gz", ".tgz", ".tar.bz2", ".tbz2", ".tar.xz", ".txz")):',
  "    with tarfile.open(archive, 'r:*') as tf:",
  "        members = tf.getmembers()",
  "        for m in members:",
  "            safe_join(dest_real, m.name)",
  "        try:",
  '            tf.extractall(path=dest_real, filter="data")',
  "        except TypeError:",
  "            tf.extractall(path=dest_real)",
  "        count = len(members)",
  'elif lower.endswith((".tar.zst", ".tzst")):',
  '    tar_bin = shutil.which("tar")',
  '    zstd_bin = shutil.which("zstd")',
  "    if not tar_bin or not zstd_bin:",
  '        sys.stderr.write("tar + zstd CLI required to extract .tar.zst\\n")',
  "        sys.exit(2)",
  '    proc = subprocess.run([tar_bin, "--use-compress-program=zstd", "-xf", archive, "-C", dest_real], capture_output=True, text=True)',
  "    if proc.returncode != 0:",
  '        sys.stderr.write((proc.stderr or proc.stdout or "tar.zst extract failed") + "\\n")',
  "        sys.exit(proc.returncode)",
  'elif lower.endswith(".gz"):',
  '    out_file = os.path.join(dest_real, name[:-3] or (name + ".out"))',
  '    with gzip.open(archive, "rb") as fin, open(out_file, "wb") as fout:',
  "        shutil.copyfileobj(fin, fout, 1024 * 1024)",
  "    count = 1",
  'elif lower.endswith(".bz2"):',
  '    out_file = os.path.join(dest_real, name[:-4] or (name + ".out"))',
  '    with bz2.open(archive, "rb") as fin, open(out_file, "wb") as fout:',
  "        shutil.copyfileobj(fin, fout, 1024 * 1024)",
  "    count = 1",
  'elif lower.endswith(".xz"):',
  '    out_file = os.path.join(dest_real, name[:-3] or (name + ".out"))',
  '    with lzma.open(archive, "rb") as fin, open(out_file, "wb") as fout:',
  "        shutil.copyfileobj(fin, fout, 1024 * 1024)",
  "    count = 1",
  'elif lower.endswith(".7z"):',
  '    bin7z = shutil.which("7z") or shutil.which("7zz") or shutil.which("7za")',
  "    if not bin7z:",
  '        sys.stderr.write("7z CLI not found (install p7zip / sevenzip)\\n")',
  "        sys.exit(2)",
  '    proc = subprocess.run([bin7z, "x", "-y", "-o" + dest_real, archive], capture_output=True, text=True)',
  "    if proc.returncode != 0:",
  '        sys.stderr.write((proc.stderr or proc.stdout or "7z extract failed") + "\\n")',
  "        sys.exit(proc.returncode)",
  'elif lower.endswith(".rar"):',
  '    unrar = shutil.which("unrar")',
  '    unar = shutil.which("unar")',
  '    bin7z = shutil.which("7z") or shutil.which("7zz")',
  "    if unrar:",
  '        cmd = [unrar, "x", "-o+", "-y", archive, dest_real + os.sep]',
  "    elif unar:",
  '        cmd = [unar, "-f", "-o", dest_real, archive]',
  "    elif bin7z:",
  '        cmd = [bin7z, "x", "-y", "-o" + dest_real, archive]',
  "    else:",
  '        sys.stderr.write("unrar / unar / 7z CLI not found to extract .rar\\n")',
  "        sys.exit(2)",
  "    proc = subprocess.run(cmd, capture_output=True, text=True)",
  "    if proc.returncode != 0:",
  '        sys.stderr.write((proc.stderr or proc.stdout or "rar extract failed") + "\\n")',
  "        sys.exit(proc.returncode)",
  "else:",
  '    sys.stderr.write("Unsupported archive format: " + name + "\\n")',
  "    sys.exit(2)",
  "",
  'print(json.dumps({"ok": True, "destDir": dest_real, "archiveName": name, "extractedCount": count}))',
].join("\n");

function wrapShellForPython(pyCode: string): string {
  return `python3 - "$@" <<'PYEOF'\n${pyCode}\nPYEOF\n`;
}

export async function compressLocalPath(opts: {
  sourcePath: string;
  format: CompressFormat;
  outputDir?: string;
  outputName: string;
}): Promise<CompressResult> {
  const src = expandLocalPath(opts.sourcePath);
  const outDir = opts.outputDir ? expandLocalPath(opts.outputDir) : path.dirname(src);
  const { stdout } = await execFileAsync(
    "python3",
    ["-c", ARCHIVE_COMPRESS_PY, src, opts.format, outDir, opts.outputName],
    { timeout: 120000, maxBuffer: 4 * 1024 * 1024 }
  );
  return JSON.parse(stdout.trim()) as CompressResult;
}

export async function compressRemotePath(
  target: RemoteTarget,
  opts: {
    sourcePath: string;
    format: CompressFormat;
    outputDir?: string;
    outputName: string;
  }
): Promise<CompressResult> {
  const outDir = opts.outputDir?.trim() || path.posix.dirname(opts.sourcePath);
  const { stdout } = await runSshScript(
    target,
    wrapShellForPython(ARCHIVE_COMPRESS_PY),
    [opts.sourcePath, opts.format, outDir, opts.outputName],
    120000
  );
  return JSON.parse(stdout.trim()) as CompressResult;
}

export async function extractLocalArchive(opts: {
  archivePath: string;
  destDir?: string;
}): Promise<ExtractResult> {
  const arc = expandLocalPath(opts.archivePath);
  const dest = opts.destDir?.trim() ? expandLocalPath(opts.destDir) : path.dirname(arc);
  const { stdout } = await execFileAsync(
    "python3",
    ["-c", ARCHIVE_EXTRACT_PY, arc, dest],
    { timeout: 120000, maxBuffer: 4 * 1024 * 1024 }
  );
  return JSON.parse(stdout.trim()) as ExtractResult;
}

export async function extractRemoteArchive(
  target: RemoteTarget,
  opts: {
    archivePath: string;
    destDir?: string;
  }
): Promise<ExtractResult> {
  const dest = opts.destDir?.trim() || path.posix.dirname(opts.archivePath);
  const { stdout } = await runSshScript(
    target,
    wrapShellForPython(ARCHIVE_EXTRACT_PY),
    [opts.archivePath, dest],
    120000
  );
  return JSON.parse(stdout.trim()) as ExtractResult;
}
