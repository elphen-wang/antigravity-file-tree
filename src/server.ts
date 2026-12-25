import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  registerAppResource,
  registerAppTool as _registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import {
  expandLocalPath,
  getLocalFileInfo,
  getQuickRoots,
  listLocalDir,
  readLocalFile,
  renameLocalPath,
  searchLocalTree,
  stageLocalUpload,
  statLocalFiles,
  writeLocalTextFile,
} from "./local.js";
import {
  disconnectRemoteConnection,
  discoverSshConfigHosts,
  getRemoteFileInfo,
  listRemoteDir,
  readRemoteFile,
  renameRemotePath,
  searchRemoteTree,
  stageRemoteUpload,
  statRemoteFiles,
  testRemoteConnection,
  writeRemoteTextFile,
} from "./ssh.js";
import {
  discoverCodingAgents,
  discoverLocalProjects,
  discoverPythonEnvs,
  discoverRemoteProjects,
} from "./projects.js";
import {
  closeNotebookKernel,
  closeKernelsForHost,
  runNotebookCell,
} from "./notebook.js";
import {
  closeTunnelsForHost,
  discoverJupyter,
  executeOnJupyterServer,
  openJupyterTunnel,
  restartOnJupyterServer,
} from "./jupyter.js";
import {
  closeAgentRunsForHost,
  pollAgentTurn,
  startAgentTurn,
  stopAgentTurn,
} from "./agent-chat.js";
import { listAgentHistory, loadAgentHistory } from "./agent-history.js";
import {
  heartbeatStandaloneWindow,
  markStandaloneWindowClosed,
  openStandaloneWindow,
  pollDockBackSignal,
  recallStandaloneWindow,
  signalDockBackToAntigravity,
} from "./standalone-bridge.js";
import {
  closeTerminalSession,
  closeTerminalsForHost,
  createTerminalSession,
  pollTerminalSession,
  resizeTerminalSession,
  writeTerminalSession,
} from "./terminal.js";
import { loadState, saveState } from "./state.js";
import { applyGithubUpdate, checkForGithubUpdate } from "./updater.js";
import {
  compressLocalPath,
  compressRemotePath,
  extractLocalArchive,
  extractRemoteArchive,
} from "./archive.js";
import type { AppInitPayload, ListDirResult, RemoteTarget } from "./types.js";

const APP_URI = "ui://file-tree/app.html";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

function parseDataDir(): string {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith("--data-dir=")) {
      const val = arg.slice("--data-dir=".length).trim();
      if (val) return val;
    }
  }
  return path.join(os.homedir(), ".gemini", "config", "plugins", "file-tree", ".data");
}

const DATA_DIR = parseDataDir();

async function readAppHtml(): Promise<string> {
  const htmlPath =
    process.env.FILE_TREE_APP_HTML || path.resolve(__dirname, "app.html");
  return fs.readFile(htmlPath, "utf8");
}

let cachedPdfAssets: {
  cmaps: Record<string, string>;
  standardFonts: Record<string, string>;
} | null = null;

async function getPdfAssetBase64(
  kind: "cMapUrl" | "standardFontDataUrl",
  filename: string
): Promise<string> {
  if (!filename || filename.includes("/") || filename.includes("\\") || filename.includes("..")) {
    throw new Error("Invalid PDF asset filename");
  }

  // Prefer packed dist/pdf-assets.json.gz (works in zero-build installs without node_modules)
  if (!cachedPdfAssets) {
    try {
      const gz = await fs.readFile(path.resolve(__dirname, "pdf-assets.json.gz"));
      cachedPdfAssets = JSON.parse(gunzipSync(gz).toString("utf8")) as {
        cmaps: Record<string, string>;
        standardFonts: Record<string, string>;
      };
    } catch {
      cachedPdfAssets = { cmaps: {}, standardFonts: {} };
    }
  }

  const bucket = kind === "cMapUrl" ? cachedPdfAssets.cmaps : cachedPdfAssets.standardFonts;
  if (bucket[filename]) return bucket[filename];

  // Fallback to node_modules/pdfjs-dist during local dev
  const sub = kind === "cMapUrl" ? "cmaps" : "standard_fonts";
  const diskPath = path.join(PLUGIN_ROOT, "node_modules", "pdfjs-dist", sub, filename);
  const raw = await fs.readFile(diskPath);
  const b64 = raw.toString("base64");
  bucket[filename] = b64;
  return b64;
}

const remoteTargetSchema = z.object({
  host: z.string().min(1),
  user: z.string().optional(),
  port: z.number().int().min(1).max(65535).optional(),
  identityFile: z.string().optional(),
});

const server = new McpServer(
  {
    name: "file-tree",
    version: "1.0.0",
  },
  {
    capabilities: {
      resources: {},
      tools: {},
    },
  }
);

// Unified dispatcher so both MCP iframe and standalone desktop windows share all ft_* tools
const toolDispatchers = new Map<string, (rawArgs: Record<string, unknown>) => Promise<unknown>>();

function registerAppTool(
  srv: McpServer,
  name: string,
  config: any,
  handler: (args: any) => Promise<any>
) {
  toolDispatchers.set(name, async (rawArgs) => {
    const parsed = config?.inputSchema ? config.inputSchema.parse(rawArgs ?? {}) : (rawArgs ?? {});
    return handler(parsed);
  });
  return _registerAppTool(srv, name, config, handler);
}

async function dispatchBridgeTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const fn = toolDispatchers.get(name);
  if (!fn) {
    return { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] };
  }
  return fn(args);
}

// 1. Register the self-contained HTML UI resource
registerAppResource(
  server,
  "File Tree Explorer",
  APP_URI,
  {
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => {
    const html = await readAppHtml();
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: html,
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    };
  }
);

