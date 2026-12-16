import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import type {
  FileInfoResult,
  FilePreviewResult,
  FileStatEntry,
  ListDirResult,
  QuickRoot,
  SearchHit,
  SearchTreeResult,
  StagedUploadResult,
  StatFilesResult,
  TreeEntry,
} from "./types.js";

const MAX_DIR_ENTRIES = 1500;
const MAX_SEARCH_HITS = 200;
const MAX_SEARCH_DIRS_VISITED = 2500;
const DEFAULT_MAX_BYTES = 256 * 1024;
const MAX_NOTEBOOK_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_PDF_BYTES = 10 * 1024 * 1024;

const IGNORED_SEARCH_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "build",
  "target",
  "__pycache__",
  ".venv",
  "venv",
  ".cache",
  ".Trash",
  "Library",
]);

const IMAGE_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

export function detectLanguage(filePath: string): string {
  const base = path.basename(filePath).toLowerCase();
  if (base === "dockerfile") return "dockerfile";
  if (base === "makefile") return "makefile";
  const ext = path.extname(base);
  const map: Record<string, string> = {
    ".ts": "typescript",
    ".tsx": "tsx",
    ".js": "javascript",
    ".jsx": "jsx",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".py": "python",
    ".rs": "rust",
    ".go": "go",
    ".java": "java",
    ".kt": "kotlin",
    ".c": "c",
    ".h": "c",
    ".cpp": "cpp",
    ".hpp": "cpp",
    ".cs": "csharp",
    ".rb": "ruby",
    ".php": "php",
    ".swift": "swift",
    ".sh": "bash",
    ".zsh": "bash",
    ".bash": "bash",
    ".json": "json",
    ".jsonc": "json",
    ".yaml": "yaml",
    ".yml": "yaml",
    ".toml": "toml",
    ".xml": "xml",
    ".html": "html",
    ".htm": "html",
    ".css": "css",
    ".scss": "scss",
    ".md": "markdown",
    ".sql": "sql",
    ".vue": "vue",
    ".svelte": "svelte",
    ".env": "dotenv",
    ".ini": "ini",
    ".conf": "conf",
    ".txt": "text",
  };
  return map[ext] || "text";
}

