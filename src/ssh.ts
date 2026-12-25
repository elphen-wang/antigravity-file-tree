import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { detectLanguage, sanitizeUploadName } from "./local.js";
import type {
  FileInfoResult,
  FilePreviewResult,
  FileStatEntry,
  ListDirResult,
  RemoteProfile,
  RemoteTarget,
  SearchHit,
  SearchTreeResult,
  StagedUploadResult,
  StatFilesResult,
  TreeEntry,
} from "./types.js";

const MAX_DIR_ENTRIES = 1500;
const MAX_SEARCH_HITS = 200;
const DEFAULT_MAX_BYTES = 1024 * 1024;
const MAX_NOTEBOOK_BYTES = 25 * 1024 * 1024;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_PDF_BYTES = 25 * 1024 * 1024;

const IMAGE_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

export function sanitizeTarget(target: RemoteTarget): {
  destination: string;
  port?: number;
  identityFile?: string;
  controlKey: string;
} {
  const host = (target.host || "").trim();
  if (!host || host.startsWith("-") || /[\s\0\r\n]/.test(host)) {
    throw new Error(`Invalid SSH host: "${target.host}"`);
  }

  const user = target.user?.trim();
  if (user) {
    if (user.startsWith("-") || /[\s\0\r\n@]/.test(user)) {
      throw new Error(`Invalid SSH user: "${target.user}"`);
    }
  }

  const destination = user && !host.includes("@") ? `${user}@${host}` : host;

  let port: number | undefined;
  if (target.port !== undefined && target.port !== null && String(target.port) !== "") {
    const p = Number(target.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      throw new Error(`Invalid SSH port: ${target.port}`);
    }
    port = p;
  }

  let identityFile = target.identityFile?.trim();
  if (identityFile) {
    if (/[\0\r\n]/.test(identityFile)) {
      throw new Error("Invalid SSH identityFile path");
    }
    if (identityFile.startsWith("~/")) {
      identityFile = path.join(os.homedir(), identityFile.slice(2));
    }
  }

  const controlKey = `${destination}|${port ?? ""}|${identityFile ?? ""}`;
  return { destination, port, identityFile, controlKey };
}

export function getControlPath(controlKey: string): string {
  const hash = crypto.createHash("sha256").update(controlKey).digest("hex").slice(0, 16);
  // Keep path short for macOS 104-byte Unix domain socket limit
  return path.join(os.tmpdir(), `agy-ft-${hash}.sock`);
}

export function buildSshBaseArgs(target: RemoteTarget, interactive = false): {
  sshArgs: string[];
  destination: string;
  controlPath: string;
} {
  const { destination, port, identityFile, controlKey } = sanitizeTarget(target);
  const controlPath = getControlPath(controlKey);

  const sshArgs: string[] = [];
  if (interactive) {
    sshArgs.push("-tt");
  } else {
    sshArgs.push("-o", "BatchMode=yes");
  }
  sshArgs.push(
    "-o",
    "ConnectTimeout=8",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ControlMaster=auto",
    "-o",
    "ControlPersist=120",
    "-o",
    `ControlPath=${controlPath}`
  );
  if (port) sshArgs.push("-p", String(port));
  if (identityFile) sshArgs.push("-i", identityFile);

  return { sshArgs, destination, controlPath };
}

export function runSshScript(
  target: RemoteTarget,
  script: string,
  scriptArgs: string[],
  timeoutMs = 15000,
  maxBuffer = 64 * 1024 * 1024
): Promise<{ stdout: string; stderr: string }> {
  const { sshArgs, destination } = buildSshBaseArgs(target, false);

  const remoteCmd = [
    "sh",
    "-s",
    "--",
    ...scriptArgs.map((arg) => `'${arg.replace(/'/g, "'\\''")}'`),
  ].join(" ");

  sshArgs.push("--", destination, remoteCmd);

  return new Promise((resolve, reject) => {
    const child = execFile(
      "ssh",
      sshArgs,
      { timeout: timeoutMs, maxBuffer, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (err) {
          const msg = (stderr || err.message || "SSH command failed").trim();
          reject(new Error(msg));
          return;
        }
        resolve({ stdout, stderr });
      }
    );
    child.stdin?.end(script, "utf8");
  });
}

export async function disconnectRemoteConnection(
  target: RemoteTarget
): Promise<{ ok: boolean; message: string }> {
  const { destination, port, identityFile, controlKey } = sanitizeTarget(target);
  const controlPath = getControlPath(controlKey);

  const sshArgs: string[] = [
    "-O",
    "exit",
    "-o",
    `ControlPath=${controlPath}`,
  ];
  if (port) sshArgs.push("-p", String(port));
  if (identityFile) sshArgs.push("-i", identityFile);
  sshArgs.push("--", destination);

  await new Promise<void>((resolve) => {
    execFile("ssh", sshArgs, { timeout: 5000 }, () => resolve());
  });

  // Clean up any leftover socket file
  try {
    await fs.unlink(controlPath);
  } catch {
    // already gone
  }

  return { ok: true, message: `Disconnected from ${destination}` };
}