async function buildInitPayload(args?: {
  mode?: "local" | "remote";
  path?: string;
  host?: string;
  user?: string;
  port?: number;
  identityFile?: string;
}): Promise<AppInitPayload> {
  const [state, sshConfigHosts, quickRoots] = await Promise.all([
    loadState(DATA_DIR),
    discoverSshConfigHosts(),
    getQuickRoots(),
  ]);

  const requestedMode: "local" | "remote" =
    args?.mode ?? (args?.host ? "remote" : state.lastMode);

  let initialListing: ListDirResult | undefined;
  let initialError: string | undefined;
  let overrideTarget: AppInitPayload["overrideTarget"];

  if (requestedMode === "remote") {
    // Only connect automatically if the caller explicitly passed a host in tool args.
    // Otherwise start disconnected and let the user explicitly click Connect.
    if (args?.host) {
      const remote: RemoteTarget = {
        host: args.host,
        user: args.user,
        port: args.port,
        identityFile: args.identityFile,
      };
      const remotePath = args?.path || state.lastRemotePath || "~";
      overrideTarget = { mode: "remote", path: remotePath, remote };
      try {
        initialListing = await listRemoteDir(remote, remotePath, state.showHidden);
      } catch (err) {
        initialError = err instanceof Error ? err.message : String(err);
      }
    }
  } else {
    const localPath = expandLocalPath(args?.path || state.lastLocalPath || os.homedir());
    if (args?.path) {
      overrideTarget = { mode: "local", path: localPath };
    }
    try {
      initialListing = await listLocalDir(localPath, state.showHidden);
    } catch (err) {
      // Fallback to home directory if saved path no longer exists
      try {
        initialListing = await listLocalDir(os.homedir(), state.showHidden);
        initialError = `Saved path unavailable (${localPath}), fell back to home directory.`;
      } catch (fallbackErr) {
        initialError =
          fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
      }
    }
  }

  return {
    state,
    sshConfigHosts,
    quickRoots,
    initialListing,
    initialError,
    overrideTarget,
  };
}

const openFileTreeSchema = z.object({
  mode: z
    .enum(["local", "remote"])
    .optional()
    .describe("Browse mode: 'local' (default) or 'remote' (SSH)"),
  path: z
    .string()
    .optional()
    .describe("Initial directory path to open (local path or remote path like '~' or '/var/www')"),
  host: z
    .string()
    .optional()
    .describe("SSH host alias (from ~/.ssh/config) or hostname/IP when mode is 'remote'"),
  user: z.string().optional().describe("Optional SSH username"),
  port: z.number().int().min(1).max(65535).optional().describe("Optional SSH port"),
  identityFile: z.string().optional().describe("Optional SSH private key path"),
});

// 2. Primary + secondary aux_pane entrypoints (allows opening multiple outer File Tree tabs via Antigravity "+")
function registerFileTreeEntrypoint(toolName: string, tabTitle: string, defaultStartHome: boolean) {
  registerAppTool(
    server,
    toolName,
    {
      title: tabTitle,
      description:
        toolName === "open_file_tree"
          ? "Open the visual File Tree explorer in the side pane. Supports browsing local directories and remote SSH servers, previewing files, Notebook execution, terminal, and Claude Code / Codex chat."
          : `Open an additional independent ${tabTitle} tab in the Antigravity side pane.`,
      inputSchema: openFileTreeSchema,
      _meta: {
        ui: {
          resourceUri: APP_URI,
        },
        "com.google.antigravity/ui": {
          entrypoints: [{ type: "aux_pane", title: tabTitle }],
        },
      },
    },
    async (args: z.infer<typeof openFileTreeSchema>) => {
      const hasExplicitArgs = Boolean(args?.mode || args?.path || args?.host);
      const payload = await buildInitPayload(args);
      if (defaultStartHome && !hasExplicitArgs) {
        payload.startHome = true;
        payload.initialListing = undefined;
      }
      const summary = payload.initialListing
        ? `Opened ${tabTitle} (${payload.initialListing.mode}${
            payload.initialListing.host ? `:${payload.initialListing.host}` : ""
          }) at ${payload.initialListing.path} (${payload.initialListing.totalCount} items).`
        : payload.initialError
        ? `Opened ${tabTitle} with warning: ${payload.initialError}`
        : `Opened ${tabTitle} explorer.`;

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    }
  );
}

registerFileTreeEntrypoint("open_file_tree", "File Tree", false);

// 3. App-only tools (hidden from model, called interactively by the sidebar UI)
const APP_ONLY_META = {
  ui: {
    visibility: ["app" as const],
  },
};

function appJsonResult<T>(data: T) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
    structuredContent: data as unknown as Record<string, unknown>,
  };
}

registerAppTool(
  server,
  "ft_get_init",
  {
    title: "Get File Tree state",
    description: "Fetch persisted state, bookmarks, and discovered SSH hosts.",
    inputSchema: z.object({}),
    _meta: APP_ONLY_META,
  },
  async () => {
    const payload = await buildInitPayload();
    return appJsonResult(payload);
  }
);

const listDirSchema = z.object({
  mode: z.enum(["local", "remote"]),
  path: z.string().default("~"),
  showHidden: z.boolean().default(false),
  remote: remoteTargetSchema.optional(),
});

registerAppTool(
  server,
  "ft_list_dir",
  {
    title: "List directory",
    description: "List entries in a local or remote SSH directory.",
    inputSchema: listDirSchema,
    _meta: APP_ONLY_META,
  },
  async ({ mode, path: dirPath, showHidden, remote }: z.infer<typeof listDirSchema>) => {
    try {
      let result: ListDirResult;
      if (mode === "local") {
        result = await listLocalDir(dirPath, showHidden);
      } else {
        if (!remote?.host) throw new Error("Remote SSH host is required");
        result = await listRemoteDir(remote, dirPath, showHidden);
      }
      return appJsonResult(result);
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: err instanceof Error ? err.message : String(err),
          },
        ],
      };
    }
  }
);