export function expandLocalPath(inputPath?: string): string {
  const home = os.homedir();
  if (!inputPath || inputPath.trim() === "" || inputPath.trim() === "~") {
    return home;
  }
  const trimmed = inputPath.trim();
  if (trimmed.startsWith("~/")) {
    return path.resolve(home, trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

export async function getQuickRoots(): Promise<QuickRoot[]> {
  const home = os.homedir();
  const candidates: QuickRoot[] = [
    { label: "Home (~)", path: home },
    { label: "Scratch", path: path.join(home, ".gemini", "antigravity", "scratch") },
    { label: "Desktop", path: path.join(home, "Desktop") },
    { label: "Documents", path: path.join(home, "Documents") },
    { label: "Downloads", path: path.join(home, "Downloads") },
    { label: "Root (/)", path: "/" },
  ];
  const existing: QuickRoot[] = [];
  for (const item of candidates) {
    try {
      const st = await fs.stat(item.path);
      if (st.isDirectory()) existing.push(item);
    } catch {
      // skip unavailable candidate
    }
  }
  return existing;
}

export async function listLocalDir(
  inputPath: string,
  showHidden: boolean
): Promise<ListDirResult> {
  const resolved = expandLocalPath(inputPath);
  const dirents = await fs.readdir(resolved, { withFileTypes: true });

  const filtered = showHidden
    ? dirents
    : dirents.filter((d) => !d.name.startsWith("."));

  const totalCount = filtered.length;
  const entries: TreeEntry[] = [];

  await Promise.all(
    filtered.slice(0, MAX_DIR_ENTRIES).map(async (d) => {
      const fullPath = path.join(resolved, d.name);
      let type: TreeEntry["type"] = "file";
      let isDir = false;
      let size = 0;
      let mtimeMs = 0;
      let symlinkTarget: string | undefined;

      try {
        const lst = await fs.lstat(fullPath);
        size = lst.size;
        mtimeMs = lst.mtimeMs;
        if (lst.isSymbolicLink()) {
          type = "symlink";
          try {
            symlinkTarget = await fs.readlink(fullPath);
          } catch {
            // ignore
          }
          try {
            const targetStat = await fs.stat(fullPath);
            isDir = targetStat.isDirectory();
            if (!isDir) size = targetStat.size;
          } catch {
            isDir = false;
          }
        } else if (lst.isDirectory()) {
          type = "dir";
          isDir = true;
        } else {
          type = "file";
          isDir = false;
        }
      } catch {
        type = d.isDirectory() ? "dir" : d.isSymbolicLink() ? "symlink" : "file";
        isDir = d.isDirectory();
      }

      entries.push({
        name: d.name,
        path: fullPath,
        type,
        isDir,
        size,
        mtimeMs,
        symlinkTarget,
      });
    })
  );

  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
  });

  const parent = path.dirname(resolved);
  return {
    mode: "local",
    path: resolved,
    parentPath: parent !== resolved ? parent : null,
    entries,
    truncated: totalCount > MAX_DIR_ENTRIES,
    totalCount,
  };
}

export async function readLocalFile(
  inputPath: string,
  maxBytes = DEFAULT_MAX_BYTES
): Promise<FilePreviewResult> {
  const resolved = expandLocalPath(inputPath);
  const st = await fs.stat(resolved);
  if (st.isDirectory()) {
    throw new Error(`Path is a directory: ${resolved}`);
  }
  const name = path.basename(resolved);
  const ext = path.extname(name).toLowerCase();
  const imageMime = IMAGE_MIMES[ext];

  if (ext === ".pdf") {
    if (st.size <= MAX_PDF_BYTES) {
      const buf = await fs.readFile(resolved);
      return {
        mode: "local",
        path: resolved,
        name,
        size: st.size,
        mtimeMs: st.mtimeMs,
        isBinary: true,
        isImage: false,
        isPdf: true,
        mimeType: "application/pdf",
        pdfBase64: buf.toString("base64"),
        truncated: false,
      };
    }
    return {
      mode: "local",
      path: resolved,
      name,
      size: st.size,
      mtimeMs: st.mtimeMs,
      isBinary: true,
      isImage: false,
      isPdf: true,
      mimeType: "application/pdf",
      truncated: true,
    };
  }

  if (imageMime && ext !== ".svg" && st.size <= MAX_IMAGE_BYTES) {
    const buf = await fs.readFile(resolved);
    return {
      mode: "local",
      path: resolved,
      name,
      size: st.size,
      mtimeMs: st.mtimeMs,
      isBinary: true,
      isImage: true,
      mimeType: imageMime,
      dataUrl: `data:${imageMime};base64,${buf.toString("base64")}`,
      truncated: false,
    };
  }

  const isNotebook = ext === ".ipynb";
  const effectiveCap = isNotebook ? MAX_NOTEBOOK_BYTES : Math.max(1024, Math.min(maxBytes, 512 * 1024));
  const readLen = Math.min(st.size, effectiveCap);
  const fh = await fs.open(resolved, "r");
  const buf = Buffer.alloc(readLen);
  try {
    const { bytesRead } = await fh.read(buf, 0, readLen, 0);
    const slice = buf.subarray(0, bytesRead);
    const sample = slice.subarray(0, Math.min(8192, bytesRead));
    const isBinary = sample.includes(0);

    if (isBinary) {
      return {
        mode: "local",
        path: resolved,
        name,
        size: st.size,
        mtimeMs: st.mtimeMs,
        isBinary: true,
        isImage: Boolean(imageMime),
        mimeType: imageMime,
        truncated: st.size > bytesRead,
      };
    }

    const content = slice.toString("utf8");
    return {
      mode: "local",
      path: resolved,
      name,
      size: st.size,
      mtimeMs: st.mtimeMs,
      isBinary: false,
      isImage: ext === ".svg",
      isNotebook,
      mimeType: imageMime,
      content,
      truncated: st.size > bytesRead,
      lineCount: content === "" ? 0 : content.split(/\r?\n/).length,
      language: isNotebook ? "ipynb" : detectLanguage(resolved),
    };
  } finally {
    await fh.close();
  }
}

export async function writeLocalTextFile(
  inputPath: string,
  content: string
): Promise<{ path: string; bytes: number }> {
  const resolved = expandLocalPath(inputPath);
  const buf = Buffer.from(content, "utf8");
  const tmp = `${resolved}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmp, buf);
  await fs.rename(tmp, resolved);
  return { path: resolved, bytes: buf.length };
}

const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|ico)$/i;

export function sanitizeUploadName(rawName: string): string {
  const base = path.basename(rawName || "upload.bin").replace(/[\x00-\x1f/\\<>:"|?*]/g, "_").trim();
  const safe = base.replace(/^\.+/, "") || "upload.bin";
  return safe.slice(0, 120);
}

export async function stageLocalUpload(
  dataDir: string,
  rawName: string,
  base64: string,
  mimeType = "application/octet-stream"
): Promise<StagedUploadResult> {
  const cleanB64 = base64.replace(/^data:[^;]+;base64,/, "").trim();
  const buf = Buffer.from(cleanB64, "base64");
  if (buf.length > MAX_UPLOAD_BYTES) {
    throw new Error(`上传文件过大（上限 ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB）`);
  }
  const safeName = sanitizeUploadName(rawName);
  const uploadsDir = path.join(dataDir, "uploads");
  await fs.mkdir(uploadsDir, { recursive: true });
  const uniqueName = `${Date.now()}-${crypto.randomBytes(3).toString("hex")}-${safeName}`;
  const target = path.join(uploadsDir, uniqueName);
  await fs.writeFile(target, buf, { mode: 0o600 });
  const isImage = mimeType.startsWith("image/") || IMAGE_EXT_RE.test(safeName);
  return {
    path: target,
    name: safeName,
    bytes: buf.length,
    mimeType: mimeType || "application/octet-stream",
    isImage,
  };
}

export async function searchLocalTree(
  rootInput: string,
  query: string,
  showHidden: boolean
): Promise<SearchTreeResult> {
  const rootPath = expandLocalPath(rootInput);
  const q = query.trim().toLowerCase();
  if (!q) {
    return { mode: "local", rootPath, query, hits: [], truncated: false };
  }

  const hits: SearchHit[] = [];
  let dirsVisited = 0;
  let truncated = false;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootPath, depth: 0 }];
  const maxDepth = 8;

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (dirsVisited >= MAX_SEARCH_DIRS_VISITED) {
      truncated = true;
      break;
    }
    dirsVisited++;

    let dirents;
    try {
      dirents = await fs.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const d of dirents) {
      if (!showHidden && d.name.startsWith(".")) continue;
      const fullPath = path.join(current.dir, d.name);
      const rel = path.relative(rootPath, fullPath);
      const isDir = d.isDirectory();

      if (d.name.toLowerCase().includes(q) || rel.toLowerCase().includes(q)) {
        hits.push({
          name: d.name,
          path: fullPath,
          relativePath: rel,
          isDir,
        });
        if (hits.length >= MAX_SEARCH_HITS) {
          truncated = true;
          break;
        }
      }

      if (
        isDir &&
        current.depth < maxDepth &&
        !IGNORED_SEARCH_DIRS.has(d.name)
      ) {
        queue.push({ dir: fullPath, depth: current.depth + 1 });
      }
    }
    if (truncated) break;
  }

  return {
    mode: "local",
    rootPath,
    query,
    hits,
    truncated,
  };
}

export async function statLocalFiles(paths: string[]): Promise<StatFilesResult> {
  const stats: Record<string, FileStatEntry> = {};
  const unique = Array.from(new Set(paths.filter(Boolean))).slice(0, 80);
  await Promise.all(
    unique.map(async (p) => {
      try {
        const resolved = expandLocalPath(p);
        const st = await fs.stat(resolved);
        stats[p] = {
          exists: true,
          isDir: st.isDirectory(),
          size: st.size,
          mtimeMs: Math.round(st.mtimeMs),
        };
      } catch {
        stats[p] = { exists: false, isDir: false, size: 0, mtimeMs: 0 };
      }
    })
  );
  return { mode: "local", stats };
}

function formatUnixPermissions(modeBits: number, isDir: boolean, isSymlink: boolean): {
  permissions: string;
  modeOctal: string;
} {
  const lead = isSymlink ? "l" : isDir ? "d" : "-";
  const chars = "rwxrwxrwx";
  let perms = lead;
  for (let i = 0; i < 9; i++) {
    perms += modeBits & (1 << (8 - i)) ? chars[i] : "-";
  }
  const modeOctal = (modeBits & 0o7777).toString(8).padStart(4, "0");
  return { permissions: perms, modeOctal };
}

export async function getLocalFileInfo(inputPath: string): Promise<FileInfoResult> {
  const resolved = expandLocalPath(inputPath);
  const lst = await fs.lstat(resolved);
  const isSymlink = lst.isSymbolicLink();
  let symlinkTarget: string | undefined;
  let st = lst;
  if (isSymlink) {
    try {
      symlinkTarget = await fs.readlink(resolved);
    } catch {
      // ignore
    }
    try {
      st = await fs.stat(resolved);
    } catch {
      st = lst;
    }
  }
  const isDir = st.isDirectory();
  const type: FileInfoResult["type"] = isSymlink ? "symlink" : isDir ? "dir" : "file";
  const name = path.basename(resolved) || resolved;
  const parentDir = path.dirname(resolved);
  const ext = !isDir ? path.extname(name).toLowerCase() : "";
  const { permissions, modeOctal } = formatUnixPermissions(lst.mode, isDir, isSymlink);

  let childCount: number | undefined;
  let lineCount: number | undefined;
  if (isDir) {
    try {
      const items = await fs.readdir(resolved);
      childCount = items.length;
    } catch {
      // ignore
    }
  } else if (st.size <= 2 * 1024 * 1024) {
    try {
      const buf = await fs.readFile(resolved);
      const sample = buf.subarray(0, Math.min(8192, buf.length));
      if (!sample.includes(0)) {
        const txt = buf.toString("utf8");
        lineCount = txt.length === 0 ? 0 : txt.replace(/\r?\n$/, "").split(/\r?\n/).length;
      }
    } catch {
      // ignore
    }
  }

  return {
    mode: "local",
    path: resolved,
    name,
    parentDir,
    type,
    symlinkTarget,
    size: st.size,
    mtimeMs: Math.round(st.mtimeMs),
    atimeMs: Math.round(st.atimeMs),
    ctimeMs: Math.round(st.ctimeMs),
    birthtimeMs: st.birthtimeMs ? Math.round(st.birthtimeMs) : undefined,
    permissions,
    modeOctal,
    owner: typeof st.uid === "number" ? `uid:${st.uid}` : undefined,
    group: typeof st.gid === "number" ? `gid:${st.gid}` : undefined,
    extension: ext || undefined,
    lineCount,
    childCount,
  };
}