export async function discoverSshConfigHosts(): Promise<RemoteProfile[]> {
  const sshDir = path.join(os.homedir(), ".ssh");
  const mainConfig = path.join(sshDir, "config");
  const visited = new Set<string>();
  const profiles = new Map<string, RemoteProfile>();

  async function parseFile(filePath: string, depth: number): Promise<void> {
    if (depth > 3 || visited.has(filePath)) return;
    visited.add(filePath);

    let text: string;
    try {
      text = await fs.readFile(filePath, "utf8");
    } catch {
      return;
    }

    let currentAliases: string[] = [];

    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, "").trim();
      if (!line) continue;

      const match = line.match(/^(\S+)[\s=]+(.+)$/);
      if (!match) continue;
      const key = match[1].toLowerCase();
      const value = match[2].trim();

      if (key === "include") {
        const patterns = value.split(/\s+/);
        for (const pat of patterns) {
          const expanded = pat.startsWith("~/")
            ? path.join(os.homedir(), pat.slice(2))
            : path.isAbsolute(pat)
            ? pat
            : path.join(sshDir, pat);
          if (!expanded.includes("*") && !expanded.includes("?")) {
            await parseFile(expanded, depth + 1);
          } else {
            const dir = path.dirname(expanded);
            const fileGlob = path.basename(expanded);
            const re = new RegExp(
              "^" +
                fileGlob
                  .replace(/[.+^${}()|[\]\\]/g, "\\$&")
                  .replace(/\*/g, ".*")
                  .replace(/\?/g, ".") +
                "$"
            );
            try {
              const items = await fs.readdir(dir);
              for (const item of items) {
                if (re.test(item)) {
                  await parseFile(path.join(dir, item), depth + 1);
                }
              }
            } catch {
              // ignore unreadable include dir
            }
          }
        }
        continue;
      }

      if (key === "host") {
        currentAliases = value
          .split(/\s+/)
          .filter((a) => a && !a.includes("*") && !a.includes("?") && !a.startsWith("!"));
        for (const alias of currentAliases) {
          if (!profiles.has(alias)) {
            profiles.set(alias, {
              id: `ssh-config:${alias}`,
              label: alias,
              host: alias,
              defaultPath: "~",
              fromSshConfig: true,
            });
          }
        }
        continue;
      }

      if (key === "match") {
        currentAliases = [];
        continue;
      }

      if (currentAliases.length > 0) {
        for (const alias of currentAliases) {
          const prof = profiles.get(alias);
          if (!prof) continue;
          if (key === "user" && !prof.user) prof.user = value;
          if (key === "port" && !prof.port) {
            const p = Number(value);
            if (Number.isInteger(p) && p >= 1 && p <= 65535) prof.port = p;
          }
          if (key === "identityfile" && !prof.identityFile) {
            prof.identityFile = value;
          }
        }
      }
    }
  }

  await parseFile(mainConfig, 0);
  return Array.from(profiles.values()).sort((a, b) =>
    a.label.localeCompare(b.label, undefined, { sensitivity: "base" })
  );
}

// Note: Every backslash inside these template literals is double-escaped so sh/python receives exact escapes.
export const REMOTE_LIST_SCRIPT = [
  'TARGET="$1"',
  'SHOW_HIDDEN="$2"',
  'MAX_ENTRIES="$3"',
  '',
  'if [ -z "$TARGET" ] || [ "$TARGET" = "~" ]; then',
  '  TARGET="$HOME"',
  'elif [ "${TARGET#~/}" != "$TARGET" ]; then',
  '  TARGET="$HOME/${TARGET#~/}"',
  'fi',
  '',
  'if command -v python3 >/dev/null 2>&1; then',
  '  python3 - "$TARGET" "$SHOW_HIDDEN" "$MAX_ENTRIES" <<\'PYEOF\'',
  'import json, os, stat, sys',
  '',
  'target = os.path.abspath(os.path.expanduser(sys.argv[1]))',
  'show_hidden = sys.argv[2] == "1"',
  'max_entries = int(sys.argv[3])',
  '',
  'if not os.path.exists(target):',
  '    sys.stderr.write("No such directory: " + target + "\\n")',
  '    sys.exit(2)',
  'if not os.path.isdir(target):',
  '    sys.stderr.write("Not a directory: " + target + "\\n")',
  '    sys.exit(2)',
  '',
  'entries = []',
  'total = 0',
  'with os.scandir(target) as it:',
  '    raw = []',
  '    for entry in it:',
  '        if not show_hidden and entry.name.startswith("."):',
  '            continue',
  '        raw.append(entry)',
  '    total = len(raw)',
  '    for entry in raw[:max_entries]:',
  '        full = os.path.join(target, entry.name)',
  '        etype = "file"',
  '        is_dir = False',
  '        size = 0',
  '        mtime_ms = 0',
  '        symlink_target = None',
  '        try:',
  '            lst = os.lstat(full)',
  '            size = lst.st_size',
  '            mtime_ms = int(lst.st_mtime * 1000)',
  '            if stat.S_ISLNK(lst.st_mode):',
  '                etype = "symlink"',
  '                try:',
  '                    symlink_target = os.readlink(full)',
  '                except OSError:',
  '                    pass',
  '                try:',
  '                    st = os.stat(full)',
  '                    is_dir = stat.S_ISDIR(st.st_mode)',
  '                    if not is_dir:',
  '                        size = st.st_size',
  '                except OSError:',
  '                    is_dir = False',
  '            elif stat.S_ISDIR(lst.st_mode):',
  '                etype = "dir"',
  '                is_dir = True',
  '        except OSError:',
  '            pass',
  '        item = {',
  '            "name": entry.name,',
  '            "path": full,',
  '            "type": etype,',
  '            "isDir": is_dir,',
  '            "size": size,',
  '            "mtimeMs": mtime_ms,',
  '        }',
  '        if symlink_target is not None:',
  '            item["symlinkTarget"] = symlink_target',
  '        entries.append(item)',
  '',
  'entries.sort(key=lambda e: (0 if e["isDir"] else 1, e["name"].lower()))',
  'parent = os.path.dirname(target)',
  'print(json.dumps({',
  '    "path": target,',
  '    "parentPath": parent if parent != target else None,',
  '    "entries": entries,',
  '    "truncated": total > max_entries,',
  '    "totalCount": total,',
  '}))',
  'PYEOF',
  '  exit $?',
  'fi',
  '',
  'if [ ! -d "$TARGET" ]; then',
  '  echo "Not a directory: $TARGET" >&2',
  '  exit 2',
  'fi',
  'ABS=$(cd "$TARGET" && pwd -P)',
  'echo "AGY_FALLBACK_DIR:$ABS"',
  'cd "$ABS" || exit 2',
  'for f in .* *; do',
  '  [ "$f" = "." ] || [ "$f" = ".." ] && continue',
  '  [ ! -e "$f" ] && [ ! -L "$f" ] && continue',
  '  if [ "$SHOW_HIDDEN" != "1" ]; then',
  '    case "$f" in .*) continue;; esac',
  '  fi',
  '  if [ -L "$f" ]; then',
  '    if [ -d "$f" ]; then t="ld"; else t="lf"; fi',
  '  elif [ -d "$f" ]; then',
  '    t="d"',
  '  else',
  '    t="f"',
  '  fi',
  '  if [ "$t" = "d" ] || [ "$t" = "ld" ]; then',
  '    sz=0',
  '  else',
  '    sz=$(wc -c < "$f" 2>/dev/null | tr -d " " || echo 0)',
  '  fi',
  '  printf \'%s\\t%s\\t%s\\n\' "$t" "$sz" "$f"',
  'done',
].join("\n");