const readFileSchema = z.object({
  mode: z.enum(["local", "remote"]),
  path: z.string().min(1),
  maxBytes: z.number().int().min(1024).max(4 * 1024 * 1024).optional(),
  remote: remoteTargetSchema.optional(),
});

registerAppTool(
  server,
  "ft_read_file",
  {
    title: "Read file preview",
    description: "Read a local or remote file for preview or context attachment.",
    inputSchema: readFileSchema,
    _meta: APP_ONLY_META,
  },
  async ({ mode, path: filePath, maxBytes, remote }: z.infer<typeof readFileSchema>) => {
    try {
      let result;
      if (mode === "local") {
        result = await readLocalFile(filePath, maxBytes);
      } else {
        if (!remote?.host) throw new Error("Remote SSH host is required");
        result = await readRemoteFile(remote, filePath, maxBytes);
      }
      return appJsonResult(result);
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: err instanceof Error ? err.message : String(err),
          },
        ],
      };
    }
  }
);

const statFilesSchema = z.object({
  mode: z.enum(["local", "remote"]),
  paths: z.array(z.string().min(1)).max(80),
  remote: remoteTargetSchema.optional(),
});

registerAppTool(
  server,
  "ft_stat_files",
  {
    title: "Stat open files for auto-refresh",
    description: "Check mtime and size of open local or remote files to detect external updates.",
    inputSchema: statFilesSchema,
    _meta: APP_ONLY_META,
  },
  async ({ mode, paths, remote }: z.infer<typeof statFilesSchema>) => {
    try {
      const result =
        mode === "local"
          ? await statLocalFiles(paths)
          : (() => {
              if (!remote?.host) throw new Error("Remote SSH host is required");
              return statRemoteFiles(remote, paths);
            })();
      return appJsonResult(await result);
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: err instanceof Error ? err.message : String(err),
          },
        ],
      };
    }
  }
);

const fileInfoSchema = z.object({
  mode: z.enum(["local", "remote"]),
  path: z.string().min(1),
  remote: remoteTargetSchema.optional(),
});

const renamePathSchema = z.object({
  mode: z.enum(["local", "remote"]),
  path: z.string().min(1),
  newName: z.string().min(1).max(255),
  remote: remoteTargetSchema.optional(),
});

registerAppTool(
  server,
  "ft_rename_path",
  {
    title: "Rename file or directory",
    description: "Safely rename a local or remote file or folder without overwriting existing entries.",
    inputSchema: renamePathSchema,
    _meta: APP_ONLY_META,
  },
  async ({ mode, path: targetPath, newName, remote }: z.infer<typeof renamePathSchema>) => {
    try {
      const result =
        mode === "local"
          ? await renameLocalPath(targetPath, newName)
          : (() => {
              if (!remote?.host) throw new Error("Remote SSH host is required");
              return renameRemotePath(remote, targetPath, newName);
            })();
      return appJsonResult(await result);
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: err instanceof Error ? err.message : String(err),
          },
        ],
      };
    }
  }
);

const compressPathSchema = z.object({
  mode: z.enum(["local", "remote"]),
  sourcePath: z.string().min(1),
  format: z.enum(["zip", "tar.gz", "tar.bz2", "tar.xz", "tar", "7z", "gz"]),
  outputDir: z.string().optional(),
  outputName: z.string().min(1).max(255),
  remote: remoteTargetSchema.optional(),
});

registerAppTool(
  server,
  "ft_compress_path",
  {
    title: "Compress file or directory",
    description: "Compress a local or remote file/folder into zip, tar.gz, tar.bz2, tar.xz, tar, 7z, or gz.",
    inputSchema: compressPathSchema,
    _meta: APP_ONLY_META,
  },
  async ({ mode, sourcePath, format, outputDir, outputName, remote }: z.infer<typeof compressPathSchema>) => {
    try {
      const result =
        mode === "local"
          ? await compressLocalPath({ sourcePath, format, outputDir, outputName })
          : (() => {
              if (!remote?.host) throw new Error("Remote SSH host is required");
              return compressRemotePath(remote, { sourcePath, format, outputDir, outputName });
            })();
      return appJsonResult(await result);
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: err instanceof Error ? err.message : String(err),
          },
        ],
      };
    }
  }
);

const extractArchiveSchema = z.object({
  mode: z.enum(["local", "remote"]),
  archivePath: z.string().min(1),
  destDir: z.string().optional(),
  remote: remoteTargetSchema.optional(),
});

registerAppTool(
  server,
  "ft_extract_archive",
  {
    title: "Extract archive file",
    description: "Extract zip, tar.gz/tgz, tar.bz2, tar.xz, tar.zst, tar, gz, bz2, xz, 7z, or rar to current or custom folder.",
    inputSchema: extractArchiveSchema,
    _meta: APP_ONLY_META,
  },
  async ({ mode, archivePath, destDir, remote }: z.infer<typeof extractArchiveSchema>) => {
    try {
      const result =
        mode === "local"
          ? await extractLocalArchive({ archivePath, destDir })
          : (() => {
              if (!remote?.host) throw new Error("Remote SSH host is required");
              return extractRemoteArchive(remote, { archivePath, destDir });
            })();
      return appJsonResult(await result);
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: err instanceof Error ? err.message : String(err),
          },
        ],
      };
    }
  }
);

const pdfAssetSchema = z.object({
  kind: z.enum(["cMapUrl", "standardFontDataUrl"]),
  filename: z.string().min(1).max(160),
});

registerAppTool(
  server,
  "ft_pdf_asset",
  {
    title: "Load PDF.js CMap or standard font",
    description: "Return bundled PDF.js CMap (CJK) or standard font bytes as base64 for CSP-safe PDF rendering.",
    inputSchema: pdfAssetSchema,
    _meta: APP_ONLY_META,
  },
  async ({ kind, filename }: z.infer<typeof pdfAssetSchema>) => {
    try {
      const dataBase64 = await getPdfAssetBase64(kind, filename);
      return appJsonResult({ dataBase64 });
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: err instanceof Error ? err.message : String(err),
          },
        ],
      };
    }
  }
);

registerAppTool(
  server,
  "ft_file_info",
  {
    title: "Get file metadata",
    description: "Inspect basic file or directory metadata (size, timestamps, permissions, owner, line/item count).",
    inputSchema: fileInfoSchema,
    _meta: APP_ONLY_META,
  },
  async ({ mode, path: targetPath, remote }: z.infer<typeof fileInfoSchema>) => {
    try {
      const result =
        mode === "local"
          ? await getLocalFileInfo(targetPath)
          : (() => {
              if (!remote?.host) throw new Error("Remote SSH host is required");
              return getRemoteFileInfo(remote, targetPath);
            })();
      return appJsonResult(await result);
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: err instanceof Error ? err.message : String(err),
          },
        ],
      };
    }
  }
);

const searchTreeSchema = z.object({
  mode: z.enum(["local", "remote"]),
  rootPath: z.string().min(1),
  query: z.string().min(1),
  showHidden: z.boolean().default(false),
  remote: remoteTargetSchema.optional(),
});

registerAppTool(
  server,
  "ft_search_tree",
  {
    title: "Search files in tree",
    description: "Search files and folders by name under the current root.",
    inputSchema: searchTreeSchema,
    _meta: APP_ONLY_META,
  },
  async ({ mode, rootPath, query, showHidden, remote }: z.infer<typeof searchTreeSchema>) => {
    try {
      let result;
      if (mode === "local") {
        result = await searchLocalTree(rootPath, query, showHidden);
      } else {
        if (!remote?.host) throw new Error("Remote SSH host is required");
        result = await searchRemoteTree(remote, rootPath, query, showHidden);
      }
      return appJsonResult(result);
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: err instanceof Error ? err.message : String(err),
          },
        ],
      };
    }
  }
);

const saveStateSchema = z.object({
  lastMode: z.enum(["local", "remote"]).optional(),
  lastLocalPath: z.string().optional(),
  lastRemoteProfileId: z.string().optional(),
  lastRemotePath: z.string().optional(),
  showHidden: z.boolean().optional(),
  bookmarks: z
    .array(
      z.object({
        id: z.string(),
        label: z.string(),
        mode: z.enum(["local", "remote"]),
        path: z.string(),
        remote: remoteTargetSchema.optional(),
      })
    )
    .optional(),
  remoteProfiles: z
    .array(
      z.object({
        id: z.string(),
        label: z.string(),
        host: z.string(),
        user: z.string().optional(),
        port: z.number().int().min(1).max(65535).optional(),
        identityFile: z.string().optional(),
        defaultPath: z.string(),
        fromSshConfig: z.boolean().optional(),
      })
    )
    .optional(),
  recentLocalPaths: z.array(z.string()).optional(),
  hostProjects: z
    .record(
      z.string(),
      z.object({
        defaultPath: z.string().optional(),
        pinned: z.array(z.object({ label: z.string(), path: z.string() })),
      })
    )
    .optional(),
  pythonByHost: z.record(z.string(), z.string()).optional(),
  agentPrefs: z
    .record(
      z.string(),
      z.object({
        selectedModel: z.string().optional(),
        customModel: z.string().optional(),
        selectedEffort: z.string().optional(),
        permissionMode: z.string().optional(),
      })
    )
    .optional(),
  workspaceSnapshots: z
    .record(
      z.string(),
      z.object({
        key: z.string(),
        mode: z.enum(["local", "remote"]),
        rootPath: z.string(),
        remote: remoteTargetSchema.optional(),
        expandedDirs: z.array(z.string()),
        selectedPath: z.string().optional(),
        openTabs: z.array(
          z.object({
            kind: z.enum(["file", "agent"]),
            title: z.string(),
            path: z.string().optional(),
            agentId: z.enum(["claude", "codex"]).optional(),
            sessionId: z.string().optional(),
            sessionTitle: z.string().optional(),
            groupIdx: z.union([z.literal(0), z.literal(1)]).optional(),
          })
        ),
        primaryTabId: z.string().optional(),
        secondaryTabId: z.string().optional(),
        wbSplitPct: z.number().optional(),
        treeCollapsed: z.boolean().optional(),
        updatedAtMs: z.number(),
      })
    )
    .optional(),
  lang: z.enum(["zh", "en", "ja", "ko"]).optional(),
  previewDock: z.enum(["right", "bottom", "top", "left"]).optional(),
  termDock: z.enum(["bottom", "top", "right"]).optional(),
  ignoredUpdateId: z.string().optional(),
  lastUpdateCheckMs: z.number().optional(),
});

registerAppTool(
  server,
  "ft_save_state",
  {
    title: "Save File Tree state",
    description: "Persist bookmarks, saved SSH profiles, and preferences.",
    inputSchema: saveStateSchema,
    _meta: APP_ONLY_META,
  },
  async (patch: z.infer<typeof saveStateSchema>) => {
    const saved = await saveState(DATA_DIR, patch);
    return appJsonResult({ state: saved });
  }
);

const checkUpdateSchema = z.object({
  force: z.boolean().optional(),
  overrideCommit: z.string().optional(),
});

registerAppTool(
  server,
  "ft_check_update",
  {
    title: "Check GitHub for updates",
    description: "Check whether a newer release or commit is available on GitHub.",
    inputSchema: checkUpdateSchema,
    _meta: APP_ONLY_META,
  },
  async ({ overrideCommit }: z.infer<typeof checkUpdateSchema>) => {
    const res = await checkForGithubUpdate(PLUGIN_ROOT, overrideCommit);
    if (res.ok) {
      await saveState(DATA_DIR, { lastUpdateCheckMs: Date.now() }).catch(() => {});
    }
    return appJsonResult(res);
  }
);