export async function listRemoteDir(
  target: RemoteTarget,
  remotePath: string,
  showHidden: boolean
): Promise<ListDirResult> {
  const { stdout } = await runSshScript(target, REMOTE_LIST_SCRIPT, [
    remotePath || "~",
    showHidden ? "1" : "0",
    String(MAX_DIR_ENTRIES),
  ]);

  const trimmed = stdout.trim();
  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed) as {
      path: string;
      parentPath: string | null;
      entries: TreeEntry[];
      truncated: boolean;
      totalCount: number;
    };
    return {
      mode: "remote",
      host: target.host,
      ...parsed,
    };
  }

  const lines = stdout.split(/\r?\n/);
  let resolvedPath = remotePath || "/";
  const entries: TreeEntry[] = [];
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("AGY_FALLBACK_DIR:")) {
      resolvedPath = line.slice("AGY_FALLBACK_DIR:".length);
      continue;
    }
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const [kind, sizeStr, ...nameParts] = parts;
    const name = nameParts.join("\t");
    const isDir = kind === "d" || kind === "ld";
    const type: TreeEntry["type"] =
      kind === "d" ? "dir" : kind === "f" ? "file" : "symlink";
    const fullPath = resolvedPath === "/" ? `/${name}` : `${resolvedPath}/${name}`;
    entries.push({
      name,
      path: fullPath,
      type,
      isDir,
      size: Number(sizeStr) || 0,
      mtimeMs: 0,
    });
  }
  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
  });
  const parent = path.posix.dirname(resolvedPath);
  return {
    mode: "remote",
    host: target.host,
    path: resolvedPath,
    parentPath: parent !== resolvedPath ? parent : null,
    entries: entries.slice(0, MAX_DIR_ENTRIES),
    truncated: entries.length > MAX_DIR_ENTRIES,
    totalCount: entries.length,
  };
}