const applyUpdateSchema = z.object({
  targetRef: z.string().optional(),
});

registerAppTool(
  server,
  "ft_apply_update",
  {
    title: "Download and apply update",
    description: "Download the latest version from GitHub and update the plugin files.",
    inputSchema: applyUpdateSchema,
    _meta: APP_ONLY_META,
  },
  async ({ targetRef }: z.infer<typeof applyUpdateSchema>) => {
    const res = await applyGithubUpdate(PLUGIN_ROOT, targetRef);
    return appJsonResult(res);
  }
);

const testSshSchema = z.object({
  remote: remoteTargetSchema,
});

registerAppTool(
  server,
  "ft_test_ssh",
  {
    title: "Test SSH connection",
    description: "Verify SSH connectivity and fetch remote home directory.",
    inputSchema: testSshSchema,
    _meta: APP_ONLY_META,
  },
  async ({ remote }: z.infer<typeof testSshSchema>) => {
    const res = await testRemoteConnection(remote);
    return appJsonResult(res);
  }
);

const disconnectSshSchema = z.object({
  remote: remoteTargetSchema,
});

registerAppTool(
  server,
  "ft_disconnect_ssh",
  {
    title: "Disconnect SSH connection",
    description: "Close the persistent OpenSSH ControlMaster connection for this host.",
    inputSchema: disconnectSshSchema,
    _meta: APP_ONLY_META,
  },
  async ({ remote }: z.infer<typeof disconnectSshSchema>) => {
    closeTerminalsForHost(remote.host);
    closeKernelsForHost(remote.host);
    closeTunnelsForHost(remote.host);
    closeAgentRunsForHost(remote.host);
    const res = await disconnectRemoteConnection(remote);
    return appJsonResult(res);
  }
);

// --- Project & Python Environment Discovery ---
const discoverProjectsSchema = z.object({
  mode: z.enum(["local", "remote"]),
  remote: remoteTargetSchema.optional(),
});