export const REMOTE_READ_SCRIPT = [
  'TARGET="$1"',
  'MAX_BYTES="$2"',
  'MAX_IMAGE_BYTES="$3"',
  'MAX_PDF_BYTES="$4"',
  '',
  'if [ "${TARGET#~/}" != "$TARGET" ]; then',
  '  TARGET="$HOME/${TARGET#~/}"',
  'fi',
  '',
  'if command -v python3 >/dev/null 2>&1; then',
  '  python3 - "$TARGET" "$MAX_BYTES" "$MAX_IMAGE_BYTES" "$MAX_PDF_BYTES" <<\'PYEOF\'',
  'import base64, json, os, sys',
  '',
  'target = os.path.abspath(os.path.expanduser(sys.argv[1]))',
  'max_bytes = int(sys.argv[2])',
  'max_image = int(sys.argv[3])',
  'max_pdf = int(sys.argv[4])',
  '',
  'if not os.path.exists(target):',
  '    sys.stderr.write("No such file: " + target + "\\n")',
  '    sys.exit(2)',
  'if os.path.isdir(target):',
  '    sys.stderr.write("Path is a directory: " + target + "\\n")',
  '    sys.exit(2)',
  '',
  'st = os.stat(target)',
  'size = st.st_size',
  'name = os.path.basename(target)',
  'ext = os.path.splitext(name)[1].lower()',
  'img_mimes = {',
  '    ".png": "image/png",',
  '    ".jpg": "image/jpeg",',
  '    ".jpeg": "image/jpeg",',
  '    ".gif": "image/gif",',
  '    ".webp": "image/webp",',
  '    ".bmp": "image/bmp",',
  '    ".avif": "image/avif",',
  '    ".svg": "image/svg+xml",',
  '    ".ico": "image/x-icon",',
  '}',
  '',
  'if ext == ".pdf":',
  '    if size <= max_pdf:',
  '        with open(target, "rb") as f:',
  '            data = f.read()',
  '        print(json.dumps({',
  '            "path": target,',
  '            "name": name,',
  '            "size": size,',
  '            "mtimeMs": int(st.st_mtime * 1000),',
  '            "isBinary": True,',
  '            "isImage": False,',
  '            "isPdf": True,',
  '            "mimeType": "application/pdf",',
  '            "pdfBase64": base64.b64encode(data).decode("ascii"),',
  '            "truncated": False,',
  '        }))',
  '    else:',
  '        print(json.dumps({',
  '            "path": target,',
  '            "name": name,',
  '            "size": size,',
  '            "mtimeMs": int(st.st_mtime * 1000),',
  '            "isBinary": True,',
  '            "isImage": False,',
  '            "isPdf": True,',
  '            "mimeType": "application/pdf",',
  '            "truncated": True,',
  '        }))',
  '    sys.exit(0)',
  '',
  'if ext in img_mimes and size <= max_image:',
  '    with open(target, "rb") as f:',
  '        data = f.read()',
  '    if ext == ".svg":',
  '        txt = data.decode("utf-8", errors="replace").lstrip("\\ufeff")',
  '        print(json.dumps({',
  '            "path": target,',
  '            "name": name,',
  '            "size": size,',
  '            "mtimeMs": int(st.st_mtime * 1000),',
  '            "isBinary": False,',
  '            "isImage": True,',
  '            "mimeType": img_mimes[ext],',
  '            "dataUrl": "data:" + img_mimes[ext] + ";base64," + base64.b64encode(data).decode("ascii"),',
  '            "content": txt,',
  '            "truncated": False,',
  '            "lineCount": 0 if txt == "" else len(txt.splitlines()),',
  '        }))',
  '    else:',
  '        print(json.dumps({',
  '            "path": target,',
  '            "name": name,',
  '            "size": size,',
  '            "mtimeMs": int(st.st_mtime * 1000),',
  '            "isBinary": True,',
  '            "isImage": True,',
  '            "mimeType": img_mimes[ext],',
  '            "dataUrl": "data:" + img_mimes[ext] + ";base64," + base64.b64encode(data).decode("ascii"),',
  '            "truncated": False,',
  '        }))',
  '    sys.exit(0)',
  '',
  'is_nb = ext == ".ipynb"',
  'if is_nb:',
  '    if size <= max_bytes:',
  '        with open(target, "rb") as f:',
  '            raw = f.read()',
  '        text = raw.decode("utf-8", errors="replace").lstrip("\\ufeff")',
  '        print(json.dumps({',
  '            "path": target,',
  '            "name": name,',
  '            "size": size,',
  '            "mtimeMs": int(st.st_mtime * 1000),',
  '            "isBinary": False,',
  '            "isImage": False,',
  '            "isNotebook": True,',
  '            "content": text,',
  '            "truncated": False,',
  '            "lineCount": 0 if text == "" else len(text.splitlines()),',
  '        }))',
  '        sys.exit(0)',
  '    elif size <= 120 * 1024 * 1024:',
  '        with open(target, "rb") as f:',
  '            doc = json.loads(f.read().decode("utf-8", errors="replace").lstrip("\\ufeff"))',
  '        for cell in (doc.get("cells") or []):',
  '            for out in (cell.get("outputs") or []):',
  '                d = out.get("data")',
  '                if isinstance(d, dict):',
  '                    for mime in list(d.keys()):',
  '                        v = d[mime]',
  '                        s = "".join(v) if isinstance(v, list) else (v if isinstance(v, str) else "")',
  '                        if len(s) > 128 * 1024:',
  '                            del d[mime]',
  '                            if "text/plain" not in d:',
  '                                d["text/plain"] = [f"[输出过大 ({len(s)//1024} KB {mime})，已折叠以保证快速预览，原始文件未修改]"]',
  '                t = out.get("text")',
  '                if t:',
  '                    ts = "".join(t) if isinstance(t, list) else str(t)',
  '                    if len(ts) > 256 * 1024:',
  '                        out["text"] = [ts[:65536] + f"\\n… [输出已截断，原始长度 {len(ts)//1024} KB]"]',
  '        compacted = json.dumps(doc)',
  '        print(json.dumps({',
  '            "path": target,',
  '            "name": name,',
  '            "size": size,',
  '            "mtimeMs": int(st.st_mtime * 1000),',
  '            "isBinary": False,',
  '            "isImage": False,',
  '            "isNotebook": True,',
  '            "content": compacted,',
  '            "truncated": True,',
  '            "lineCount": len(compacted.splitlines()),',
  '        }))',
  '        sys.exit(0)',
  '    else:',
  '        sys.stderr.write(f"Notebook too large ({size // (1024*1024)} MB > 120 MB limit)\\n")',
  '        sys.exit(2)',
  '',
  'with open(target, "rb") as f:',
  '    raw = f.read(max_bytes)',
  '',
  'is_binary = False',
  'if raw[:2] == b"\\xff\\xfe":',
  '    text = raw[2:].decode("utf-16-le", errors="replace")',
  'elif raw[:2] == b"\\xfe\\xff":',
  '    text = raw[2:].decode("utf-16-be", errors="replace")',
  'else:',
  '    sample = raw[:8192]',
  '    is_binary = (b"\\x00" in sample)',
  '    text = "" if is_binary else raw.decode("utf-8", errors="replace").lstrip("\\ufeff")',
  '',
  'if is_binary:',
  '    print(json.dumps({',
  '        "path": target,',
  '        "name": name,',
  '        "size": size,',
  '        "mtimeMs": int(st.st_mtime * 1000),',
  '        "isBinary": True,',
  '        "isImage": ext in img_mimes,',
  '        "truncated": size > len(raw),',
  '    }))',
  '    sys.exit(0)',
  '',
  'print(json.dumps({',
  '    "path": target,',
  '    "name": name,',
  '    "size": size,',
  '    "mtimeMs": int(st.st_mtime * 1000),',
  '    "isBinary": False,',
  '    "isImage": ext == ".svg",',
  '    "isNotebook": False,',
  '    "content": text,',
  '    "truncated": size > len(raw),',
  '    "lineCount": 0 if text == "" else len(text.splitlines()),',
  '}))',
  'PYEOF',
  '  exit $?',
  'fi',
  '',
  'if [ ! -f "$TARGET" ]; then',
  '  echo "Not a file: $TARGET" >&2',
  '  exit 2',
  'fi',
  'SIZE=$(wc -c < "$TARGET" | tr -d " ")',
  'echo "AGY_FALLBACK_SIZE:$SIZE"',
  'head -c "$MAX_BYTES" "$TARGET"',
].join("\n");

export async function readRemoteFile(
  target: RemoteTarget,
  remotePath: string,
  maxBytes = DEFAULT_MAX_BYTES
): Promise<FilePreviewResult> {
  const isNotebook = remotePath.toLowerCase().endsWith(".ipynb");
  const clamped = isNotebook
    ? MAX_NOTEBOOK_BYTES
    : Math.max(1024, Math.min(maxBytes, 2 * 1024 * 1024));
  const { stdout } = await runSshScript(
    target,
    REMOTE_READ_SCRIPT,
    [remotePath, String(clamped), String(MAX_IMAGE_BYTES), String(MAX_PDF_BYTES)],
    45000,
    64 * 1024 * 1024
  );

  if (stdout.startsWith("{")) {
    const parsed = JSON.parse(stdout) as Omit<FilePreviewResult, "mode" | "host" | "language">;
    return {
      mode: "remote",
      host: target.host,
      language: parsed.isNotebook
        ? "ipynb"
        : parsed.isBinary
        ? undefined
        : detectLanguage(parsed.path),
      ...parsed,
    };
  }

  const newlineIdx = stdout.indexOf("\n");
  let size = 0;
  let content = stdout;
  if (stdout.startsWith("AGY_FALLBACK_SIZE:") && newlineIdx !== -1) {
    size = Number(stdout.slice("AGY_FALLBACK_SIZE:".length, newlineIdx)) || 0;
    content = stdout.slice(newlineIdx + 1);
  }
  const name = path.posix.basename(remotePath);
  const ext = path.posix.extname(name).toLowerCase();
  const isBinary = content.slice(0, 8192).includes("\0");
  return {
    mode: "remote",
    host: target.host,
    path: remotePath,
    name,
    size,
    isBinary,
    isImage: Boolean(IMAGE_MIMES[ext]),
    isNotebook: ext === ".ipynb",
    content: isBinary ? undefined : content,
    truncated: size > Buffer.byteLength(content, "utf8"),
    lineCount: isBinary ? undefined : content === "" ? 0 : content.split(/\r?\n/).length,
    language: ext === ".ipynb" ? "ipynb" : isBinary ? undefined : detectLanguage(remotePath),
  };
}