registerAppTool(
  server,
  "ft_discover_projects",
  {
    title: "Discover project directories",
    description: "Auto-detect project root directories locally or on a connected SSH host.",
    inputSchema: discoverProjectsSchema,
    _meta: APP_ONLY_META,
  },
  async ({ mode, remote }: z.infer<typeof discoverProjectsSchema>) => {
    try {
      if (mode === "remote") {
        if (!remote?.host) throw new Error("Remote SSH host is required");
        const res = await discoverRemoteProjects(remote);
        return appJsonResult(res);
      }
      const res = await discoverLocalProjects();
      return appJsonResult(res);
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  }
);

const discoverPythonSchema = z.object({
  mode: z.enum(["local", "remote"]),
  cwd: z.string().default("~"),
  remote: remoteTargetSchema.optional(),
});

registerAppTool(
  server,
  "ft_discover_python",
  {
    title: "Discover Python interpreters",
    description: "List available Python/Conda/venv interpreters locally or over SSH.",
    inputSchema: discoverPythonSchema,
    _meta: APP_ONLY_META,
  },
  async ({ mode, cwd, remote }: z.infer<typeof discoverPythonSchema>) => {
    const envs = await discoverPythonEnvs(mode, cwd, remote);
    return appJsonResult({ envs });
  }
);

const discoverAgentsSchema = z.object({
  mode: z.enum(["local", "remote"]),
  remote: remoteTargetSchema.optional(),
});

registerAppTool(
  server,
  "ft_discover_agents",
  {
    title: "Discover Claude Code and Codex",
    description: "Detect installed Claude Code and Codex CLI or IDE extension binaries locally or over SSH.",
    inputSchema: discoverAgentsSchema,
    _meta: APP_ONLY_META,
  },
  async ({ mode, remote }: z.infer<typeof discoverAgentsSchema>) => {
    const agents = await discoverCodingAgents(mode, remote);
    return appJsonResult({ agents });
  }
);

// --- Non-Terminal Agent Chat GUI Streaming Tools (Claude Code & Codex) ---
const agentSendSchema = z.object({
  agentId: z.enum(["claude", "codex"]),
  command: z.string().min(1),
  mode: z.enum(["local", "remote"]),
  cwd: z.string().default("~"),
  prompt: z.string().min(1),
  sessionId: z.string().optional(),
  permissionMode: z.string().optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  imagePaths: z.array(z.string()).optional(),
  extraDirs: z.array(z.string()).optional(),
  remote: remoteTargetSchema.optional(),
});

registerAppTool(
  server,
  "ft_agent_send",
  {
    title: "Send prompt to Claude Code or Codex chat",
    description: "Start a streaming JSON turn against Claude Code or Codex in the current directory.",
    inputSchema: agentSendSchema,
    _meta: APP_ONLY_META,
  },
  async (args: z.infer<typeof agentSendSchema>) => {
    try {
      return appJsonResult(startAgentTurn(args));
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  }
);

const agentPollSchema = z.object({
  runId: z.string().min(1),
});

registerAppTool(
  server,
  "ft_agent_poll",
  {
    title: "Poll agent chat stream",
    description: "Retrieve streaming blocks and completion status for an active Claude Code or Codex turn.",
    inputSchema: agentPollSchema,
    _meta: APP_ONLY_META,
  },
  async ({ runId }: z.infer<typeof agentPollSchema>) => {
    return appJsonResult(pollAgentTurn(runId));
  }
);

const agentStopSchema = z.object({
  runId: z.string().min(1),
});

registerAppTool(
  server,
  "ft_agent_stop",
  {
    title: "Stop agent turn",
    description: "Abort a running Claude Code or Codex turn.",
    inputSchema: agentStopSchema,
    _meta: APP_ONLY_META,
  },
  async ({ runId }: z.infer<typeof agentStopSchema>) => {
    return appJsonResult(stopAgentTurn(runId));
  }
);

const stageUploadSchema = z.object({
  mode: z.enum(["local", "remote"]),
  name: z.string().min(1),
  base64: z.string().min(1),
  mimeType: z.string().optional(),
  remote: remoteTargetSchema.optional(),
});

registerAppTool(
  server,
  "ft_stage_upload",
  {
    title: "Stage uploaded file for Agent chat",
    description: "Save an uploaded image, PDF, CSV, or any local file so Claude Code / Codex can read it locally or over SSH.",
    inputSchema: stageUploadSchema,
    _meta: APP_ONLY_META,
  },
  async ({ mode, name, base64, mimeType, remote }: z.infer<typeof stageUploadSchema>) => {
    try {
      const res =
        mode === "local"
          ? await stageLocalUpload(DATA_DIR, name, base64, mimeType)
          : (() => {
              if (!remote?.host) throw new Error("远程上传需要先连接 SSH 主机");
              return stageRemoteUpload(remote, name, base64, mimeType);
            })();
      return appJsonResult(await res);
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  }
);

const agentHistoryListSchema = z.object({
  agentId: z.enum(["claude", "codex"]),
  mode: z.enum(["local", "remote"]),
  cwd: z.string().optional(),
  limit: z.number().int().min(1).max(100).optional(),
  remote: remoteTargetSchema.optional(),
});

registerAppTool(
  server,
  "ft_agent_history_list",
  {
    title: "List Claude Code or Codex conversation history",
    description: "List past conversations stored by Claude Code or Codex locally or on a connected SSH host.",
    inputSchema: agentHistoryListSchema,
    _meta: APP_ONLY_META,
  },
  async (args: z.infer<typeof agentHistoryListSchema>) => {
    try {
      const sessions = await listAgentHistory(args);
      return appJsonResult({ sessions });
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  }
);

const agentHistoryLoadSchema = z.object({
  agentId: z.enum(["claude", "codex"]),
  mode: z.enum(["local", "remote"]),
  sessionId: z.string().min(1),
  filePath: z.string().optional(),
  remote: remoteTargetSchema.optional(),
});

registerAppTool(
  server,
  "ft_agent_history_load",
  {
    title: "Load a past Claude Code or Codex conversation",
    description: "Load messages and tool/thinking blocks for a historical Claude Code or Codex session to view and resume.",
    inputSchema: agentHistoryLoadSchema,
    _meta: APP_ONLY_META,
  },
  async (args: z.infer<typeof agentHistoryLoadSchema>) => {
    try {
      const detail = await loadAgentHistory(args);
      return appJsonResult(detail);
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  }
);

// --- Standalone Desktop Window Pop-Out & Dock-Back ---
const popoutWindowSchema = z.object({
  wsKey: z.string().optional(),
  label: z.string().optional(),
  originIndex: z.number().int().min(0).optional(),
  theme: z.enum(["dark", "light"]).optional(),
  blank: z.boolean().optional(),
});

registerAppTool(
  server,
  "ft_popout_window",
  {
    title: "Open File Tree in a standalone window",
    description: "Launch an independent desktop window backed by the local File Tree bridge.",
    inputSchema: popoutWindowSchema,
    _meta: APP_ONLY_META,
  },
  async (args: z.infer<typeof popoutWindowSchema>) => {
    try {
      const res = await openStandaloneWindow({
        dataDir: DATA_DIR,
        readAppHtml,
        dispatchTool: dispatchBridgeTool,
        wsKey: args.wsKey,
        label: args.label,
        originIndex: args.originIndex,
        theme: args.theme,
        blank: args.blank,
      });
      return appJsonResult(res);
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  }
);

const dockBackSchema = z.object({
  windowId: z.string().optional(),
  wsKey: z.string().optional(),
  originIndex: z.number().int().min(0).optional(),
  mode: z.enum(["local", "remote"]).optional(),
  rootPath: z.string().optional(),
  remote: remoteTargetSchema.optional(),
});

registerAppTool(
  server,
  "ft_dock_back",
  {
    title: "Dock standalone File Tree back into Antigravity",
    description: "Signal Antigravity to restore this workspace and bring Antigravity to the foreground.",
    inputSchema: dockBackSchema,
    _meta: APP_ONLY_META,
  },
  async (args: z.infer<typeof dockBackSchema>) => {
    return appJsonResult(signalDockBackToAntigravity(args));
  }
);

const pollDockBackSchema = z.object({
  consume: z.boolean().optional(),
});

registerAppTool(
  server,
  "ft_poll_dock_back",
  {
    title: "Check if a standalone window docked back",
    description: "Poll for a pending dock-back handoff and active standalone windows.",
    inputSchema: pollDockBackSchema,
    _meta: APP_ONLY_META,
  },
  async ({ consume }: z.infer<typeof pollDockBackSchema>) => {
    return appJsonResult(pollDockBackSignal(Boolean(consume)));
  }
);

const windowHeartbeatSchema = z.object({
  windowId: z.string().min(1),
  wsKey: z.string().optional(),
  label: z.string().optional(),
});

registerAppTool(
  server,
  "ft_window_heartbeat",
  {
    title: "Standalone window heartbeat",
    description: "Keep standalone window status synced and check if Antigravity requested recall.",
    inputSchema: windowHeartbeatSchema,
    _meta: APP_ONLY_META,
  },
  async (args: z.infer<typeof windowHeartbeatSchema>) => {
    return appJsonResult(heartbeatStandaloneWindow(args));
  }
);

const recallWindowSchema = z.object({
  windowId: z.string().min(1),
});

registerAppTool(
  server,
  "ft_recall_window",
  {
    title: "Recall standalone window back into Antigravity",
    description: "Ask a standalone File Tree window to save its latest state, close, and return to Antigravity.",
    inputSchema: recallWindowSchema,
    _meta: APP_ONLY_META,
  },
  async ({ windowId }: z.infer<typeof recallWindowSchema>) => {
    return appJsonResult(recallStandaloneWindow(windowId));
  }
);

const windowClosedSchema = z.object({
  windowId: z.string().min(1),
});

registerAppTool(
  server,
  "ft_window_closed",
  {
    title: "Notify standalone window closed",
    description: "Unregister a closed standalone window so Antigravity updates immediately.",
    inputSchema: windowClosedSchema,
    _meta: APP_ONLY_META,
  },
  async ({ windowId }: z.infer<typeof windowClosedSchema>) => {
    return appJsonResult(markStandaloneWindowClosed(windowId));
  }
);

// --- Write/Save Text File (used for saving .ipynb) ---
const writeFileSchema = z.object({
  mode: z.enum(["local", "remote"]),
  path: z.string().min(1),
  content: z.string(),
  remote: remoteTargetSchema.optional(),
});

registerAppTool(
  server,
  "ft_write_file",
  {
    title: "Save text/notebook file",
    description: "Write updated file content (such as an edited or executed .ipynb notebook).",
    inputSchema: writeFileSchema,
    _meta: APP_ONLY_META,
  },
  async ({ mode, path: filePath, content, remote }: z.infer<typeof writeFileSchema>) => {
    try {
      const res =
        mode === "local"
          ? await writeLocalTextFile(filePath, content)
          : (() => {
              if (!remote?.host) throw new Error("Remote SSH host is required");
              return writeRemoteTextFile(remote, filePath, content);
            })();
      return appJsonResult(await res);
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  }
);

// --- Jupyter Notebook Runner Tools ---
const nbRunSchema = z.object({
  mode: z.enum(["local", "remote"]),
  notebookPath: z.string().min(1),
  code: z.string(),
  pythonPath: z.string().optional(),
  remote: remoteTargetSchema.optional(),
  timeoutMs: z.number().int().min(5000).max(300000).optional(),
});

registerAppTool(
  server,
  "ft_nb_run_cell",
  {
    title: "Run notebook cell",
    description: "Execute a Python code cell in a persistent notebook kernel (local or SSH).",
    inputSchema: nbRunSchema,
    _meta: APP_ONLY_META,
  },
  async (args: z.infer<typeof nbRunSchema>) => {
    try {
      const res = await runNotebookCell(args);
      return appJsonResult(res);
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  }
);

const nbRestartSchema = z.object({
  mode: z.enum(["local", "remote"]),
  notebookPath: z.string().min(1),
  host: z.string().optional(),
});

registerAppTool(
  server,
  "ft_nb_restart",
  {
    title: "Restart notebook kernel",
    description: "Terminate and reset the persistent Python kernel for a notebook.",
    inputSchema: nbRestartSchema,
    _meta: APP_ONLY_META,
  },
  async ({ mode, notebookPath, host }: z.infer<typeof nbRestartSchema>) => {
    const res = closeNotebookKernel(mode, notebookPath, host);
    return appJsonResult(res);
  }
);

// --- Remote / Local Jupyter Server Tools ---
const jupyterDiscoverSchema = z.object({
  mode: z.enum(["local", "remote"]),
  remote: remoteTargetSchema.optional(),
});

registerAppTool(
  server,
  "ft_jupyter_discover",
  {
    title: "Discover Jupyter servers and kernelspecs",
    description: "Find running Jupyter servers and installed Jupyter kernelspecs locally or over SSH.",
    inputSchema: jupyterDiscoverSchema,
    _meta: APP_ONLY_META,
  },
  async ({ mode, remote }: z.infer<typeof jupyterDiscoverSchema>) => {
    try {
      const res = await discoverJupyter(mode, remote);
      return appJsonResult(res);
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  }
);

const jupyterRunSchema = z.object({
  mode: z.enum(["local", "remote"]),
  serverUrl: z.string().min(1),
  token: z.string().optional(),
  rootDir: z.string().optional(),
  notebookPath: z.string().min(1),
  kernelName: z.string().optional(),
  code: z.string(),
  remote: remoteTargetSchema.optional(),
});

registerAppTool(
  server,
  "ft_jupyter_run_cell",
  {
    title: "Execute cell on Jupyter Server",
    description: "Run a notebook cell against a live Jupyter Server kernel (reusing server sessions).",
    inputSchema: jupyterRunSchema,
    _meta: APP_ONLY_META,
  },
  async (args: z.infer<typeof jupyterRunSchema>) => {
    try {
      const res = await executeOnJupyterServer(args);
      return appJsonResult(res);
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  }
);

const jupyterRestartSchema = z.object({
  mode: z.enum(["local", "remote"]),
  serverUrl: z.string().min(1),
  token: z.string().optional(),
  rootDir: z.string().optional(),
  notebookPath: z.string().min(1),
  kernelName: z.string().optional(),
  remote: remoteTargetSchema.optional(),
});

registerAppTool(
  server,
  "ft_jupyter_restart",
  {
    title: "Restart Jupyter Server kernel",
    description: "Restart the kernel attached to this notebook on the Jupyter Server.",
    inputSchema: jupyterRestartSchema,
    _meta: APP_ONLY_META,
  },
  async (args: z.infer<typeof jupyterRestartSchema>) => {
    try {
      const res = await restartOnJupyterServer(args);
      return appJsonResult(res);
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  }
);

const jupyterTunnelSchema = z.object({
  mode: z.enum(["local", "remote"]),
  server: z.object({
    url: z.string().min(1),
    token: z.string().default(""),
    port: z.number().int().min(0).max(65535).default(8888),
    rootDir: z.string().default(""),
  }),
  notebookPath: z.string().optional(),
  remote: remoteTargetSchema.optional(),
});

registerAppTool(
  server,
  "ft_jupyter_open_tunnel",
  {
    title: "Open SSH tunnel to JupyterLab",
    description: "Create a local SSH port-forward to a remote Jupyter Server and return the local URL.",
    inputSchema: jupyterTunnelSchema,
    _meta: APP_ONLY_META,
  },
  async (args: z.infer<typeof jupyterTunnelSchema>) => {
    try {
      const res = await openJupyterTunnel(args);
      return appJsonResult(res);
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  }
);

// --- Multi-Tab PTY Terminal Tools ---
const termCreateSchema = z.object({
  mode: z.enum(["local", "remote"]),
  cwd: z.string().default("~"),
  remote: remoteTargetSchema.optional(),
  cols: z.number().int().min(20).max(300).optional(),
  rows: z.number().int().min(4).max(120).optional(),
  initialCommand: z.string().optional(),
  titlePrefix: z.string().optional(),
});

registerAppTool(
  server,
  "ft_term_create",
  {
    title: "Create terminal session",
    description: "Spawn a new local or remote SSH PTY terminal at the specified directory.",
    inputSchema: termCreateSchema,
    _meta: APP_ONLY_META,
  },
  async (args: z.infer<typeof termCreateSchema>) => {
    try {
      const res = createTerminalSession(args);
      return appJsonResult(res);
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  }
);

const termWriteSchema = z.object({
  sessionId: z.string().min(1),
  data: z.string(),
});

registerAppTool(
  server,
  "ft_term_write",
  {
    title: "Write to terminal",
    description: "Send keystrokes or commands to a PTY terminal session.",
    inputSchema: termWriteSchema,
    _meta: APP_ONLY_META,
  },
  async ({ sessionId, data }: z.infer<typeof termWriteSchema>) => {
    try {
      return appJsonResult(writeTerminalSession(sessionId, data));
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  }
);

const termPollSchema = z.object({
  sessionId: z.string().min(1),
  cursor: z.number().int().min(0).default(0),
});

registerAppTool(
  server,
  "ft_term_poll",
  {
    title: "Poll terminal output",
    description: "Read incremental PTY terminal output since cursor.",
    inputSchema: termPollSchema,
    _meta: APP_ONLY_META,
  },
  async ({ sessionId, cursor }: z.infer<typeof termPollSchema>) => {
    return appJsonResult(pollTerminalSession(sessionId, cursor));
  }
);

const termResizeSchema = z.object({
  sessionId: z.string().min(1),
  cols: z.number().int().min(20).max(300),
  rows: z.number().int().min(4).max(120),
});

registerAppTool(
  server,
  "ft_term_resize",
  {
    title: "Resize terminal",
    description: "Update PTY window dimensions.",
    inputSchema: termResizeSchema,
    _meta: APP_ONLY_META,
  },
  async ({ sessionId, cols, rows }: z.infer<typeof termResizeSchema>) => {
    return appJsonResult(resizeTerminalSession(sessionId, cols, rows));
  }
);

const termCloseSchema = z.object({
  sessionId: z.string().min(1),
});

registerAppTool(
  server,
  "ft_term_close",
  {
    title: "Close terminal session",
    description: "Terminate a PTY terminal session.",
    inputSchema: termCloseSchema,
    _meta: APP_ONLY_META,
  },
  async ({ sessionId }: z.infer<typeof termCloseSchema>) => {
    return appJsonResult(closeTerminalSession(sessionId));
  }
);

// --- Native System Clipboard Image Copy (works even when sandboxed iframe blocks ClipboardItem) ---
const copyImageSchema = z.object({
  base64: z.string().min(1),
  mimeType: z.string().default("image/png"),
});

registerAppTool(
  server,
  "ft_copy_image",
  {
    title: "Copy image to system clipboard",
    description: "Copy a base64 PNG/JPEG image from Notebook output or image preview onto the OS clipboard.",
    inputSchema: copyImageSchema,
    _meta: APP_ONLY_META,
  },
  async ({ base64, mimeType }: z.infer<typeof copyImageSchema>) => {
    const cleanB64 = base64.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
    const rawBuf = Buffer.from(cleanB64, "base64");
    const isJpeg = mimeType.toLowerCase().includes("jpeg") || mimeType.toLowerCase().includes("jpg");
    const tmpIn = path.join(os.tmpdir(), `agy-ft-clip-${process.pid}-${Date.now()}.${isJpeg ? "jpg" : "png"}`);
    const tmpPng = path.join(os.tmpdir(), `agy-ft-clip-${process.pid}-${Date.now()}.png`);

    try {
      await fs.writeFile(tmpIn, rawBuf);
      let pngPath = tmpIn;
      if (process.platform === "darwin") {
        if (isJpeg) {
          await new Promise<void>((resolve, reject) => {
            execFile("sips", ["-s", "format", "png", tmpIn, "--out", tmpPng], { timeout: 8000 }, (err) =>
              err ? reject(err) : resolve()
            );
          });
          pngPath = tmpPng;
        }
        const escaped = pngPath.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        await new Promise<void>((resolve, reject) => {
          execFile(
            "osascript",
            ["-e", `set the clipboard to (read (POSIX file "${escaped}") as «class PNGf»)`],
            { timeout: 8000 },
            (err, _out, stderr) => {
              if (err) reject(new Error((stderr || err.message || "osascript clipboard error").trim()));
              else resolve();
            }
          );
        });
        return appJsonResult({ ok: true });
      }
      throw new Error("Native image clipboard helper is currently implemented for macOS.");
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    } finally {
      await fs.unlink(tmpIn).catch(() => {});
      if (tmpPng !== tmpIn) await fs.unlink(tmpPng).catch(() => {});
    }
  }
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("[file-tree] fatal error:", err);
  process.exit(1);
});