export async function writeRemoteTextFile(
  target: RemoteTarget,
  remotePath: string,
  content: string
): Promise<{ path: string; bytes: number }> {
  const b64 = Buffer.from(content, "utf8").toString("base64");
  const script = [
    'TARGET="$1"',
    'if [ "${TARGET#~/}" != "$TARGET" ]; then TARGET="$HOME/${TARGET#~/}"; fi',
    'python3 - "$TARGET" <<\'PYEOF\'',
    'import base64, json, os, sys',
    'target = os.path.abspath(os.path.expanduser(sys.argv[1]))',
    'raw = base64.b64decode(sys.stdin.read().strip())',
    'tmp = target + f".tmp-{os.getpid()}"',
    'with open(tmp, "wb") as f:',
    '    f.write(raw)',
    'os.replace(tmp, target)',
    'print(json.dumps({"path": target, "bytes": len(raw)}))',
    'PYEOF',
  ].join("\n");

  // Send script via remote command and base64 payload on stdin
  const { sshArgs, destination } = buildSshBaseArgs(target, false);
  const qPath = `'${remotePath.replace(/'/g, "'\\''")}'`;
  const pyCode = [
    "import base64, json, os, sys",
    "target = os.path.abspath(os.path.expanduser(sys.argv[1]))",
    "raw = base64.b64decode(sys.stdin.read().strip())",
    "tmp = target + '.tmp-' + str(os.getpid())",
    "open(tmp, 'wb').write(raw)",
    "os.replace(tmp, target)",
    "print(json.dumps({'path': target, 'bytes': len(raw)}))",
  ].join("; ");
  const qPy = `'${pyCode.replace(/'/g, "'\\''")}'`;
  void script;
  sshArgs.push("--", destination, `python3 -c ${qPy} ${qPath}`);

  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      "ssh",
      sshArgs,
      { timeout: 20000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" },
      (err, out, stderr) => {
        if (err) {
          reject(new Error((stderr || err.message || "Failed to save remote file").trim()));
          return;
        }
        resolve(out);
      }
    );
    child.stdin?.end(b64, "utf8");
  });
  return JSON.parse(stdout.trim()) as { path: string; bytes: number };
}

const MAX_REMOTE_UPLOAD_BYTES = 15 * 1024 * 1024;
const REMOTE_IMG_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|ico)$/i;

export async function stageRemoteUpload(
  target: RemoteTarget,
  rawName: string,
  base64: string,
  mimeType = "application/octet-stream"
): Promise<StagedUploadResult> {
  const cleanB64 = base64.replace(/^data:[^;]+;base64,/, "").trim();
  const estBytes = Math.floor((cleanB64.length * 3) / 4);
  if (estBytes > MAX_REMOTE_UPLOAD_BYTES) {
    throw new Error(`上传文件过大（上限 ${Math.round(MAX_REMOTE_UPLOAD_BYTES / 1024 / 1024)} MB）`);
  }
  const safeName = sanitizeUploadName(rawName);
  const uniqueName = `${Date.now()}-${crypto.randomBytes(3).toString("hex")}-${safeName}`;
  const remotePath = `/tmp/agy-ft-uploads/${uniqueName}`;

  const { sshArgs, destination } = buildSshBaseArgs(target, false);
  const qPath = `'${remotePath.replace(/'/g, "'\\''")}'`;
  const pyCode = [
    "import base64, json, os, sys",
    "target = sys.argv[1]",
    "os.makedirs(os.path.dirname(target), mode=0o700, exist_ok=True)",
    "raw = base64.b64decode(sys.stdin.read().strip())",
    "fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)",
    "with os.fdopen(fd, 'wb') as f: f.write(raw)",
    "print(json.dumps({'path': target, 'bytes': len(raw)}))",
  ].join("; ");
  const qPy = `'${pyCode.replace(/'/g, "'\\''")}'`;
  sshArgs.push("--", destination, `python3 -c ${qPy} ${qPath}`);

  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      "ssh",
      sshArgs,
      { timeout: 30000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" },
      (err, out, stderr) => {
        if (err) {
          reject(new Error((stderr || err.message || "远程上传文件失败").trim()));
          return;
        }
        resolve(out);
      }
    );
    child.stdin?.end(cleanB64, "utf8");
  });

  const parsed = JSON.parse(stdout.trim()) as { path: string; bytes: number };
  const isImage = mimeType.startsWith("image/") || REMOTE_IMG_EXT_RE.test(safeName);
  return {
    path: parsed.path,
    name: safeName,
    bytes: parsed.bytes,
    mimeType: mimeType || "application/octet-stream",
    isImage,
  };
}

export const REMOTE_SEARCH_SCRIPT = [
  'ROOT="$1"',
  'QUERY="$2"',
  'SHOW_HIDDEN="$3"',
  'MAX_HITS="$4"',
  '',
  'if [ -z "$ROOT" ] || [ "$ROOT" = "~" ]; then',
  '  ROOT="$HOME"',
  'elif [ "${ROOT#~/}" != "$ROOT" ]; then',
  '  ROOT="$HOME/${ROOT#~/}"',
  'fi',
  '',
  'if command -v python3 >/dev/null 2>&1; then',
  '  python3 - "$ROOT" "$QUERY" "$SHOW_HIDDEN" "$MAX_HITS" <<\'PYEOF\'',
  'import json, os, sys',
  '',
  'root = os.path.abspath(os.path.expanduser(sys.argv[1]))',
  'q = sys.argv[2].strip().lower()',
  'show_hidden = sys.argv[3] == "1"',
  'max_hits = int(sys.argv[4])',
  'ignored = {".git", "node_modules", ".next", "dist", "build", "target", "__pycache__", ".venv", "venv", ".cache"}',
  '',
  'hits = []',
  'truncated = False',
  'dirs_visited = 0',
  'max_dirs = 2000',
  '',
  'for dirpath, dirnames, filenames in os.walk(root):',
  '    dirs_visited += 1',
  '    if dirs_visited > max_dirs:',
  '        truncated = True',
  '        break',
  '    rel_dir = os.path.relpath(dirpath, root)',
  '    depth = 0 if rel_dir == "." else rel_dir.count(os.sep) + 1',
  '    if depth >= 7:',
  '        dirnames[:] = []',
  '    else:',
  '        kept = []',
  '        for d in dirnames:',
  '            if not show_hidden and d.startswith("."):',
  '                continue',
  '            if d in ignored:',
  '                continue',
  '            kept.append(d)',
  '        dirnames[:] = kept',
  '',
  '    for d in list(dirnames):',
  '        full = os.path.join(dirpath, d)',
  '        rel = os.path.relpath(full, root)',
  '        if q in d.lower() or q in rel.lower():',
  '            hits.append({"name": d, "path": full, "relativePath": rel, "isDir": True})',
  '            if len(hits) >= max_hits:',
  '                truncated = True',
  '                break',
  '    if truncated:',
  '        break',
  '',
  '    for f in filenames:',
  '        if not show_hidden and f.startswith("."):',
  '            continue',
  '        full = os.path.join(dirpath, f)',
  '        rel = os.path.relpath(full, root)',
  '        if q in f.lower() or q in rel.lower():',
  '            hits.append({"name": f, "path": full, "relativePath": rel, "isDir": False})',
  '            if len(hits) >= max_hits:',
  '                truncated = True',
  '                break',
  '    if truncated:',
  '        break',
  '',
  'print(json.dumps({"rootPath": root, "hits": hits, "truncated": truncated}))',
  'PYEOF',
  '  exit $?',
  'fi',
  '',
  'ABS=$(cd "$ROOT" && pwd -P)',
  'echo "AGY_FALLBACK_ROOT:$ABS"',
  'find "$ABS" -maxdepth 6 \\( -name .git -o -name node_modules \\) -prune -o -iname "*$QUERY*" -print 2>/dev/null | head -n "$MAX_HITS"',
].join("\n");

export async function searchRemoteTree(
  target: RemoteTarget,
  rootPath: string,
  query: string,
  showHidden: boolean
): Promise<SearchTreeResult> {
  const trimmedQ = query.trim();
  if (!trimmedQ) {
    return { mode: "remote", rootPath, query, hits: [], truncated: false };
  }
  const { stdout } = await runSshScript(
    target,
    REMOTE_SEARCH_SCRIPT,
    [rootPath || "~", trimmedQ, showHidden ? "1" : "0", String(MAX_SEARCH_HITS)],
    20000
  );

  if (stdout.startsWith("{")) {
    const parsed = JSON.parse(stdout) as {
      rootPath: string;
      hits: SearchHit[];
      truncated: boolean;
    };
    return {
      mode: "remote",
      query: trimmedQ,
      ...parsed,
    };
  }

  const lines = stdout.split(/\r?\n/).filter(Boolean);
  let resolvedRoot = rootPath;
  const hits: SearchHit[] = [];
  for (const line of lines) {
    if (line.startsWith("AGY_FALLBACK_ROOT:")) {
      resolvedRoot = line.slice("AGY_FALLBACK_ROOT:".length);
      continue;
    }
    if (line === resolvedRoot) continue;
    const rel = path.posix.relative(resolvedRoot, line);
    hits.push({
      name: path.posix.basename(line),
      path: line,
      relativePath: rel,
      isDir: false,
    });
  }
  return {
    mode: "remote",
    rootPath: resolvedRoot,
    query: trimmedQ,
    hits,
    truncated: hits.length >= MAX_SEARCH_HITS,
  };
}

export async function testRemoteConnection(
  target: RemoteTarget
): Promise<{ ok: boolean; home?: string; system?: string; latencyMs: number; error?: string }> {
  const start = Date.now();
  try {
    const { stdout } = await runSshScript(
      target,
      'printf \'%s\\n%s\\n\' "$HOME" "$(uname -srm 2>/dev/null || echo remote)"',
      [],
      10000
    );
    const [home, system] = stdout.trim().split(/\r?\n/);
    return {
      ok: true,
      home: home || "~",
      system: system || "remote",
      latencyMs: Date.now() - start,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const REMOTE_STAT_SCRIPT = [
  'if command -v python3 >/dev/null 2>&1; then',
  '  python3 - "$@" <<\'PYEOF\'',
  'import json, os, sys',
  'out = {}',
  'for raw in sys.argv[1:]:',
  '    p = os.path.expanduser(raw)',
  '    try:',
  '        st = os.stat(p)',
  '        is_dir = os.path.isdir(p)',
  '        out[raw] = {"exists": True, "isDir": is_dir, "size": st.st_size, "mtimeMs": int(st.st_mtime * 1000)}',
  '    except OSError:',
  '        out[raw] = {"exists": False, "isDir": False, "size": 0, "mtimeMs": 0}',
  'print(json.dumps(out))',
  'PYEOF',
  '  exit $?',
  'fi',
  'echo "{}"',
].join("\n");

export async function statRemoteFiles(
  target: RemoteTarget,
  paths: string[]
): Promise<StatFilesResult> {
  const unique = Array.from(new Set(paths.filter(Boolean))).slice(0, 80);
  if (unique.length === 0) return { mode: "remote", stats: {} };
  const { stdout } = await runSshScript(target, REMOTE_STAT_SCRIPT, unique, 8000);
  const trimmed = stdout.trim();
  const stats: Record<string, FileStatEntry> = trimmed.startsWith("{")
    ? (JSON.parse(trimmed) as Record<string, FileStatEntry>)
    : {};
  return { mode: "remote", stats };
}

const REMOTE_FILE_INFO_SCRIPT = [
  'TARGET="$1"',
  'if [ "${TARGET#~/}" != "$TARGET" ]; then TARGET="$HOME/${TARGET#~/}"; fi',
  'python3 - "$TARGET" <<\'PYEOF\'',
  'import json, os, stat, sys',
  'try:',
  '    import pwd, grp',
  'except Exception:',
  '    pwd = grp = None',
  'target = os.path.abspath(os.path.expanduser(sys.argv[1]))',
  'lst = os.lstat(target)',
  'is_link = stat.S_ISLNK(lst.st_mode)',
  'link_target = None',
  'st = lst',
  'if is_link:',
  '    try: link_target = os.readlink(target)',
  '    except OSError: pass',
  '    try: st = os.stat(target)',
  '    except OSError: st = lst',
  'is_dir = stat.S_ISDIR(st.st_mode)',
  'ftype = "symlink" if is_link else ("dir" if is_dir else "file")',
  'name = os.path.basename(target) or target',
  'parent = os.path.dirname(target)',
  'ext = "" if is_dir else os.path.splitext(name)[1].lower()',
  'perms = stat.filemode(lst.st_mode)',
  'octal = format(stat.S_IMODE(lst.st_mode), "04o")',
  'owner = str(st.st_uid)',
  'group = str(st.st_gid)',
  'if pwd:',
  '    try: owner = pwd.getpwuid(st.st_uid).pw_name',
  '    except Exception: pass',
  'if grp:',
  '    try: group = grp.getgrgid(st.st_gid).gr_name',
  '    except Exception: pass',
  'child_count = None',
  'line_count = None',
  'if is_dir:',
  '    try: child_count = len(os.listdir(target))',
  '    except OSError: pass',
  'elif st.st_size <= 2 * 1024 * 1024:',
  '    try:',
  '        with open(target, "rb") as f:',
  '            raw = f.read()',
  '        if b"\\x00" not in raw[:8192]:',
  '            txt = raw.decode("utf-8", errors="replace")',
  '            line_count = 0 if txt == "" else len(txt.splitlines())',
  '    except OSError:',
  '        pass',
  'birthtime = getattr(st, "st_birthtime", None)',
  'res = {',
  '    "path": target,',
  '    "name": name,',
  '    "parentDir": parent,',
  '    "type": ftype,',
  '    "size": st.st_size,',
  '    "mtimeMs": int(st.st_mtime * 1000),',
  '    "atimeMs": int(st.st_atime * 1000),',
  '    "ctimeMs": int(st.st_ctime * 1000),',
  '    "permissions": perms,',
  '    "modeOctal": octal,',
  '    "owner": owner,',
  '    "group": group,',
  '}',
  'if link_target is not None: res["symlinkTarget"] = link_target',
  'if birthtime: res["birthtimeMs"] = int(birthtime * 1000)',
  'if ext: res["extension"] = ext',
  'if line_count is not None: res["lineCount"] = line_count',
  'if child_count is not None: res["childCount"] = child_count',
  'print(json.dumps(res))',
  'PYEOF',
].join("\n");

export async function getRemoteFileInfo(
  target: RemoteTarget,
  remotePath: string
): Promise<FileInfoResult> {
  const { stdout } = await runSshScript(target, REMOTE_FILE_INFO_SCRIPT, [remotePath], 10000);
  const parsed = JSON.parse(stdout.trim()) as Omit<FileInfoResult, "mode" | "host">;
  return {
    mode: "remote",
    host: target.host,
    ...parsed,
  };
}

const REMOTE_RENAME_SCRIPT = [
  'OLD="$1"',
  'NEWNAME="$2"',
  'if [ "${OLD#~/}" != "$OLD" ]; then OLD="$HOME/${OLD#~/}"; fi',
  'python3 - "$OLD" "$NEWNAME" <<\'PYEOF\'',
  'import json, os, sys',
  'old_path = os.path.abspath(os.path.expanduser(sys.argv[1]))',
  'new_name = sys.argv[2].strip()',
  'if not new_name or new_name in (".", "..") or "/" in new_name or "\\\\" in new_name or "\\x00" in new_name:',
  '    sys.stderr.write("Invalid filename\\n")',
  '    sys.exit(2)',
  'parent = os.path.dirname(old_path)',
  'new_path = os.path.join(parent, new_name)',
  'if new_path != old_path:',
  '    if os.path.lexists(new_path):',
  '        sys.stderr.write("Target already exists: " + new_name + "\\n")',
  '        sys.exit(3)',
  '    os.rename(old_path, new_path)',
  'print(json.dumps({"ok": True, "oldPath": old_path, "newPath": new_path, "name": new_name}))',
  'PYEOF',
].join("\n");

export async function renameRemotePath(
  target: RemoteTarget,
  remotePath: string,
  newName: string
): Promise<{ ok: boolean; oldPath: string; newPath: string; name: string }> {
  const trimmed = newName.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || /[/\\\0]/.test(trimmed)) {
    throw new Error("无效的文件名（不能包含 / \\ 或为空）");
  }
  const { stdout } = await runSshScript(target, REMOTE_RENAME_SCRIPT, [remotePath, trimmed], 10000);
  return JSON.parse(stdout.trim()) as { ok: boolean; oldPath: string; newPath: string; name: string };
}
