import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import {
  escapeHtml,
  highlightCodeBlock,
  highlightCodeLine,
  renderAnsiSafe,
  renderMarkdownSafe,
  sanitizeRichHtml,
} from "./highlight.js";
import { mountPdfViewer, type PdfRenderHandle } from "./pdf-viewer.js";
import { TerminalDrawerManager } from "./terminal-manager.js";
import { LANG_OPTIONS, t as i18nT, type I18nKey } from "./i18n.js";
import type {
  AgentChatBlock,
  AgentHistoryDetail,
  AgentHistorySummary,
  AgentPreference,
  AgentTurnPollResult,
  AppInitPayload,
  Bookmark,
  CodingAgentInfo,
  DockPosition,
  FileInfoResult,
  FilePreviewResult,
  HostProjectConfig,
  JupyterDiscoverResult,
  JupyterKernelSpec,
  JupyterServerInfo,
  ListDirResult,
  NotebookOutput,
  NotebookRunResult,
  PersistedState,
  ProjectCandidate,
  PythonEnvInfo,
  QuickRoot,
  RemoteProfile,
  RemoteTarget,
  SavedWorkbenchTab,
  SearchTreeResult,
  SourceMode,
  StagedUploadResult,
  StatFilesResult,
  TermDockPosition,
  TreeEntry,
  UiLang,
  UpdateApplyResult,
  UpdateCheckResult,
  WorkspaceSnapshot,
} from "./types.js";

interface NbCell {
  cell_type: "code" | "markdown" | "raw";
  source: string;
  execution_count?: number | null;
  outputs?: NotebookOutput[];
  metadata?: Record<string, unknown>;
  id?: string;
}

interface NbDocument {
  cells: NbCell[];
  metadata: Record<string, unknown>;
  nbformat: number;
  nbformat_minor: number;
}

interface StandaloneConfig {
  token: string;
  wsKey?: string;
  windowId?: string;
  theme?: "dark" | "light";
  blank?: boolean;
}

const STANDALONE_CFG: StandaloneConfig | null =
  (window as unknown as { __FT_STANDALONE__?: StandaloneConfig }).__FT_STANDALONE__ || null;
const IS_STANDALONE = Boolean(STANDALONE_CFG);

const app = new App({ name: "File Tree", version: "1.0.0" }, {});

// --- State ---
let initialized = false;
let canAttachContext = false;
let canOpenLinks = false;
let isDarkTheme = true;

let mode: SourceMode = "local";
let rootPath = "";
let parentPath: string | null = null;
let totalRootCount = 0;
let rootTruncated = false;

let persisted: PersistedState = {
  lastMode: "local",
  lastLocalPath: "",
  showHidden: false,
  bookmarks: [],
  remoteProfiles: [],
  recentLocalPaths: [],
  hostProjects: {},
  pythonByHost: {},
  agentPrefs: {},
  workspaceSnapshots: {},
  lang: "zh",
};
let uiLang: UiLang = "zh";
function tr(key: I18nKey, vars?: Record<string, string>): string {
  return i18nT(uiLang, key, vars);
}
let sshConfigHosts: RemoteProfile[] = [];
let quickRoots: QuickRoot[] = [];

// Explicit SSH lifecycle
let selectedProfileId = "";
let activeRemote: RemoteTarget | null = null;
let remoteConnected = false;
let remoteConnecting = false;
let remoteDisconnecting = false;
let remoteSystemInfo: string | null = null;

// Tree column popovers (zero height when closed!)
let activeTreePopover: "none" | "projects" | "bookmarks" | "ssh-form" = "none";
let treeCollapsed = false;

let projectsLoading = false;
let discoveredProjects: ProjectCandidate[] = [];
let discoveredForKey = "";

// Detected Claude Code & Codex CLI / extensions
let detectedAgents: CodingAgentInfo[] = [];
let detectedAgentsKey = "";

// Non-Terminal Claude Code & Codex Chat GUI State
interface AgentAttachment {
  id: string;
  kind: "file" | "upload" | "lines";
  path: string;
  name: string;
  mimeType?: string;
  isImage?: boolean;
  size?: number;
  previewDataUrl?: string;
  startLine?: number;
  endLine?: number;
  cellIndex?: number;
  language?: string;
  snippet?: string;
}

interface CodeLineSelection {
  path: string;
  name: string;
  language?: string;
  startLine: number;
  endLine: number;
  cellIndex?: number;
  snippet: string;
}

interface AgentChatMessage {
  role: "user" | "assistant";
  text?: string;
  attachments?: AgentAttachment[];
  blocks?: AgentChatBlock[];
  status?: "running" | "done" | "error" | "stopped";
  model?: string;
  costUsd?: number;
  durationMs?: number;
  error?: string;
}

interface AgentChatSession {
  sessionId?: string;
  title?: string;
  model?: string;
  selectedModel: string;
  customModel: string;
  selectedEffort: string;
  permissionMode: string;
  messages: AgentChatMessage[];
  draft: string;
  attachments: AgentAttachment[];
  activeRunId: string | null;
}

interface AgentHistoryUiState {
  open: boolean;
  loading: boolean;
  loadingSessionId: string | null;
  error: string | null;
  scope: "all" | "cwd";
  query: string;
  hostKey: string;
  sessions: AgentHistorySummary[];
}

const agentHistory: Record<"claude" | "codex", AgentHistoryUiState> = {
  claude: {
    open: false,
    loading: false,
    loadingSessionId: null,
    error: null,
    scope: "all",
    query: "",
    hostKey: "",
    sessions: [],
  },
  codex: {
    open: false,
    loading: false,
    loadingSessionId: null,
    error: null,
    scope: "all",
    query: "",
    hostKey: "",
    sessions: [],
  },
};

const agentSessions: Record<"claude" | "codex", AgentChatSession> = {
  claude: {
    selectedModel: "",
    customModel: "",
    selectedEffort: "",
    permissionMode: "acceptEdits",
    messages: [],
    draft: "",
    attachments: [],
    activeRunId: null,
  },
  codex: {
    selectedModel: "",
    customModel: "",
    selectedEffort: "",
    permissionMode: "workspace-write",
    messages: [],
    draft: "",
    attachments: [],
    activeRunId: null,
  },
};

let agentAttachMenuFor: "claude" | "codex" | null = null;
let agentSlashMenuFor: "claude" | "codex" | null = null;
let agentModelPickerFor: "claude" | "codex" | null = null;
let agentModelFilter = "";
let agentUploadingFor: "claude" | "codex" | null = null;
let pendingUploadTargetAgent: "claude" | "codex" = "claude";
let activeCodeSelection: CodeLineSelection | null = null;
let lineSelectAnchor: { path: string; line: number } | null = null;
let draggingLineSelectPath: string | null = null;
let customModelSaveTimer: number | null = null;

interface WorkbenchTab {
  id: string;
  kind: "file" | "agent";
  groupIdx: 0 | 1;
  title: string;
  path?: string;
  agentId?: "claude" | "codex";
  fileData?: FilePreviewResult;
  fileError?: string;
  fileLoading?: boolean;
  nbDoc?: NbDocument;
  nbDirty?: boolean;
  lastNotifiedMtimeMs?: number;
}

interface ContextMenuState {
  x: number;
  y: number;
  path: string;
  name: string;
  isDir: boolean;
  tabId?: string;
}

interface FileInfoModalState {
  loading: boolean;
  path: string;
  name: string;
  info?: FileInfoResult;
  error?: string;
}

interface RenameModalState {
  path: string;
  oldName: string;
  isDir: boolean;
  submitting: boolean;
  error?: string;
}

interface DockPadState {
  kind: "preview" | "term";
  x: number;
  y: number;
}

type ArchiveFormat = "zip" | "tar.gz" | "tar.bz2" | "tar.xz" | "tar" | "7z" | "gz";

interface ArchiveModalState {
  kind: "compress" | "extract";
  sourcePath: string;
  sourceName: string;
  isDir: boolean;
  parentDir: string;
  format: ArchiveFormat;
  outputName: string;
  outputDir: string;
  destDir: string;
  submitting: boolean;
  error?: string;
}

let ctxMenuState: ContextMenuState | null = null;
let fileInfoModalState: FileInfoModalState | null = null;
let renameModalState: RenameModalState | null = null;
let archiveModalState: ArchiveModalState | null = null;
let dockPadState: DockPadState | null = null;
let lastScrolledPrimaryTabId: string | null = null;
let lastScrolledSecondaryTabId: string | null = null;
let availableUpdate: UpdateCheckResult | null = null;
let updateModalOpen = false;
let updateChecking = false;
let updateApplying = false;
let updateApplyResult: UpdateApplyResult | null = null;
let updateAutoCheckScheduled = false;
let fileWatchTimer: number | null = null;
let fileWatchInFlight = false;
let lastRenderedPdfPath = "";
let pendingPdfScrollRestore: { slot: "primary" | "secondary"; path: string; scrollTop: number } | null = null;
const pdfAutoRetryCount = new Map<string, number>();
const dirMtimeMap = new Map<string, number>();

let openTabs: WorkbenchTab[] = [];
let primaryTabId: string | null = null;
let secondaryTabId: string | null = null;
let focusedSlot: "primary" | "secondary" = "primary";
let wbSplitPct = 50;
let activeChatAgentId: "claude" | "codex" = "claude";
let agentPollTimer: number | null = null;
let draggingWbTabId: string | null = null;

interface FileTreeInstanceState {
  id: string;
  mode: SourceMode;
  rootPath: string;
  parentPath: string | null;
  totalRootCount: number;
  rootTruncated: boolean;
  selectedProfileId: string;
  activeRemote: RemoteTarget | null;
  remoteConnected: boolean;
  remoteSystemInfo: string | null;
  expandedDirs: string[];
  childrenEntries: Array<[string, TreeEntry[]]>;
  selectedPath: string | null;
  openTabs: WorkbenchTab[];
  primaryTabId: string | null;
  secondaryTabId: string | null;
  focusedSlot: "primary" | "secondary";
  wbSplitPct: number;
  treeCollapsed: boolean;
  previewOpen: boolean;
  claudeSession: AgentChatSession;
  codexSession: AgentChatSession;
}

interface DetachedPlaceholder {
  windowId: string;
  wsKey: string;
  label: string;
  mode: SourceMode;
  rootPath: string;
  remote?: RemoteTarget;
}

let ftInstances: FileTreeInstanceState[] = [];
let activeInstanceId = "ft-1";
let ftInstanceCounter = 1;
let snapshotSaveTimer: number | null = null;
let restoringSnapshot = false;
let detachedState: DetachedPlaceholder | null = null;
let remoteStandaloneWindows: Array<{ windowId: string; wsKey: string; label: string }> = [];
let dockBackPollTimer: number | null = null;
let standaloneHeartbeatTimer: number | null = null;
let standaloneDockingBack = false;

function createEmptyAgentSession(aid: "claude" | "codex"): AgentChatSession {
  return {
    selectedModel: "",
    customModel: "",
    selectedEffort: "",
    permissionMode: aid === "claude" ? "acceptEdits" : "workspace-write",
    messages: [],
    draft: "",
    attachments: [],
    activeRunId: null,
  };
}

function getTab(id: string | null): WorkbenchTab | undefined {
  return id ? openTabs.find((t) => t.id === id) : undefined;
}

function getGroupTabs(g: 0 | 1): WorkbenchTab[] {
  return openTabs.filter((t) => t.groupIdx === g);
}

function hasRightGroup(): boolean {
  return openTabs.some((t) => t.groupIdx === 1);
}

function activeGroupIdx(): 0 | 1 {
  return focusedSlot === "secondary" && hasRightGroup() ? 1 : 0;
}

function normalizeWorkbenchGroups(): void {
  let g0 = getGroupTabs(0);
  let g1 = getGroupTabs(1);

  if (g0.length === 0 && g1.length > 0) {
    for (const t of g1) t.groupIdx = 0;
    primaryTabId = secondaryTabId && g1.some((t) => t.id === secondaryTabId) ? secondaryTabId : g1[0].id;
    secondaryTabId = null;
    focusedSlot = "primary";
    g0 = g1;
    g1 = [];
  }

  if (g0.length > 0) {
    if (!primaryTabId || !g0.some((t) => t.id === primaryTabId)) {
      primaryTabId = g0[0].id;
    }
  } else {
    primaryTabId = null;
  }

  if (g1.length > 0) {
    if (!secondaryTabId || !g1.some((t) => t.id === secondaryTabId)) {
      secondaryTabId = g1[0].id;
    }
  } else {
    secondaryTabId = null;
    focusedSlot = "primary";
  }

  previewOpen = openTabs.length > 0;
}

function getActiveFileTab(): WorkbenchTab | undefined {
  const focused = getTab(focusedSlot === "secondary" ? secondaryTabId : primaryTabId);
  if (focused?.kind === "file") return focused;
  const pri = getTab(primaryTabId);
  if (pri?.kind === "file") return pri;
  const sec = getTab(secondaryTabId);
  if (sec?.kind === "file") return sec;
  return openTabs.find((t) => t.kind === "file");
}

function syncLegacyFileAliases(): void {
  const ft = getActiveFileTab();
  previewData = ft?.fileData ?? null;
  previewError = ft?.fileError ?? null;
  previewLoading = Boolean(ft?.fileLoading);
  nbDoc = ft?.nbDoc ?? null;
  nbDirty = Boolean(ft?.nbDirty);
}

// Tree state
const childrenMap = new Map<string, TreeEntry[]>();
const expandedSet = new Set<string>();
const loadingSet = new Set<string>();
const dirErrorMap = new Map<string, string>();

let rootLoading = false;
let bannerError: string | null = null;
let bannerInfo: string | null = null;

// Preview state
let selectedPath: string | null = null;
let previewOpen = false;
let previewLoading = false;
let previewError: string | null = null;
let previewData: FilePreviewResult | null = null;
let mdRenderMode = true;
let pdfHandle: PdfRenderHandle | null = null;
let pdfScale = 1.1;

// Notebook runner state
let nbDoc: NbDocument | null = null;
let activeNbCellIdx = 0;
let nbKernelPopoverOpen = false;
let nbDirty = false;
interface NbCellTiming {
  startedAtMs: number;
  finishedAtMs?: number;
  durationMs?: number;
  hasError?: boolean;
}

let nbSaving = false;
let nbBatchRunning = false;
const nbRunningCells = new Set<number>();
const nbCellTimings = new Map<number, NbCellTiming>();
let nbLiveTimer: number | null = null;
const nbEditingMdCells = new Set<number>();
const nbImageZoomPct = new Map<string, number>();
const nbImageBaseW = new Map<string, number>();
let imgLightboxState: {
  imgKey: string;
  base64: string;
  mimeType: string;
  zoomPct: number;
  baseW: number;
} | null = null;
const nbImageStore = new Map<string, { base64: string; mimeType: string }>();
let pythonEnvs: PythonEnvInfo[] = [];
let pythonEnvsKey = "";
let selectedPythonPath = "python3";

// Server Jupyter state
let nbEngine: "python" | "jupyter" = "python";
let jupyterDiscovering = false;
let jupyterServers: JupyterServerInfo[] = [];
let jupyterKernelspecs: JupyterKernelSpec[] = [];
let jupyterKey = "";
let selectedJupyterUrl = "";
let manualJupyterUrl = "";
let manualJupyterToken = "";
let selectedKernelName = "python3";
let openingTunnel = false;

// Layout dock positions & sizes
let previewDock: DockPosition = window.innerWidth >= 620 ? "right" : "bottom";
let previewSizePct = 58;
let termDock: TermDockPosition = "bottom";
let termDrawerOpen = false;
let termDrawerSizePx = 210;

// Filter / search
let filterText = "";
let searching = false;
let searchResult: SearchTreeResult | null = null;

// New SSH form
let sshFormTesting = false;
let sshTestStatus: { ok: boolean; msg: string } | null = null;
let sshDraft = {
  label: "",
  host: "",
  user: "",
  port: "",
  identityFile: "",
  defaultPath: "~",
};

let toastTimer: number | null = null;
let toastMessage = "";

// --- Helpers ---
function currentHostKey(): string {
  if (mode === "remote" && activeRemote?.host) return `ssh:${activeRemote.host}`;
  return "local";
}

function getHostProjectConfig(key = currentHostKey()): HostProjectConfig {
  return persisted.hostProjects[key] || { pinned: [] };
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function toFileUri(absPath: string): string {
  const normalized = absPath.replace(/\\/g, "/");
  const encoded = normalized
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  return `file://${encoded.startsWith("/") ? encoded : "/" + encoded}`;
}

function allRemoteProfiles(): RemoteProfile[] {
  const seen = new Set<string>();
  const list: RemoteProfile[] = [];
  for (const p of persisted.remoteProfiles) {
    if (!seen.has(p.id)) {
      seen.add(p.id);
      list.push(p);
    }
  }
  for (const p of sshConfigHosts) {
    if (!seen.has(p.id)) {
      seen.add(p.id);
      list.push(p);
    }
  }
  return list;
}

function getSelectedProfile(): RemoteProfile | undefined {
  return allRemoteProfiles().find((p) => p.id === selectedProfileId);
}

function targetFromProfile(p: RemoteProfile): RemoteTarget {
  return {
    host: p.host,
    user: p.user,
    port: p.port,
    identityFile: p.identityFile,
  };
}

function getMergedPythonEnvs(): PythonEnvInfo[] {
  const seen = new Set<string>();
  const out: PythonEnvInfo[] = [];
  // Include discovered Jupyter kernelspec python binaries first (e.g. conda/venv kernels)
  for (const ks of jupyterKernelspecs) {
    if (ks.executable && ks.language.toLowerCase() === "python" && !seen.has(ks.executable)) {
      seen.add(ks.executable);
      out.push({ label: `kernel: ${ks.displayName}`, path: ks.executable });
    }
  }
  for (const env of pythonEnvs) {
    if (!seen.has(env.path)) {
      seen.add(env.path);
      out.push(env);
    }
  }
  return out;
}

function getKernelPillLabel(): string {
  if (nbEngine === "jupyter") {
    const srv = resolveSelectedJupyterServer();
    return srv
      ? `🪐 ${selectedKernelName} :${srv.port}`
      : `🪐 Jupyter (未连)`;
  }
  const merged = getMergedPythonEnvs();
  const match = merged.find((e) => e.path === selectedPythonPath);
  if (match) {
    return `⚡ ${match.label.replace(/^kernel:\s*|^conda:\s*/i, "")}`;
  }
  const base = selectedPythonPath.split("/").filter(Boolean).slice(-2).join("/");
  return `⚡ ${base || "python3"}`;
}

function showToast(msg: string): void {
  toastMessage = msg;
  const el = document.getElementById("ft-toast");
  if (el) {
    el.textContent = msg;
    el.classList.add("show");
  }
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    const t = document.getElementById("ft-toast");
    if (t) t.classList.remove("show");
  }, 2400);
}

async function copyText(text: string, label = "已复制"): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    showToast(label);
    return;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      showToast(label);
    } catch {
      showToast("当前视图无法访问剪贴板");
    } finally {
      document.body.removeChild(ta);
    }
  }
}

async function copyImageBase64(base64: string, mimeType = "image/png"): Promise<void> {
  const cleanB64 = base64.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
  // 1. Try browser ClipboardItem first (if allowed by iframe policy)
  try {
    if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      const bin = atob(cleanB64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: mimeType === "image/jpeg" ? "image/png" : mimeType });
      if (mimeType === "image/png") {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        showToast("图片已复制到剪贴板");
        return;
      }
    }
  } catch {
    // Sandboxed iframe blocked browser image clipboard -> fall through to native OS clipboard tool!
  }

  // 2. Fallback to native macOS system clipboard via MCP server tool (100% reliable in sandboxed iframe!)
  try {
    await callTool("ft_copy_image", { base64: cleanB64, mimeType });
    showToast("图片已复制到系统剪贴板 (⌘V 可直接粘贴)");
  } catch (err) {
    showToast(`复制图片失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

// --- Icons ---
const ICONS = {
  local: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.9l1.4 1.6h4.7A1.5 1.5 0 0 1 14 6.1v5.4A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5v-7z"/></svg>`,
  remote: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2.5" width="12" height="4.2" rx="1.2"/><rect x="2" y="9.3" width="12" height="4.2" rx="1.2"/><circle cx="4.5" cy="4.6" r=".6" fill="currentColor"/><circle cx="4.5" cy="11.4" r=".6" fill="currentColor"/></svg>`,
  terminal: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="1.8" y="2.5" width="12.4" height="11" rx="1.6"/><path d="M4.5 6.2L6.8 8.3 4.5 10.4M8.3 10.4h3.2"/></svg>`,
  project: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 5.5L8 2.5l5.5 3v5L8 13.5l-5.5-3v-5z"/><path d="M2.5 5.5L8 8.5l5.5-3M8 8.5v5"/></svg>`,
  sidebar: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2.5" width="12" height="11" rx="1.5"/><path d="M6 2.5v11"/></svg>`,
  refresh: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.3-3.6"/><path d="M13.5 2.5v2.7h-2.7"/></svg>`,
  eye: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 8s2.4-4 6.5-4 6.5 4 6.5 4-2.4 4-6.5 4-6.5-4-6.5-4z"/><circle cx="8" cy="8" r="1.8"/></svg>`,
  collapse: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10l4-3 4 3M4 6l4-3 4 3"/></svg>`,
  star: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.2l1.8 3.6 4 .6-2.9 2.8.7 4-3.6-1.9-3.6 1.9.7-4-2.9-2.8 4-.6L8 2.2z"/></svg>`,
  starFilled: `<svg viewBox="0 0 16 16" fill="currentColor"><path d="M8 2.2l1.8 3.6 4 .6-2.9 2.8.7 4-3.6-1.9-3.6 1.9.7-4-2.9-2.8 4-.6L8 2.2z"/></svg>`,
  up: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 12.5V3.5M4.5 7L8 3.5 11.5 7"/></svg>`,
  search: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L14 14"/></svg>`,
  chevron: `<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 2.5L8 6l-3.5 3.5"/></svg>`,
  openTab: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2.5h4v4M13.5 2.5L7.5 8.5M12.5 9.5v3a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1h3"/></svg>`,
  attach: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M13.2 7.4l-5.5 5.5a3.2 3.2 0 1 1-4.5-4.5l6.2-6.2a2.1 2.1 0 1 1 3 3l-6 6a1 1 0 1 1-1.4-1.4l5.3-5.3"/></svg>`,
  copy: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="5" width="8.5" height="8.5" rx="1.4"/><path d="M3 10.5V3.5A1.5 1.5 0 0 1 4.5 2h7"/></svg>`,
  enterDir: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8h10M9.5 4.5L13 8l-3.5 3.5"/></svg>`,
  close: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>`,
  trash: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/></svg>`,
  split: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2.5" width="12" height="11" rx="1.5"/><path d="M8 2.5v11"/></svg>`,
  claude: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"/></svg>`,
  claudeMascot: `<svg width="47" height="38" viewBox="0 0 47 38" fill="none"><path d="M5.08 10.08V0.94H42.58V10.08H5.08ZM0.93 19.08V9.94H9.37V19.08H0.93ZM9.23 19.08V14.51H13.53V19.08H9.23ZM13.38 19.08V9.94H34.28V19.08H13.38ZM34.14 19.08V14.51H38.43V19.08H34.14ZM38.29 19.08V9.94H46.73V19.08H38.29ZM5.08 28.08V18.94H42.58V28.08H5.08ZM5.08 37.08V27.94H9.37V37.08H5.08ZM13.38 37.08V27.94H17.68V37.08H13.38ZM29.99 37.08V27.94H34.28V37.08H29.99ZM38.29 37.08V27.94H42.58V37.08H38.29Z" fill="#D97757"/></svg>`,
  codex: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><path d="M8 1.8a3.2 3.2 0 0 1 3 2.1 3.2 3.2 0 0 1 2.8 4.4 3.2 3.2 0 0 1-1.6 4.4 3.2 3.2 0 0 1-4.2 1.5 3.2 3.2 0 0 1-4.2-1.5 3.2 3.2 0 0 1-1.6-4.4A3.2 3.2 0 0 1 5 3.9a3.2 3.2 0 0 1 3-2.1z"/><circle cx="8" cy="8" r="2.1"/></svg>`,
  codexMascot: `<svg viewBox="0 0 56 44" fill="none"><circle cx="28" cy="22" r="16" stroke="#10A37F" stroke-width="3.2"/><path d="M22 17l-5 5 5 5M34 17l5 5-5 5M30 14l-4 16" stroke="#10A37F" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  ccHistory: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="5.8"/><path d="M8 4.6V8l2.3 1.5"/></svg>`,
  ccNewChat: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 8a5.5 5.5 0 1 1 2.2 4.4L2.5 13.5l.7-2.4A5.4 5.4 0 0 1 2.5 8z"/><path d="M8 5.6v4.8M5.6 8h4.8"/></svg>`,
  ccSlash: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><rect x="2.2" y="2.2" width="11.6" height="11.6" rx="2.6"/><path d="M6.6 11L9.4 5"/></svg>`,
  ccBolt: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 1.8L3.8 8.8h4L7 14.2l5.2-7h-4L9 1.8z"/></svg>`,
  ccSend: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 12.6V3.4M4.2 7L8 3.2 11.8 7"/></svg>`,
  ccPlus: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M8 3.2v9.6M3.2 8h9.6"/></svg>`,
};

function getNodeIcon(entry: { name: string; isDir: boolean; type?: string }, expanded = false): string {
  if (entry.isDir) {
    const color = entry.type === "symlink" ? "#14b8a6" : "#eab308";
    if (expanded) {
      return `<svg viewBox="0 0 16 16" fill="${color}"><path d="M1.5 4A1.5 1.5 0 0 1 3 2.5h3.1l1.4 1.5H13A1.5 1.5 0 0 1 14.5 5.5v.8H3.4a1.2 1.2 0 0 0-1.15.86L1.5 9.8V4zm1.9 3.3h11.1c.48 0 .82.46.68.92l-1.2 4.1a1.4 1.4 0 0 1-1.34 1.01H2.4a.9.9 0 0 1-.86-1.16l1.18-4.14a1 1 0 0 1 .68-.73z"/></svg>`;
    }
    return `<svg viewBox="0 0 16 16" fill="${color}"><path d="M1.5 4A1.5 1.5 0 0 1 3 2.5h3.1l1.4 1.5H13A1.5 1.5 0 0 1 14.5 5.5v6.5A1.5 1.5 0 0 1 13 13.5H3A1.5 1.5 0 0 1 1.5 12V4z"/></svg>`;
  }

  const lower = entry.name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  const ext = dot > 0 ? lower.slice(dot) : "";
  let color = "#94a3b8";

  if (ext === ".ipynb") color = "#f97316";
  else if (ext === ".pdf") color = "#ef4444";
  else if ([".ts", ".tsx"].includes(ext)) color = "#3b82f6";
  else if ([".js", ".jsx", ".mjs", ".cjs"].includes(ext)) color = "#eab308";
  else if ([".py"].includes(ext)) color = "#22c55e";
  else if ([".go"].includes(ext)) color = "#06b6d4";
  else if ([".rs"].includes(ext)) color = "#f97316";
  else if ([".json", ".jsonc", ".yaml", ".yml", ".toml"].includes(ext)) color = "#a855f7";
  else if ([".md", ".mdx", ".txt"].includes(ext)) color = "#60a5fa";
  else if ([".html", ".htm", ".vue", ".svelte"].includes(ext)) color = "#ef4444";
  else if ([".css", ".scss", ".less"].includes(ext)) color = "#ec4899";
  else if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico"].includes(ext)) color = "#f43f5e";
  else if ([".sh", ".zsh", ".bash"].includes(ext)) color = "#10b981";
  else if (lower.startsWith(".env") || lower === "dockerfile" || lower === "makefile") color = "#14b8a6";

  return `<svg viewBox="0 0 16 16" fill="none" stroke="${color}" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><path d="M4 2h5.2L12.5 5.3V13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z"/><path d="M9 2v3.5h3.5"/></svg>`;
}

// --- Server RPC wrappers ---
async function callTool<T>(name: string, args: Record<string, unknown>): Promise<T> {
  let res: {
    isError?: boolean;
    structuredContent?: unknown;
    content?: Array<{ type: string; text?: string }>;
  };

  if (IS_STANDALONE && STANDALONE_CFG) {
    const httpResp = await fetch("/api/tool", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-ft-token": STANDALONE_CFG.token,
      },
      body: JSON.stringify({ name, args }),
    });
    res = (await httpResp.json()) as typeof res;
    if (!httpResp.ok && !res.isError) {
      throw new Error(`本地桥接请求失败 (${httpResp.status})`);
    }
  } else {
    res = (await app.callServerTool({ name, arguments: args })) as typeof res;
  }

  const firstTextBlock = res.content?.find((c) => c.type === "text");
  const firstText =
    firstTextBlock && "text" in firstTextBlock ? String(firstTextBlock.text) : "";

  if (res.isError) {
    throw new Error(firstText || `工具 ${name} 调用失败`);
  }

  if (res.structuredContent !== undefined && res.structuredContent !== null) {
    return res.structuredContent as T;
  }

  if (firstText) {
    try {
      return JSON.parse(firstText) as T;
    } catch {
      // fall through
    }
  }
  throw new Error(`工具 ${name} 未返回有效数据`);
}

async function persistPatch(patch: Partial<PersistedState>): Promise<void> {
  const mergedAgentPrefs: Record<string, AgentPreference> = {
    ...(persisted.agentPrefs || {}),
  };
  if (patch.agentPrefs) {
    for (const [k, v] of Object.entries(patch.agentPrefs)) {
      mergedAgentPrefs[k] = { ...(mergedAgentPrefs[k] || {}), ...v };
    }
  }
  const mergedSnapshots: Record<string, WorkspaceSnapshot> = {
    ...(persisted.workspaceSnapshots || {}),
    ...(patch.workspaceSnapshots || {}),
  };
  persisted = {
    ...persisted,
    ...patch,
    hostProjects: patch.hostProjects
      ? { ...persisted.hostProjects, ...patch.hostProjects }
      : persisted.hostProjects,
    pythonByHost: patch.pythonByHost
      ? { ...persisted.pythonByHost, ...patch.pythonByHost }
      : persisted.pythonByHost,
    agentPrefs: mergedAgentPrefs,
    workspaceSnapshots: mergedSnapshots,
  };
  try {
    const res = await callTool<{ state: PersistedState }>(
      "ft_save_state",
      patch as Record<string, unknown>
    );
    if (res?.state) persisted = res.state;
  } catch {
    // non-fatal
  }
}

function makeWorkspaceKey(m: SourceMode, rPath: string, rem?: RemoteTarget | null): string {
  const clean = (rPath || "").replace(/\/+$/, "") || "/";
  return m === "remote" && rem?.host ? `ssh:${rem.host}:${clean}` : `local:${clean}`;
}

function currentWorkspaceKey(): string {
  if (!rootPath) return "";
  if (mode === "remote" && (!remoteConnected || !activeRemote)) return "";
  return makeWorkspaceKey(mode, rootPath, activeRemote);
}

function captureWorkspaceSnapshot(): WorkspaceSnapshot | null {
  const key = currentWorkspaceKey();
  if (!key || !rootPath) return null;
  const savedTabs: SavedWorkbenchTab[] = openTabs.map((t) => {
    if (t.kind === "agent" && t.agentId) {
      const s = agentSessions[t.agentId];
      return {
        kind: "agent",
        title: t.title,
        agentId: t.agentId,
        groupIdx: t.groupIdx,
        ...(s.sessionId ? { sessionId: s.sessionId } : {}),
        ...(s.title ? { sessionTitle: s.title } : {}),
      };
    }
    return {
      kind: "file",
      title: t.title,
      path: t.path,
      groupIdx: t.groupIdx,
    };
  });
  return {
    key,
    mode,
    rootPath,
    ...(mode === "remote" && activeRemote ? { remote: { ...activeRemote } } : {}),
    expandedDirs: Array.from(expandedSet).slice(0, 80),
    ...(selectedPath ? { selectedPath } : {}),
    openTabs: savedTabs.slice(0, 20),
    ...(primaryTabId ? { primaryTabId } : {}),
    ...(secondaryTabId ? { secondaryTabId } : {}),
    wbSplitPct,
    treeCollapsed,
    updatedAtMs: Date.now(),
  };
}

async function saveWorkspaceSnapshotNow(): Promise<WorkspaceSnapshot | null> {
  if (restoringSnapshot) return null;
  const snap = captureWorkspaceSnapshot();
  if (!snap) return null;
  await persistPatch({ workspaceSnapshots: { [snap.key]: snap } });
  return snap;
}

function scheduleSaveWorkspaceSnapshot(): void {
  if (restoringSnapshot) return;
  if (snapshotSaveTimer !== null) window.clearTimeout(snapshotSaveTimer);
  snapshotSaveTimer = window.setTimeout(() => {
    snapshotSaveTimer = null;
    void saveWorkspaceSnapshotNow();
  }, 450);
}

async function restoreWorkspaceSnapshot(targetKey?: string): Promise<boolean> {
  const key = targetKey || currentWorkspaceKey();
  if (!key) return false;
  const snap = persisted.workspaceSnapshots?.[key];
  if (!snap) return false;
  if (snap.mode !== mode) return false;
  if (mode === "remote" && (!remoteConnected || !activeRemote)) return false;

  restoringSnapshot = true;
  try {
    // 1. Restore expanded folders in parent-before-child order
    const dirs = [...(snap.expandedDirs || [])].sort((a, b) => a.length - b.length);
    let restoredDirs = 0;
    for (let i = 0; i < dirs.length; i += 4) {
      const batch = dirs.slice(i, i + 4);
      await Promise.all(
        batch.map(async (dirPath) => {
          try {
            const res = await callTool<ListDirResult>("ft_list_dir", {
              mode,
              path: dirPath,
              showHidden: persisted.showHidden,
              ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
            });
            expandedSet.add(dirPath);
            childrenMap.set(dirPath, Array.isArray(res.entries) ? res.entries : []);
            restoredDirs++;
          } catch {
            // Skip folders that no longer exist
          }
        })
      );
    }

    selectedPath = snap.selectedPath || null;
    if (typeof snap.wbSplitPct === "number") {
      wbSplitPct = Math.max(22, Math.min(78, snap.wbSplitPct));
    }
    treeCollapsed = Boolean(snap.treeCollapsed);

    // 2. Restore open file & Claude/Codex tabs
    clearPreviewState();
    const savedTabs = snap.openTabs || [];
    const hasAgentTabs = savedTabs.some((t) => t.kind === "agent");
    if (hasAgentTabs) {
      await refreshDiscoveredAgents(false);
    }

    const fileFetches: Array<Promise<void>> = [];
    const historyLoads: Array<Promise<void>> = [];

    for (const st of savedTabs) {
      const gIdx: 0 | 1 =
        st.groupIdx === 1 ||
        (st.groupIdx === undefined &&
          snap.secondaryTabId &&
          ((st.kind === "file" && `file:${st.path}` === snap.secondaryTabId) ||
            (st.kind === "agent" && `agent:${st.agentId}` === snap.secondaryTabId)))
          ? 1
          : 0;
      if (st.kind === "file" && st.path) {
        const fp = st.path;
        const tabId = gIdx === 1 && openTabs.some((x) => x.id === `file:${fp}`) ? `file:${fp}#g1` : `file:${fp}`;
        const tab: WorkbenchTab = {
          id: tabId,
          kind: "file",
          groupIdx: gIdx,
          title: st.title || fp.split("/").filter(Boolean).pop() || fp,
          path: fp,
          fileLoading: true,
        };
        openTabs.push(tab);
        fileFetches.push(
          callTool<FilePreviewResult>("ft_read_file", {
            mode,
            path: fp,
            ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
          })
            .then((res) => {
              tab.fileData = res;
              tab.title = res.name;
              tab.fileLoading = false;
              if (res.isNotebook && res.content) {
                try {
                  tab.nbDoc = parseNotebookContent(res.content);
                  tab.nbDirty = false;
                } catch {
                  // ignore malformed nb
                }
              }
            })
            .catch((err) => {
              tab.fileLoading = false;
              tab.fileError = err instanceof Error ? err.message : String(err);
            })
        );
      } else if (st.kind === "agent" && (st.agentId === "claude" || st.agentId === "codex")) {
        const aid = st.agentId;
        const tabId = `agent:${aid}`;
        if (!openTabs.some((x) => x.id === tabId)) {
          openTabs.push({
            id: tabId,
            kind: "agent",
            groupIdx: gIdx,
            agentId: aid,
            title: aid === "claude" ? "Claude Code" : "Codex",
          });
        }
        const sess = agentSessions[aid];
        sess.messages = [];
        sess.sessionId = st.sessionId;
        sess.title = st.sessionTitle;
        if (st.sessionId) {
          historyLoads.push(
            callTool<AgentHistoryDetail>("ft_agent_history_load", {
              agentId: aid,
              mode,
              sessionId: st.sessionId,
              ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
            })
              .then((detail) => {
                sess.sessionId = detail.sessionId || st.sessionId;
                sess.title = detail.title || st.sessionTitle;
                if (detail.model) sess.model = detail.model;
                sess.messages = (detail.messages || []).map((m) => ({
                  role: m.role,
                  text: m.text,
                  blocks: m.blocks,
                  model: m.model,
                  status: "done",
                }));
              })
              .catch(() => {
                // Keep empty session ready for new prompt
              })
          );
        }
        void refreshAgentHistory(aid, false);
      }
    }

    if (openTabs.length > 0) {
      primaryTabId = snap.primaryTabId || null;
      secondaryTabId = snap.secondaryTabId || null;
      normalizeWorkbenchGroups();
      focusedSlot = "primary";
    } else {
      previewOpen = false;
      treeCollapsed = false;
    }

    syncLegacyFileAliases();
    renderAll(true);

    if (fileFetches.length > 0 || historyLoads.length > 0) {
      await Promise.all([...fileFetches, ...historyLoads]);
      syncLegacyFileAliases();
      renderAll(true);
    }

    if (restoredDirs > 0 || openTabs.length > 0) {
      const parts: string[] = [];
      if (restoredDirs > 0) parts.push(`${restoredDirs} 个展开目录`);
      if (openTabs.length > 0) parts.push(`${openTabs.length} 个标签页`);
      showToast(`已恢复上次离开状态（${parts.join(" · ")}）`);
    }
    return true;
  } finally {
    restoringSnapshot = false;
    updateWindowTitle();
    renderInstanceBar();
  }
}

function updateWindowTitle(): void {
  if (!IS_STANDALONE) return;
  const base = rootPath ? rootPath.split("/").filter(Boolean).pop() || rootPath : "File Tree";
  document.title =
    mode === "remote" && remoteConnected && activeRemote
      ? `File Tree — ${base} (${activeRemote.host})`
      : `File Tree — ${base}`;
}

function makeInstanceLabel(inst: {
  mode: SourceMode;
  rootPath: string;
  remoteConnected: boolean;
  activeRemote: RemoteTarget | null;
}): string {
  if (inst.mode === "remote") {
    if (inst.remoteConnected && inst.activeRemote) {
      const dir = inst.rootPath.split("/").filter(Boolean).pop() || "~";
      return `${inst.activeRemote.host}:${dir}`;
    }
    return tr("homeFavLabel");
  }
  const dir = inst.rootPath ? inst.rootPath.split("/").filter(Boolean).pop() || inst.rootPath : tr("local");
  return `${tr("local")}:${dir}`;
}

function snapshotLiveGlobalsToInstance(id: string): FileTreeInstanceState {
  return {
    id,
    mode,
    rootPath,
    parentPath,
    totalRootCount,
    rootTruncated,
    selectedProfileId,
    activeRemote: activeRemote ? { ...activeRemote } : null,
    remoteConnected,
    remoteSystemInfo,
    expandedDirs: Array.from(expandedSet),
    childrenEntries: Array.from(childrenMap.entries()),
    selectedPath,
    openTabs: [...openTabs],
    primaryTabId,
    secondaryTabId,
    focusedSlot,
    wbSplitPct,
    treeCollapsed,
    previewOpen,
    claudeSession: {
      ...agentSessions.claude,
      messages: [...agentSessions.claude.messages],
      attachments: [...agentSessions.claude.attachments],
    },
    codexSession: {
      ...agentSessions.codex,
      messages: [...agentSessions.codex.messages],
      attachments: [...agentSessions.codex.attachments],
    },
  };
}

function ensureActiveInstanceTracked(): void {
  const idx = ftInstances.findIndex((x) => x.id === activeInstanceId);
  const live = snapshotLiveGlobalsToInstance(activeInstanceId);
  if (idx >= 0) ftInstances[idx] = live;
  else ftInstances.push(live);
}

function applyInstanceToLiveGlobals(inst: FileTreeInstanceState): void {
  if (pdfHandle) {
    pdfHandle.destroy();
    pdfHandle = null;
  }
  activeInstanceId = inst.id;
  mode = inst.mode;
  rootPath = inst.rootPath;
  parentPath = inst.parentPath;
  totalRootCount = inst.totalRootCount;
  rootTruncated = inst.rootTruncated;
  selectedProfileId = inst.selectedProfileId;
  activeRemote = inst.activeRemote ? { ...inst.activeRemote } : null;
  remoteConnected = inst.remoteConnected;
  remoteSystemInfo = inst.remoteSystemInfo;

  expandedSet.clear();
  for (const d of inst.expandedDirs) expandedSet.add(d);
  childrenMap.clear();
  for (const [k, v] of inst.childrenEntries) childrenMap.set(k, v);
  loadingSet.clear();
  dirErrorMap.clear();
  selectedPath = inst.selectedPath;

  openTabs = [...inst.openTabs];
  primaryTabId = inst.primaryTabId;
  secondaryTabId = inst.secondaryTabId;
  focusedSlot = inst.focusedSlot;
  wbSplitPct = inst.wbSplitPct;
  treeCollapsed = inst.treeCollapsed;
  previewOpen = inst.previewOpen && openTabs.length > 0;

  Object.assign(agentSessions.claude, inst.claudeSession);
  Object.assign(agentSessions.codex, inst.codexSession);
  activeTreePopover = "none";
  searchResult = null;
  filterText = "";
  bannerError = null;
  bannerInfo = null;

  hydrateAgentPrefs();
  syncLegacyFileAliases();
  updateWindowTitle();
  renderAll(true);
  void refreshDiscoveredAgents(false);
}

function switchFileTreeInstance(id: string): void {
  if (id === activeInstanceId) return;
  ensureActiveInstanceTracked();
  void saveWorkspaceSnapshotNow();
  const target = ftInstances.find((x) => x.id === id);
  if (!target) return;
  applyInstanceToLiveGlobals(target);
}

function createNewFileTreeInstance(insertAtIndex?: number): void {
  ensureActiveInstanceTracked();
  void saveWorkspaceSnapshotNow();
  ftInstanceCounter++;
  const newId = `ft-${ftInstanceCounter}`;
  const fresh: FileTreeInstanceState = {
    id: newId,
    mode: "remote",
    rootPath: "",
    parentPath: null,
    totalRootCount: 0,
    rootTruncated: false,
    selectedProfileId: selectedProfileId || allRemoteProfiles()[0]?.id || "",
    activeRemote: null,
    remoteConnected: false,
    remoteSystemInfo: null,
    expandedDirs: [],
    childrenEntries: [],
    selectedPath: null,
    openTabs: [],
    primaryTabId: null,
    secondaryTabId: null,
    focusedSlot: "primary",
    wbSplitPct: 52,
    treeCollapsed: false,
    previewOpen: false,
    claudeSession: createEmptyAgentSession("claude"),
    codexSession: createEmptyAgentSession("codex"),
  };
  if (typeof insertAtIndex === "number" && insertAtIndex >= 0 && insertAtIndex <= ftInstances.length) {
    ftInstances.splice(insertAtIndex, 0, fresh);
  } else {
    ftInstances.push(fresh);
  }
  applyInstanceToLiveGlobals(fresh);
}

function closeFileTreeInstance(id: string): void {
  if (ftInstances.length <= 1) return;
  ensureActiveInstanceTracked();
  if (id === activeInstanceId) void saveWorkspaceSnapshotNow();
  const idx = ftInstances.findIndex((x) => x.id === id);
  if (idx === -1) return;
  ftInstances.splice(idx, 1);
  if (activeInstanceId === id) {
    const next = ftInstances[Math.max(0, idx - 1)] || ftInstances[0];
    applyInstanceToLiveGlobals(next);
  } else {
    renderInstanceBar();
  }
}

async function openWorkspaceByKey(wsKey: string): Promise<void> {
  if (!wsKey) return;
  const snap = persisted.workspaceSnapshots?.[wsKey];
  if (snap) {
    mode = snap.mode;
    if (snap.mode === "remote" && snap.remote) {
      const match = allRemoteProfiles().find((p) => p.host === snap.remote?.host);
      selectedProfileId = match?.id || "";
      await connectRemote({ ...snap.remote }, snap.rootPath, true);
    } else {
      await loadRoot(snap.rootPath, true);
      await restoreWorkspaceSnapshot(wsKey);
    }
    return;
  }
  if (wsKey.startsWith("ssh:")) {
    const rest = wsKey.slice(4);
    const colon = rest.indexOf(":");
    if (colon > 0) {
      const host = rest.slice(0, colon);
      const rPath = rest.slice(colon + 1) || "~";
      mode = "remote";
      const match = allRemoteProfiles().find((p) => p.host === host);
      selectedProfileId = match?.id || "";
      await connectRemote(match ? targetFromProfile(match) : { host }, rPath, true);
    }
  } else if (wsKey.startsWith("local:")) {
    mode = "local";
    await loadRoot(wsKey.slice(6) || "~", true);
    await restoreWorkspaceSnapshot(wsKey);
  }
}

function renderDetachedView(): void {
  const detEl = document.getElementById("ft-detached-view");
  const wsEl = document.getElementById("ft-workspace");
  const termEl = document.getElementById("ft-term-drawer");
  const termHandle = document.getElementById("ft-term-handle");
  if (!detEl || !wsEl) return;

  if (!detachedState) {
    detEl.classList.remove("open");
    detEl.innerHTML = "";
    wsEl.style.display = "";
    return;
  }

  wsEl.style.display = "none";
  if (termEl) termEl.classList.remove("open");
  if (termHandle) termHandle.classList.remove("open");

  const loc =
    detachedState.mode === "remote" && detachedState.remote?.host
      ? `${detachedState.remote.host}:${detachedState.rootPath}`
      : detachedState.rootPath;

  detEl.classList.add("open");
  detEl.innerHTML = `
    <div class="ft-detached-card">
      <div class="ft-detached-icon">↗</div>
      <div class="ft-detached-title">「${escapeHtml(detachedState.label)}」已移至独立窗口</div>
      <div class="ft-detached-path" title="${escapeHtml(loc)}">${escapeHtml(loc)}</div>
      <div class="ft-detached-desc">
        原工作区已从侧栏移出，避免重复显示。<br/>
        你在独立窗口中的所有操作都会实时同步；在独立窗口点击「↙ 放回 Antigravity」或点击下方按钮即可随时收回。
      </div>
      <div class="ft-detached-actions">
        <button class="btn btn-primary" data-action="ft-recall-detached" data-win-id="${escapeHtml(
          detachedState.windowId
        )}">↙ 立即收回 Antigravity</button>
        <button class="btn" data-action="ft-open-home-here">+ 在此打开其他工作区</button>
      </div>
    </div>
  `;
}

async function popOutStandaloneWindow(blank = false): Promise<void> {
  const snap = blank ? null : await saveWorkspaceSnapshotNow();
  const wsKey = blank ? "" : snap?.key || currentWorkspaceKey();
  const label = blank
    ? "File Tree"
    : makeInstanceLabel({ mode, rootPath, remoteConnected, activeRemote });
  const prevMode = mode;
  const prevRoot = rootPath;
  const prevRemote = activeRemote ? { ...activeRemote } : undefined;
  ensureActiveInstanceTracked();
  const curIdx = Math.max(0, ftInstances.findIndex((x) => x.id === activeInstanceId));

  if (!blank && !wsKey) {
    showToast("当前还未进入任何目录，请先打开一个本地目录或连接远程主机");
    return;
  }

  try {
    const res = await callTool<{
      ok: boolean;
      url: string;
      windowId: string;
      appMode: "app-window" | "browser";
    }>("ft_popout_window", {
      ...(wsKey ? { wsKey } : {}),
      label,
      originIndex: curIdx,
      theme: isDarkTheme ? "dark" : "light",
      blank: blank || !wsKey,
    });

    if (!IS_STANDALONE) {
      remoteStandaloneWindows = [
        ...remoteStandaloneWindows.filter((w) => w.windowId !== res.windowId),
        { windowId: res.windowId, wsKey, label },
      ];
      startDockBackPolling();

      if (!blank && wsKey) {
        // Truly close/remove this tab in place so no duplicate stays behind!
        if (ftInstances.length > 1) {
          ftInstances.splice(curIdx, 1);
          const next = ftInstances[Math.max(0, curIdx - 1)] || ftInstances[0];
          applyInstanceToLiveGlobals(next);
        } else {
          clearTreeState();
          clearPreviewState();
          termDrawerOpen = false;
          detachedState = {
            windowId: res.windowId,
            wsKey,
            label,
            mode: prevMode,
            rootPath: prevRoot,
            remote: prevRemote,
          };
          renderDetachedView();
        }
        renderInstanceBar();
      } else {
        renderInstanceBar();
      }
    }

    showToast(`已将「${label}」独立弹出并原地关闭`);
  } catch (err) {
    showToast(`弹出独立窗口失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function dockBackToAntigravity(): Promise<void> {
  if (standaloneDockingBack) return;
  standaloneDockingBack = true;
  if (standaloneHeartbeatTimer !== null) {
    window.clearInterval(standaloneHeartbeatTimer);
    standaloneHeartbeatTimer = null;
  }
  const snap = await saveWorkspaceSnapshotNow();
  const wsKey = snap?.key || currentWorkspaceKey();
  try {
    await callTool("ft_dock_back", {
      ...(STANDALONE_CFG?.windowId ? { windowId: STANDALONE_CFG.windowId } : {}),
      ...(wsKey ? { wsKey } : {}),
      mode,
      ...(rootPath ? { rootPath } : {}),
      ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
    });
    showToast("已同步状态并放回 Antigravity…");
    window.setTimeout(() => {
      window.close();
    }, 160);
  } catch (err) {
    standaloneDockingBack = false;
    showToast(`放回 Antigravity 失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function recallDetachedWindow(windowId: string, fallbackWsKey?: string): Promise<void> {
  try {
    const res = await callTool<{ ok: boolean; immediate: boolean; wsKey?: string }>(
      "ft_recall_window",
      { windowId }
    );
    if (res.immediate) {
      // Window already closed -> restore directly from saved snapshot!
      const targetKey = res.wsKey || fallbackWsKey || detachedState?.wsKey || "";
      remoteStandaloneWindows = remoteStandaloneWindows.filter((w) => w.windowId !== windowId);
      await reclaimWorkspaceIntoAntigravity(targetKey);
      showToast("已收回并恢复工作区到 Antigravity");
    } else {
      showToast("正在通知独立窗口保存并收回…");
      startDockBackPolling();
      window.setTimeout(() => {
        void checkDockBackHandoff();
      }, 900);
    }
  } catch (err) {
    showToast(`收回失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function reclaimWorkspaceIntoAntigravity(
  wsKey: string,
  fallback?: { mode?: SourceMode; rootPath?: string; remote?: RemoteTarget; originIndex?: number }
): Promise<void> {
  // Reload latest persisted snapshots saved by the standalone window
  const freshInit = await callTool<AppInitPayload>("ft_get_init", {});
  if (freshInit?.state) {
    persisted = {
      ...persisted,
      ...freshInit.state,
      hostProjects: freshInit.state.hostProjects || {},
      pythonByHost: freshInit.state.pythonByHost || {},
      agentPrefs: freshInit.state.agentPrefs || {},
      workspaceSnapshots: freshInit.state.workspaceSnapshots || {},
    };
    hydrateAgentPrefs();
  }

  if (!detachedState) ensureActiveInstanceTracked();

  // Deduplicate: if an existing internal tab ALREADY shows this exact wsKey, reuse it instead of duplicating!
  const existingSame =
    wsKey && !detachedState
      ? ftInstances.find((inst) => {
          if (inst.mode === "remote" && (!inst.remoteConnected || !inst.activeRemote)) return false;
          return makeWorkspaceKey(inst.mode, inst.rootPath, inst.activeRemote) === wsKey;
        })
      : undefined;

  const isBlankHome =
    !detachedState &&
    !previewOpen &&
    ((mode === "remote" && !remoteConnected) || !rootPath);

  if (detachedState) {
    detachedState = null;
    renderDetachedView();
  } else if (existingSame) {
    if (existingSame.id !== activeInstanceId) {
      applyInstanceToLiveGlobals(existingSame);
    }
  } else if (!isBlankHome) {
    // Re-insert at the original tab slot ("原地放回") without clobbering other open tabs
    createNewFileTreeInstance(fallback?.originIndex);
  }

  if (wsKey) {
    await openWorkspaceByKey(wsKey);
  } else if (fallback?.mode === "remote" && fallback.remote) {
    mode = "remote";
    await connectRemote(fallback.remote, fallback.rootPath || "~", true);
  } else if (fallback?.rootPath) {
    mode = "local";
    await loadRoot(fallback.rootPath, true);
    await restoreWorkspaceSnapshot();
  }
  renderInstanceBar();
}

async function checkDockBackHandoff(): Promise<void> {
  if (IS_STANDALONE) return;
  try {
    const res = await callTool<{
      signal: {
        id: string;
        windowId?: string;
        wsKey?: string;
        originIndex?: number;
        mode?: SourceMode;
        rootPath?: string;
        remote?: RemoteTarget;
        atMs: number;
      } | null;
      activeWindows?: Array<{ windowId: string; wsKey: string; label: string }>;
    }>("ft_poll_dock_back", { consume: true });

    const liveWins = Array.isArray(res?.activeWindows) ? res.activeWindows : [];
    const prevCount = remoteStandaloneWindows.length;
    remoteStandaloneWindows = liveWins;

    if (res?.signal) {
      await reclaimWorkspaceIntoAntigravity(res.signal.wsKey || "", res.signal);
      showToast("已从独立窗口放回 Antigravity，状态已同步");
      if (remoteStandaloneWindows.length === 0) stopDockBackPolling();
      return;
    }

    // If Antigravity is showing detached placeholder and the standalone window was closed manually (red X):
    if (detachedState && !liveWins.some((w) => w.windowId === detachedState!.windowId)) {
      const lostKey = detachedState.wsKey;
      const fb = {
        mode: detachedState.mode,
        rootPath: detachedState.rootPath,
        remote: detachedState.remote,
      };
      await reclaimWorkspaceIntoAntigravity(lostKey, fb);
      showToast("独立窗口已关闭，已自动恢复到 Antigravity 侧栏");
      if (remoteStandaloneWindows.length === 0) stopDockBackPolling();
      return;
    }

    if (prevCount !== liveWins.length) {
      renderInstanceBar();
    }
    if (liveWins.length === 0 && !detachedState) {
      stopDockBackPolling();
    }
  } catch {
    // non-fatal
  }
}

function startDockBackPolling(): void {
  if (IS_STANDALONE) return;
  if (dockBackPollTimer !== null) return;
  dockBackPollTimer = window.setInterval(() => {
    void checkDockBackHandoff();
  }, 1500);
}

function stopDockBackPolling(): void {
  if (dockBackPollTimer !== null) {
    window.clearInterval(dockBackPollTimer);
    dockBackPollTimer = null;
  }
}

function startStandaloneHeartbeat(): void {
  if (!IS_STANDALONE || !STANDALONE_CFG?.windowId) return;
  if (standaloneHeartbeatTimer !== null) return;
  const winId = STANDALONE_CFG.windowId;
  const tick = async () => {
    if (standaloneDockingBack) return;
    try {
      const res = await callTool<{ ok: boolean; recallRequested: boolean }>(
        "ft_window_heartbeat",
        {
          windowId: winId,
          wsKey: currentWorkspaceKey(),
          label: makeInstanceLabel({ mode, rootPath, remoteConnected, activeRemote }),
        }
      );
      if (res?.recallRequested) {
        void dockBackToAntigravity();
      }
    } catch {
      // ignore transient errors
    }
  };
  void tick();
  standaloneHeartbeatTimer = window.setInterval(() => {
    void tick();
  }, 1400);
}

function renderInstanceBar(): void {
  const bar = document.getElementById("ft-instance-bar");
  if (!bar) return;
  if (!detachedState) ensureActiveInstanceTracked();

  const tabsHtml = detachedState
    ? `
      <div class="ft-inst-tab active" title="${escapeHtml(detachedState.rootPath)}">
        <span class="ft-inst-dot idle"></span>
        <span class="ft-inst-label">↗ ${escapeHtml(detachedState.label)} (独立窗口)</span>
      </div>
    `
    : ftInstances
        .map((inst) => {
          const isAct = inst.id === activeInstanceId;
          const lbl = makeInstanceLabel(inst);
          const isRem = inst.mode === "remote" && inst.remoteConnected;
          return `
            <div class="ft-inst-tab ${isAct ? "active" : ""}" data-action="ft-switch-inst" data-inst-id="${escapeHtml(
            inst.id
          )}" title="${escapeHtml(inst.rootPath || lbl)}">
              <span class="ft-inst-dot ${isRem ? "remote" : inst.mode === "local" ? "local" : "idle"}"></span>
              <span class="ft-inst-label">${escapeHtml(lbl)}</span>
              ${
                ftInstances.length > 1
                  ? `<button class="ft-inst-close" data-action="ft-close-inst" data-inst-id="${escapeHtml(
                      inst.id
                    )}" title="关闭此 File Tree 实例">×</button>`
                  : ""
              }
            </div>
          `;
        })
        .join("");

  const recallOtherWin = !detachedState ? remoteStandaloneWindows[0] : undefined;

  const hasVisibleUpdate = Boolean(
    availableUpdate &&
      availableUpdate.hasUpdate &&
      availableUpdate.updateId &&
      availableUpdate.updateId !== persisted.ignoredUpdateId
  );

  const updateBtnHtml = hasVisibleUpdate
    ? `<button class="ft-update-pill" data-action="open-update-modal" title="${escapeHtml(
        tr("updateModalTitle")
      )}"><span class="ft-update-dot"></span><span>⬆ ${escapeHtml(
        tr("updateAvailable")
      )}</span></button>`
    : `<button class="icon-btn" data-action="check-update-manual" title="${escapeHtml(
        tr("updateCheckTip")
      )}" ${updateChecking ? "disabled" : ""}>${
        updateChecking ? `<span class="spinner" style="width:11px;height:11px"></span>` : "⬆"
      }</button>`;

  const langSelectHtml = `
    ${updateBtnHtml}
    <select id="ft-lang-select" class="ft-lang-select" title="${escapeHtml(tr("langTip"))}">
      ${LANG_OPTIONS.map(
        (l) =>
          `<option value="${l.id}" ${uiLang === l.id ? "selected" : ""}>🌐 ${escapeHtml(
            l.short
          )}</option>`
      ).join("")}
    </select>
  `;

  const rightHtml = IS_STANDALONE
    ? `
      ${langSelectHtml}
      <button class="btn btn-xs btn-primary" data-action="ft-dock-back" title="${escapeHtml(tr("dockBack"))}">↙ ${escapeHtml(tr("dockBack"))}</button>
    `
    : detachedState
    ? `
      ${langSelectHtml}
      <button class="btn btn-xs btn-primary" data-action="ft-recall-detached" data-win-id="${escapeHtml(
        detachedState.windowId
      )}">↙ ${escapeHtml(tr("recallHere"))}</button>
      <button class="btn btn-xs" data-action="ft-open-home-here">${escapeHtml(tr("openOtherHere"))}</button>
    `
    : `
      ${langSelectHtml}
      ${
        recallOtherWin
          ? `<button class="btn btn-xs btn-success" data-action="ft-recall-detached" data-win-id="${escapeHtml(
              recallOtherWin.windowId
            )}" data-ws-key="${escapeHtml(recallOtherWin.wsKey)}">↙ ${escapeHtml(tr("recall"))} (${remoteStandaloneWindows.length})</button>`
          : ""
      }
      <button class="btn btn-xs" data-action="ft-popout-window" title="${escapeHtml(tr("popout"))}">↗ ${escapeHtml(tr("popout"))}</button>
    `;

  bar.innerHTML = `
    <div class="ft-inst-tabs">
      ${tabsHtml}
      ${
        detachedState
          ? ""
          : `<button class="icon-btn ft-inst-add" data-action="ft-new-inst" title="新建另一个 File Tree 工作区标签">+</button>`
      }
    </div>
    <div class="ft-inst-actions">
      ${rightHtml}
    </div>
  `;
}

function hydrateAgentPrefs(): void {
  const prefs = persisted.agentPrefs || {};
  const hk = currentHostKey();
  for (const aid of ["claude", "codex"] as const) {
    const p = prefs[`${hk}:${aid}`] || prefs[aid];
    if (!p) continue;
    const sess = agentSessions[aid];
    if (typeof p.selectedModel === "string") sess.selectedModel = p.selectedModel;
    if (typeof p.customModel === "string") sess.customModel = p.customModel;
    if (typeof p.selectedEffort === "string") sess.selectedEffort = p.selectedEffort;
    if (typeof p.permissionMode === "string" && p.permissionMode) {
      sess.permissionMode = p.permissionMode;
    }
  }
}

function persistAgentPrefs(aid: "claude" | "codex"): void {
  const sess = agentSessions[aid];
  const pref: AgentPreference = {
    selectedModel: sess.selectedModel,
    customModel: sess.customModel,
    selectedEffort: sess.selectedEffort,
    permissionMode: sess.permissionMode,
  };
  const hk = currentHostKey();
  void persistPatch({
    agentPrefs: {
      [aid]: pref,
      [`${hk}:${aid}`]: pref,
    },
  });
}

function isImagePath(p: string): boolean {
  return /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(p);
}

function formatLineSelLabel(sel: CodeLineSelection): string {
  const range = sel.startLine === sel.endLine ? `L${sel.startLine}` : `L${sel.startLine}-${sel.endLine}`;
  return sel.cellIndex ? `${sel.name}#Cell${sel.cellIndex}:${range}` : `${sel.name}:${range}`;
}

function pickTargetAgentForAttach(preferred?: "claude" | "codex"): "claude" | "codex" | null {
  if (preferred && detectedAgents.some((a) => a.id === preferred && a.installed)) return preferred;
  const focused = getTab(focusedSlot === "secondary" ? secondaryTabId : primaryTabId);
  if (focused?.kind === "agent" && focused.agentId) return focused.agentId;
  const sec = getTab(secondaryTabId);
  if (sec?.kind === "agent" && sec.agentId) return sec.agentId;
  const pri = getTab(primaryTabId);
  if (pri?.kind === "agent" && pri.agentId) return pri.agentId;
  const existing = openTabs.find((t) => t.kind === "agent" && t.agentId);
  if (existing?.agentId) return existing.agentId;
  const firstInstalled = detectedAgents.find((a) => a.installed);
  return firstInstalled ? firstInstalled.id : null;
}

function addAttachmentToSession(aid: "claude" | "codex", att: AgentAttachment): boolean {
  const sess = agentSessions[aid];
  if (att.kind === "file" && sess.attachments.some((a) => a.kind === "file" && a.path === att.path)) {
    return false;
  }
  if (
    att.kind === "lines" &&
    sess.attachments.some(
      (a) =>
        a.kind === "lines" &&
        a.path === att.path &&
        a.startLine === att.startLine &&
        a.endLine === att.endLine &&
        a.cellIndex === att.cellIndex
    )
  ) {
    return false;
  }
  sess.attachments.push(att);
  return true;
}

function attachFilePathToAgent(
  filePath: string,
  name?: string,
  targetAgent?: "claude" | "codex",
  openSplitIfClosed = true
): void {
  const aid = pickTargetAgentForAttach(targetAgent);
  if (!aid) {
    showToast("未检测到已安装的 Claude Code / Codex");
    return;
  }
  const base = name || filePath.split("/").filter(Boolean).pop() || filePath;
  const added = addAttachmentToSession(aid, {
    id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    kind: "file",
    path: filePath,
    name: base,
    isImage: isImagePath(filePath),
  });
  if (openSplitIfClosed && !isAgentVisibleInWorkbench(aid)) {
    openAgentChatGui(aid, openTabs.some((t) => t.kind === "file"));
  } else {
    renderPreview();
  }
  showToast(
    added
      ? `已附加 ${base} 到 ${aid === "claude" ? "Claude Code" : "Codex"}`
      : `${base} 已在附件列表中`
  );
}

async function attachLineSelectionToAgent(
  sel: CodeLineSelection,
  targetAgent?: "claude" | "codex"
): Promise<void> {
  const label = formatLineSelLabel(sel);
  const aid = pickTargetAgentForAttach(targetAgent);
  if (!aid) {
    if (canAttachContext) {
      const prefix =
        mode === "remote" && activeRemote
          ? `Remote SSH selection (${activeRemote.host}:${sel.path}, ${label})`
          : `Local selection (${sel.path}, ${label})`;
      await app.updateModelContext({
        content: [
          {
            type: "text",
            text: `${prefix}:\n\`\`\`${sel.language || ""}\n${sel.snippet}\n\`\`\``,
            _meta: { "com.google.antigravity/ui": { label } },
          },
        ],
      });
      showToast(`已附加 ${label} 到对话`);
    } else {
      showToast("未检测到 Claude Code / Codex");
    }
    return;
  }

  addAttachmentToSession(aid, {
    id: `line-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    kind: "lines",
    path: sel.path,
    name: label,
    startLine: sel.startLine,
    endLine: sel.endLine,
    cellIndex: sel.cellIndex,
    language: sel.language,
    snippet: sel.snippet,
  });

  if (!isAgentVisibleInWorkbench(aid)) {
    openAgentChatGui(aid, openTabs.some((t) => t.kind === "file"));
  } else {
    renderPreview();
  }
  showToast(`已引用 ${label} 到 ${aid === "claude" ? "Claude Code" : "Codex"}`);
}

function readBrowserFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error(`读取文件失败: ${file.name}`));
    reader.readAsDataURL(file);
  });
}

async function uploadLocalFilesToAgent(
  agentId: "claude" | "codex",
  files: FileList | File[]
): Promise<void> {
  const list = Array.from(files);
  if (list.length === 0) return;
  if (mode === "remote" && (!remoteConnected || !activeRemote)) {
    showToast("请先连接远程 SSH 主机再上传文件");
    return;
  }

  agentUploadingFor = agentId;
  agentAttachMenuFor = null;
  renderPreview();

  let uploaded = 0;
  let lastErr = "";
  for (const f of list) {
    try {
      if (f.size > 15 * 1024 * 1024) {
        lastErr = `${f.name} 超过 15 MB 上限`;
        continue;
      }
      const dataUrl = await readBrowserFileAsDataUrl(f);
      const commaIdx = dataUrl.indexOf(",");
      const b64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
      const mimeType = f.type || "application/octet-stream";
      const fileName = f.name || (mimeType.startsWith("image/") ? `pasted-${Date.now()}.png` : `upload-${Date.now()}.bin`);
      const res = await callTool<StagedUploadResult>("ft_stage_upload", {
        mode,
        name: fileName,
        base64: b64,
        mimeType,
        ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
      });
      addAttachmentToSession(agentId, {
        id: `up-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        kind: "upload",
        path: res.path,
        name: res.name,
        mimeType: res.mimeType,
        isImage: res.isImage,
        size: res.bytes,
        previewDataUrl: res.isImage && f.size <= 2 * 1024 * 1024 ? dataUrl : undefined,
      });
      uploaded++;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
  }

  agentUploadingFor = null;
  renderPreview();
  if (uploaded > 0) {
    showToast(
      `已上传并附加 ${uploaded} 个文件${mode === "remote" ? "（已同步至远程服务器）" : ""}`
    );
  } else if (lastErr) {
    showToast(`上传失败：${lastErr}`);
  }
}

function buildCodeSelectionBarHtml(filePath: string): string {
  if (!activeCodeSelection || activeCodeSelection.path !== filePath) return "";
  const label = formatLineSelLabel(activeCodeSelection);
  const count = Math.max(1, activeCodeSelection.endLine - activeCodeSelection.startLine + 1);
  return `
    <div class="code-sel-inner">
      <span class="code-sel-badge">✂️ 已选 <strong>${escapeHtml(label)}</strong>（${count} 行）</span>
      <div style="display:flex;align-items:center;gap:4px">
        <button class="btn btn-xs btn-primary" data-action="attach-line-selection">📎 引用所选行到对话</button>
        <button class="icon-btn" data-action="clear-line-selection" title="取消选行">×</button>
      </div>
    </div>
  `;
}

function buildAgentSelChipHtml(agentId: "claude" | "codex"): string {
  if (!activeCodeSelection) return "";
  const label = formatLineSelLabel(activeCodeSelection);
  return `
    <div class="agent-sel-banner">
      <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">✂️ 当前已选：<code>${escapeHtml(
        label
      )}</code></span>
      <button class="btn btn-xs btn-primary" data-action="agent-attach-active-lines" data-agent-id="${agentId}">+ 引用到提问</button>
    </div>
  `;
}

function updateCodeSelectionUI(): void {
  // Highlight selected lines in-place without wiping DOM or browser selection
  document.querySelectorAll<HTMLElement>(".code-view[data-code-view-path]").forEach((cv) => {
    const p = cv.dataset.codeViewPath;
    const match = activeCodeSelection && !activeCodeSelection.cellIndex && activeCodeSelection.path === p;
    cv.querySelectorAll<HTMLElement>(".code-line[data-code-line]").forEach((row) => {
      const ln = Number(row.dataset.codeLine);
      const isSel = Boolean(
        match && ln >= activeCodeSelection!.startLine && ln <= activeCodeSelection!.endLine
      );
      row.classList.toggle("line-selected", isSel);
    });
  });

  // Update file pane selection bars in-place
  document.querySelectorAll<HTMLElement>(".code-sel-bar[data-sel-bar-path]").forEach((bar) => {
    const p = bar.dataset.selBarPath || "";
    const html = buildCodeSelectionBarHtml(p);
    bar.innerHTML = html;
    bar.classList.toggle("visible", Boolean(html));
  });

  // Update composer quick-quote chips in-place
  for (const aid of ["claude", "codex"] as const) {
    const chip = document.getElementById(`ft-agent-sel-chip-${aid}`);
    if (chip) chip.innerHTML = buildAgentSelChipHtml(aid);
  }
}

function selectCodeLinesByRange(filePath: string, aLine: number, bLine: number): void {
  const tab = openTabs.find((t) => t.kind === "file" && t.fileData?.path === filePath);
  if (!tab?.fileData || tab.fileData.content === undefined) return;
  const lines = tab.fileData.content.split(/\r?\n/);
  const startLine = Math.max(1, Math.min(aLine, bLine));
  const endLine = Math.min(lines.length, Math.max(aLine, bLine));
  if (startLine > endLine) return;
  activeCodeSelection = {
    path: tab.fileData.path,
    name: tab.fileData.name,
    language: tab.fileData.language,
    startLine,
    endLine,
    snippet: lines.slice(startLine - 1, endLine).join("\n"),
  };
  updateCodeSelectionUI();
}

const termManager = new TerminalDrawerManager(callTool, () => {
  if (termManager.getTabs().length === 0) {
    termDrawerOpen = false;
  }
  syncDrawerVisibility();
  renderTreeHeaderAndFooter();
  renderTerminalHeader();
});

async function refreshDiscoveredAgents(force = false): Promise<void> {
  if (mode === "remote" && (!remoteConnected || !activeRemote)) {
    detectedAgents = [];
    detectedAgentsKey = "";
    renderTreeHeaderAndFooter();
    return;
  }
  const key = currentHostKey();
  if (!force && detectedAgentsKey === key && detectedAgents.length > 0) return;

  try {
    const res = await callTool<{ agents: CodingAgentInfo[] }>("ft_discover_agents", {
      mode,
      ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
    });
    if (currentHostKey() === key) {
      detectedAgents = (res.agents || []).filter((a) => a.installed);
      detectedAgentsKey = key;
      renderTreeHeaderAndFooter();
    }
  } catch {
    // non-fatal
  }
}

async function launchCodingAgentTerminal(agentId: "claude" | "codex"): Promise<void> {
  const agent = detectedAgents.find((a) => a.id === agentId && a.installed);
  if (!agent) {
    showToast(`当前环境未检测到 ${agentId === "claude" ? "Claude Code" : "Codex"}`);
    return;
  }
  if (mode === "remote" && (!remoteConnected || !activeRemote)) {
    showToast("请先连接远程 SSH 主机");
    return;
  }
  const quotedCmd = `'${agent.command.replace(/'/g, "'\\''")}'`;
  const cwd = rootPath || "~";
  termDrawerOpen = true;
  syncDrawerVisibility();
  try {
    await termManager.openNewTab({
      mode,
      cwd,
      remote: mode === "remote" && activeRemote ? activeRemote : undefined,
      initialCommand: quotedCmd,
      titlePrefix: agent.id === "claude" ? "Claude" : "Codex",
    });
    showToast(`已在终端启动 ${agent.name}`);
  } catch (err) {
    showToast(`启动 ${agent.name} 失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

function formatRelativeTime(ms: number): string {
  if (!ms || ms <= 0) return "";
  const diffSec = Math.floor((Date.now() - ms) / 1000);
  if (diffSec < 60) {
    return uiLang === "en" ? "just now" : uiLang === "ja" ? "たった今" : uiLang === "ko" ? "방금" : "刚刚";
  }
  if (diffSec < 3600) {
    const m = Math.floor(diffSec / 60);
    return uiLang === "en" ? `${m}m ago` : uiLang === "ja" ? `${m}分前` : uiLang === "ko" ? `${m}분 전` : `${m}分钟前`;
  }
  if (diffSec < 86400) {
    const h = Math.floor(diffSec / 3600);
    return uiLang === "en" ? `${h}h ago` : uiLang === "ja" ? `${h}時間前` : uiLang === "ko" ? `${h}시간 전` : `${h}小时前`;
  }
  if (diffSec < 86400 * 7) {
    const d = Math.floor(diffSec / 86400);
    return uiLang === "en" ? `${d}d ago` : uiLang === "ja" ? `${d}日前` : uiLang === "ko" ? `${d}일 전` : `${d}天前`;
  }
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

async function refreshAgentHistory(
  agentId: "claude" | "codex",
  force = false
): Promise<void> {
  if (mode === "remote" && (!remoteConnected || !activeRemote)) return;
  const st = agentHistory[agentId];
  const key = `${currentHostKey()}::${rootPath}`;
  if (!force && st.hostKey === key && st.sessions.length > 0) return;
  if (st.loading) return;

  st.loading = true;
  st.error = null;
  if (isAgentVisibleInWorkbench(agentId)) renderPreview();

  try {
    const res = await callTool<{ sessions: AgentHistorySummary[] }>("ft_agent_history_list", {
      agentId,
      mode,
      cwd: rootPath || "~",
      limit: 60,
      ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
    });
    st.sessions = Array.isArray(res.sessions) ? res.sessions : [];
    st.hostKey = key;
  } catch (err) {
    st.error = err instanceof Error ? err.message : String(err);
  } finally {
    st.loading = false;
    if (isAgentVisibleInWorkbench(agentId)) renderPreview();
  }
}

async function loadAgentHistorySession(
  agentId: "claude" | "codex",
  sessionId: string,
  filePath?: string
): Promise<void> {
  const st = agentHistory[agentId];
  const sess = agentSessions[agentId];
  if (sess.activeRunId) {
    await stopActiveAgentTurn(agentId);
  }
  st.loadingSessionId = sessionId;
  st.error = null;
  renderPreview();

  try {
    const detail = await callTool<AgentHistoryDetail>("ft_agent_history_load", {
      agentId,
      mode,
      sessionId,
      ...(filePath ? { filePath } : {}),
      ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
    });
    sess.sessionId = detail.sessionId || sessionId;
    sess.title = detail.title;
    if (detail.model) sess.model = detail.model;
    sess.messages = (detail.messages || []).map((m) => ({
      role: m.role,
      text: m.text,
      blocks: m.blocks,
      model: m.model,
      status: "done",
    }));
    st.open = false;
    renderPreview();
    scheduleSaveWorkspaceSnapshot();
    showToast(tr("historyLoaded"));
  } catch (err) {
    st.error = err instanceof Error ? err.message : String(err);
    showToast(`加载历史失败：${st.error}`);
  } finally {
    st.loadingSessionId = null;
    renderPreview();
  }
}

function openAgentChatGui(agentId: "claude" | "codex", inSecondarySplit = false): void {
  const agent = detectedAgents.find((a) => a.id === agentId && a.installed);
  if (!agent) {
    showToast(`当前环境未检测到 ${agentId === "claude" ? "Claude Code" : "Codex"}`);
    return;
  }
  if (mode === "remote" && (!remoteConnected || !activeRemote)) {
    showToast("请先连接远程 SSH 主机");
    return;
  }

  const tabId = `agent:${agentId}`;
  const targetGroup: 0 | 1 =
    inSecondarySplit && getGroupTabs(0).some((t) => t.id !== tabId)
      ? 1
      : activeGroupIdx();

  let tab = getTab(tabId);
  if (!tab) {
    tab = {
      id: tabId,
      kind: "agent",
      groupIdx: targetGroup,
      agentId,
      title: agentId === "claude" ? "Claude Code" : "Codex",
    };
    openTabs.push(tab);
  } else if (inSecondarySplit && getGroupTabs(0).some((t) => t.id !== tabId)) {
    tab.groupIdx = 1;
  }

  activeChatAgentId = agentId;
  previewOpen = true;
  if (tab.groupIdx === 1) {
    secondaryTabId = tab.id;
    focusedSlot = "secondary";
  } else {
    primaryTabId = tab.id;
    focusedSlot = "primary";
  }
  normalizeWorkbenchGroups();

  const sess = agentSessions[agentId];
  const activeFile = getActiveFileTab();
  if (
    sess.attachments.length === 0 &&
    activeFile?.fileData?.path
  ) {
    sess.attachments = [
      {
        id: `auto-${Date.now()}`,
        kind: "file",
        path: activeFile.fileData.path,
        name: activeFile.fileData.name,
        isImage: Boolean(activeFile.fileData.isImage || isImagePath(activeFile.fileData.path)),
        mimeType: activeFile.fileData.mimeType,
        size: activeFile.fileData.size,
      },
    ];
  }

  syncLegacyFileAliases();
  syncWorkspaceLayout();
  renderTreeHeaderAndFooter();
  renderPreview();
  scheduleSaveWorkspaceSnapshot();
  void refreshAgentHistory(agentId, false);
  requestAnimationFrame(() => {
    document.querySelector<HTMLTextAreaElement>(`textarea[data-agent-input="${agentId}"]`)?.focus();
  });
}

function activateWorkbenchTab(tabId: string, targetSlot?: "primary" | "secondary"): void {
  const tab = getTab(tabId);
  if (!tab) return;

  if (targetSlot === "secondary") {
    moveWorkbenchTab(tabId, 1);
    return;
  }
  if (targetSlot === "primary") {
    moveWorkbenchTab(tabId, 0);
    return;
  }

  if (tab.groupIdx === 1) {
    secondaryTabId = tab.id;
    focusedSlot = "secondary";
  } else {
    primaryTabId = tab.id;
    focusedSlot = "primary";
  }

  if (tab.kind === "agent" && tab.agentId) {
    activeChatAgentId = tab.agentId;
  }
  normalizeWorkbenchGroups();
  syncLegacyFileAliases();
  syncWorkspaceLayout();
  renderTreeHeaderAndFooter();
  renderPreview();
  scheduleSaveWorkspaceSnapshot();
}

function closeWorkbenchTab(tabId: string): void {
  const idx = openTabs.findIndex((t) => t.id === tabId);
  if (idx === -1) return;
  const removed = openTabs[idx];
  openTabs.splice(idx, 1);

  if (removed.groupIdx === 0 && primaryTabId === tabId) {
    const g0 = getGroupTabs(0);
    primaryTabId = g0[Math.min(idx, g0.length - 1)]?.id || g0[0]?.id || null;
  }
  if (removed.groupIdx === 1 && secondaryTabId === tabId) {
    const g1 = getGroupTabs(1);
    secondaryTabId = g1[0]?.id || null;
  }

  if (openTabs.length === 0) {
    clearPreviewState();
  } else {
    normalizeWorkbenchGroups();
    syncLegacyFileAliases();
  }
  syncWorkspaceLayout();
  renderTreeHeaderAndFooter();
  renderPreview();
  scheduleSaveWorkspaceSnapshot();
}

function moveWorkbenchTab(
  dragTabId: string,
  targetGroup: 0 | 1,
  targetTabId?: string,
  placeAfter = false
): void {
  const curIdx = openTabs.findIndex((t) => t.id === dragTabId);
  if (curIdx === -1) return;
  const tab = openTabs[curIdx];

  // If moving the ONLY tab in Group 0 to Group 1 (splitting a single file tab) -> clone file view into Group 1
  if (targetGroup === 1 && tab.groupIdx === 0 && getGroupTabs(0).length === 1 && !hasRightGroup()) {
    if (tab.kind === "file" && tab.path) {
      const cloneId = `file:${tab.path}#g1`;
      openTabs.push({
        ...tab,
        id: cloneId,
        groupIdx: 1,
      });
      secondaryTabId = cloneId;
      focusedSlot = "secondary";
      normalizeWorkbenchGroups();
      syncLegacyFileAliases();
      renderPreview();
      scheduleSaveWorkspaceSnapshot();
      return;
    }
    showToast("请先再打开一个文件，即可拖动或拆分到右侧分屏");
    return;
  }

  // Remove from current position and re-insert cleanly
  openTabs.splice(curIdx, 1);
  tab.groupIdx = targetGroup;

  if (targetTabId && targetTabId !== dragTabId) {
    const tIdx = openTabs.findIndex((t) => t.id === targetTabId);
    if (tIdx >= 0) {
      openTabs.splice(placeAfter ? tIdx + 1 : tIdx, 0, tab);
    } else {
      openTabs.push(tab);
    }
  } else {
    openTabs.push(tab);
  }

  if (targetGroup === 1) {
    secondaryTabId = tab.id;
    focusedSlot = "secondary";
  } else {
    primaryTabId = tab.id;
    focusedSlot = "primary";
  }

  if (tab.kind === "agent" && tab.agentId) activeChatAgentId = tab.agentId;
  normalizeWorkbenchGroups();
  syncLegacyFileAliases();
  renderPreview();
  scheduleSaveWorkspaceSnapshot();
}

function splitEditorGroupRight(fromGroup: 0 | 1): void {
  // VS Code Split Editor Right: NEVER auto-opens Claude Code!
  if (fromGroup === 1) {
    // Merge right group's tabs back into left group (deduplicating split file clones)
    const rightTabs = getGroupTabs(1);
    for (const rt of rightTabs) {
      const isDuplicateClone =
        rt.kind === "file" &&
        rt.path &&
        getGroupTabs(0).some((lt) => lt.kind === "file" && lt.path === rt.path);
      if (isDuplicateClone) {
        const i = openTabs.findIndex((x) => x.id === rt.id);
        if (i >= 0) openTabs.splice(i, 1);
      } else {
        rt.groupIdx = 0;
        if (rt.id.endsWith("#g1")) rt.id = rt.id.slice(0, -3);
      }
    }
    secondaryTabId = null;
    focusedSlot = "primary";
    normalizeWorkbenchGroups();
    syncLegacyFileAliases();
    renderPreview();
    scheduleSaveWorkspaceSnapshot();
    return;
  }

  // Splitting from Group 0 -> right group
  const curTab = getTab(primaryTabId) || getGroupTabs(0)[0];
  if (!curTab) return;

  if (curTab.kind === "file" && curTab.path) {
    // VS Code behavior: split the active file to the right group (even if only 1 tab is open!)
    const existingRight = getGroupTabs(1).find((t) => t.kind === "file" && t.path === curTab.path);
    if (existingRight) {
      secondaryTabId = existingRight.id;
      focusedSlot = "secondary";
    } else {
      const cloneId = openTabs.some((t) => t.id === `file:${curTab.path}#g1`)
        ? `file:${curTab.path}#g1-${Date.now()}`
        : `file:${curTab.path}#g1`;
      openTabs.push({
        ...curTab,
        id: cloneId,
        groupIdx: 1,
      });
      secondaryTabId = cloneId;
      focusedSlot = "secondary";
    }
    normalizeWorkbenchGroups();
    syncLegacyFileAliases();
    renderPreview();
    scheduleSaveWorkspaceSnapshot();
    return;
  }

  // Active tab is an Agent tab: if Group 0 has another tab, move this tab to Group 1
  if (getGroupTabs(0).length > 1) {
    moveWorkbenchTab(curTab.id, 1);
    return;
  }
  showToast("再打开一个文件即可拆分到右侧并排显示");
}

function closeEditorGroup(groupIdx: 0 | 1): void {
  openTabs = openTabs.filter((t) => t.groupIdx !== groupIdx);
  if (openTabs.length === 0) {
    clearPreviewState();
  } else {
    normalizeWorkbenchGroups();
    syncLegacyFileAliases();
  }
  syncWorkspaceLayout();
  renderTreeHeaderAndFooter();
  renderPreview();
  scheduleSaveWorkspaceSnapshot();
}

function toggleWorkbenchSplit(): void {
  if (hasRightGroup()) {
    splitEditorGroupRight(1);
  } else {
    splitEditorGroupRight(0);
  }
}

function isAgentVisibleInWorkbench(agentId: "claude" | "codex"): boolean {
  const tid = `agent:${agentId}`;
  return previewOpen && (primaryTabId === tid || secondaryTabId === tid);
}

function startAgentPolling(agentId: "claude" | "codex", runId: string): void {
  if (agentPollTimer !== null) window.clearTimeout(agentPollTimer);

  const tick = async () => {
    agentPollTimer = null;
    const sess = agentSessions[agentId];
    if (sess.activeRunId !== runId) return;

    try {
      const res = await callTool<AgentTurnPollResult>("ft_agent_poll", { runId });
      if (res.sessionId) sess.sessionId = res.sessionId;
      if (res.model) sess.model = res.model;

      const lastMsg = sess.messages[sess.messages.length - 1];
      if (lastMsg && lastMsg.role === "assistant") {
        lastMsg.blocks = res.blocks || [];
        lastMsg.status = res.status;
        lastMsg.model = res.model || sess.model;
        lastMsg.costUsd = res.costUsd;
        lastMsg.durationMs = res.durationMs;
        lastMsg.error = res.error;
      }

      if (isAgentVisibleInWorkbench(agentId)) {
        updateAgentMessagesDom(agentId);
      }

      if (res.status === "running") {
        agentPollTimer = window.setTimeout(tick, 180);
      } else {
        sess.activeRunId = null;
        agentHistory[agentId].hostKey = "";
        scheduleSaveWorkspaceSnapshot();
        if (isAgentVisibleInWorkbench(agentId)) {
          renderPreview();
        }
        window.setTimeout(() => {
          void pollOpenFilesForChanges();
        }, 350);
      }
    } catch (err) {
      sess.activeRunId = null;
      const lastMsg = sess.messages[sess.messages.length - 1];
      if (lastMsg && lastMsg.role === "assistant") {
        lastMsg.status = "error";
        lastMsg.error = err instanceof Error ? err.message : String(err);
      }
      if (isAgentVisibleInWorkbench(agentId)) {
        renderPreview();
      }
    }
  };

  agentPollTimer = window.setTimeout(tick, 150);
}

async function sendAgentChatPrompt(promptOverride?: string, targetAgent?: "claude" | "codex"): Promise<void> {
  const agentId = targetAgent ?? activeChatAgentId;
  activeChatAgentId = agentId;
  const agent = detectedAgents.find((a) => a.id === agentId && a.installed);
  if (!agent) {
    showToast("未检测到对应的 Agent 可执行文件");
    return;
  }
  const sess = agentSessions[agentId];
  if (sess.activeRunId) return;

  const rawPrompt = (promptOverride ?? sess.draft).trim();
  const attachments = [...sess.attachments];
  if (!rawPrompt && attachments.length === 0) return;
  const userText = rawPrompt || "请分析我附加的文件/代码片段。";

  const fileAtts = attachments.filter((a) => a.kind === "file" || a.kind === "upload");
  const lineAtts = attachments.filter((a) => a.kind === "lines");

  const promptParts: string[] = [];
  if (fileAtts.length > 0) {
    const listLines = fileAtts.map((a) => {
      const tags: string[] = [];
      if (a.kind === "upload") tags.push("uploaded file");
      if (a.isImage) tags.push("image");
      else if (a.mimeType && a.mimeType !== "application/octet-stream") tags.push(a.mimeType);
      return `- ${a.path}${tags.length ? ` (${tags.join(", ")})` : ""}`;
    });
    promptParts.push(
      `Attached file(s) (use your file-reading tools to inspect them if needed):\n${listLines.join("\n")}`
    );
  }
  for (const la of lineAtts) {
    const loc = la.cellIndex
      ? `${la.path} (Cell #${la.cellIndex}, lines ${la.startLine}-${la.endLine})`
      : `${la.path}:${la.startLine}-${la.endLine}`;
    promptParts.push(
      `Selected lines from ${loc}:\n\`\`\`${la.language || ""}\n${la.snippet || ""}\n\`\`\``
    );
  }
  promptParts.push(userText);
  const fullPrompt = promptParts.join("\n\n");

  const imagePaths = fileAtts
    .filter((a) => a.isImage || isImagePath(a.path))
    .map((a) => a.path);
  const extraDirs = Array.from(
    new Set(
      attachments
        .filter((a) => a.kind === "upload" && a.path.includes("/"))
        .map((a) => a.path.slice(0, a.path.lastIndexOf("/")))
        .filter(Boolean)
    )
  );

  sess.messages.push({
    role: "user",
    text: userText,
    attachments,
  });
  sess.messages.push({
    role: "assistant",
    blocks: [],
    status: "running",
    model: sess.model,
  });
  if (promptOverride === undefined) sess.draft = "";
  sess.attachments = [];
  agentAttachMenuFor = null;

  renderPreview();

  const resolvedModel =
    sess.selectedModel === "__custom__"
      ? sess.customModel.trim() || undefined
      : sess.selectedModel || undefined;
  const resolvedEffort = sess.selectedEffort || undefined;

  try {
    const res = await callTool<{ runId: string }>("ft_agent_send", {
      agentId,
      command: agent.command,
      mode,
      cwd: rootPath || "~",
      prompt: fullPrompt,
      ...(sess.sessionId ? { sessionId: sess.sessionId } : {}),
      permissionMode: sess.permissionMode,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(resolvedEffort ? { effort: resolvedEffort } : {}),
      ...(imagePaths.length > 0 ? { imagePaths } : {}),
      ...(extraDirs.length > 0 ? { extraDirs } : {}),
      ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
    });
    sess.activeRunId = res.runId;
    renderPreview();
    startAgentPolling(agentId, res.runId);
  } catch (err) {
    const last = sess.messages[sess.messages.length - 1];
    if (last && last.role === "assistant") {
      last.status = "error";
      last.error = err instanceof Error ? err.message : String(err);
    }
    renderPreview();
  }
}

async function stopActiveAgentTurn(targetAgent?: "claude" | "codex"): Promise<void> {
  const agentId = targetAgent ?? activeChatAgentId;
  const sess = agentSessions[agentId];
  if (!sess.activeRunId) return;
  const rid = sess.activeRunId;
  sess.activeRunId = null;
  if (agentPollTimer !== null) {
    window.clearTimeout(agentPollTimer);
    agentPollTimer = null;
  }
  await callTool("ft_agent_stop", { runId: rid }).catch(() => {});
  const last = sess.messages[sess.messages.length - 1];
  if (last && last.role === "assistant" && last.status === "running") {
    last.status = "stopped";
  }
  showToast("已停止生成");
  renderPreview();
}

function resetAgentSession(targetAgent?: "claude" | "codex"): void {
  const agentId = targetAgent ?? activeChatAgentId;
  const sess = agentSessions[agentId];
  if (sess.activeRunId) {
    void stopActiveAgentTurn(agentId);
  }
  sess.sessionId = undefined;
  sess.title = undefined;
  sess.messages = [];
  sess.draft = "";
  agentHistory[agentId].open = false;
  renderPreview();
  void refreshAgentHistory(agentId, true);
}

// --- Project Discovery & Quick Projects ---
async function refreshDiscoveredProjects(force = false): Promise<void> {
  if (mode === "remote" && (!remoteConnected || !activeRemote)) return;
  const key = currentHostKey();
  if (!force && discoveredForKey === key && discoveredProjects.length > 0) return;

  projectsLoading = true;
  renderTreeHeaderAndFooter();

  try {
    const res = await callTool<{ home: string; projects: ProjectCandidate[] }>(
      "ft_discover_projects",
      {
        mode,
        ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
      }
    );
    if (currentHostKey() === key) {
      discoveredProjects = res.projects || [];
      discoveredForKey = key;
    }
  } catch {
    // non-fatal
  } finally {
    projectsLoading = false;
    renderTreeHeaderAndFooter();
  }
}

async function pinProject(projPath: string, label?: string): Promise<void> {
  const key = currentHostKey();
  const cfg = getHostProjectConfig(key);
  const name = label || projPath.split("/").filter(Boolean).pop() || projPath;
  const exists = cfg.pinned.some((p) => p.path === projPath);
  const pinned = exists
    ? cfg.pinned.filter((p) => p.path !== projPath)
    : [{ label: name, path: projPath }, ...cfg.pinned];
  await persistPatch({ hostProjects: { [key]: { ...cfg, pinned } } });
  showToast(exists ? `已取消固定 ${name}` : `已固定快捷项目 ${name}`);
  renderTreeHeaderAndFooter();
}

async function setDefaultProject(projPath: string): Promise<void> {
  const key = currentHostKey();
  const cfg = getHostProjectConfig(key);
  const isSame = cfg.defaultPath === projPath;
  const name = projPath.split("/").filter(Boolean).pop() || projPath;
  const nextPinned =
    !isSame && !cfg.pinned.some((p) => p.path === projPath)
      ? [{ label: name, path: projPath }, ...cfg.pinned]
      : cfg.pinned;
  await persistPatch({
    hostProjects: {
      [key]: { defaultPath: isSame ? undefined : projPath, pinned: nextPinned },
    },
  });
  showToast(isSame ? "已取消默认项目主目录" : `已设 ${name} 为默认主目录`);
  renderTreeHeaderAndFooter();
}

// --- Core Navigation & Connection ---
function clearPreviewState(): void {
  if (pdfHandle) {
    pdfHandle.destroy();
    pdfHandle = null;
  }
  openTabs = [];
  primaryTabId = null;
  secondaryTabId = null;
  focusedSlot = "primary";
  previewOpen = false;
  treeCollapsed = false;
  previewLoading = false;
  previewError = null;
  previewData = null;
  nbDoc = null;
  activeNbCellIdx = 0;
  nbKernelPopoverOpen = false;
  nbDirty = false;
  nbBatchRunning = false;
  nbRunningCells.clear();
  nbCellTimings.clear();
  stopNbLiveTimer();
  nbEditingMdCells.clear();
  nbImageZoomPct.clear();
  nbImageBaseW.clear();
  nbImageStore.clear();
}

function clearTreeState(): void {
  childrenMap.clear();
  expandedSet.clear();
  loadingSet.clear();
  dirErrorMap.clear();
  dirMtimeMap.clear();
  searchResult = null;
  selectedPath = null;
  clearPreviewState();
  totalRootCount = 0;
  rootTruncated = false;
  parentPath = null;
}

function applyInitPayload(payload: AppInitPayload): void {
  initialized = true;
  if (payload.state) {
    persisted = {
      ...persisted,
      ...payload.state,
      hostProjects: payload.state.hostProjects || {},
      pythonByHost: payload.state.pythonByHost || {},
      agentPrefs: payload.state.agentPrefs || {},
      workspaceSnapshots: payload.state.workspaceSnapshots || {},
    };
    if (persisted.previewDock) previewDock = persisted.previewDock;
    if (persisted.termDock) termDock = persisted.termDock;
    if (persisted.lang && ["zh", "en", "ja", "ko"].includes(persisted.lang)) {
      uiLang = persisted.lang;
    }
    scheduleAutoUpdateCheck();
  }
  sshConfigHosts = payload.sshConfigHosts || [];
  quickRoots = payload.quickRoots || [];
  bannerError = payload.initialError || null;
  bannerInfo = null;

  const targetMode =
    payload.overrideTarget?.mode ?? payload.initialListing?.mode ?? persisted.lastMode;
  mode = targetMode;

  clearTreeState();

  const profiles = allRemoteProfiles();
  if (payload.overrideTarget?.remote) {
    activeRemote = payload.overrideTarget.remote;
    const match = profiles.find((p) => p.host === activeRemote?.host);
    selectedProfileId = match?.id || "";
  } else if (persisted.lastRemoteProfileId) {
    const match = profiles.find((p) => p.id === persisted.lastRemoteProfileId);
    if (match) selectedProfileId = match.id;
  } else if (profiles.length > 0) {
    selectedProfileId = profiles[0].id;
  }

  if (payload.startHome) {
    mode = "remote";
    remoteConnected = false;
    activeRemote = null;
    rootPath = "";
  } else if (mode === "remote") {
    if (payload.initialListing && activeRemote) {
      remoteConnected = true;
      rootPath = payload.initialListing.path;
      parentPath = payload.initialListing.parentPath;
      totalRootCount = payload.initialListing.totalCount;
      rootTruncated = payload.initialListing.truncated;
      childrenMap.set(rootPath, payload.initialListing.entries);
      void refreshDiscoveredProjects();
      void refreshDiscoveredAgents(true);
    } else {
      remoteConnected = false;
      const sel = getSelectedProfile();
      rootPath = persisted.lastRemotePath || sel?.defaultPath || "~";
    }
  } else {
    remoteConnected = false;
    if (payload.initialListing) {
      rootPath = payload.initialListing.path;
      parentPath = payload.initialListing.parentPath;
      totalRootCount = payload.initialListing.totalCount;
      rootTruncated = payload.initialListing.truncated;
      childrenMap.set(rootPath, payload.initialListing.entries);
    } else {
      rootPath = persisted.lastLocalPath || "~";
    }
    void refreshDiscoveredAgents(true);
  }

  hydrateAgentPrefs();
  renderAll(true);
  if (!IS_STANDALONE) {
    void checkDockBackHandoff();
  }
}

async function connectRemote(
  targetOverride?: RemoteTarget,
  initialPath?: string,
  restoreSnap = false
): Promise<void> {
  const selProf = getSelectedProfile();
  const target = targetOverride ?? (selProf ? targetFromProfile(selProf) : activeRemote);
  if (!target) {
    bannerError = "请先选择一个 SSH 主机，或点击 + 添加主机。";
    renderTreeHeaderAndFooter();
    return;
  }

  await saveWorkspaceSnapshotNow();

  if (remoteConnected && activeRemote && activeRemote.host !== target.host) {
    await disconnectRemote(true);
  }

  remoteConnecting = true;
  bannerError = null;
  bannerInfo = null;
  renderTreeHeaderAndFooter();
  renderTree();

  try {
    const testRes = await callTool<{
      ok: boolean;
      home?: string;
      system?: string;
      latencyMs: number;
      error?: string;
    }>("ft_test_ssh", { remote: target });

    if (!testRes.ok) {
      throw new Error(testRes.error || "SSH 连接失败");
    }

    activeRemote = target;
    remoteConnected = true;
    remoteSystemInfo = testRes.system || null;
    discoveredProjects = [];
    discoveredForKey = "";
    pythonEnvs = [];
    pythonEnvsKey = "";
    jupyterServers = [];
    jupyterKernelspecs = [];
    jupyterKey = "";
    selectedJupyterUrl = "";

    const hostCfg = getHostProjectConfig(`ssh:${target.host}`);
    const hasConfiguredDefault = Boolean(hostCfg.defaultPath);
    const pathToOpen =
      initialPath ||
      hostCfg.defaultPath ||
      selProf?.defaultPath ||
      testRes.home ||
      "~";

    showToast(`已连接 ${target.host} (${testRes.latencyMs}ms)`);
    await loadRoot(pathToOpen, true);

    if (!hasConfiguredDefault && !initialPath) {
      activeTreePopover = "projects";
    }
    void refreshDiscoveredProjects(true);
    void refreshDiscoveredAgents(true);
    hydrateAgentPrefs();
    agentHistory.claude.hostKey = "";
    agentHistory.codex.hostKey = "";
    agentHistory.claude.sessions = [];
    agentHistory.codex.sessions = [];
    if (restoreSnap) {
      await restoreWorkspaceSnapshot();
    }
  } catch (err) {
    remoteConnected = false;
    remoteSystemInfo = null;
    bannerError = err instanceof Error ? err.message : String(err);
  } finally {
    remoteConnecting = false;
    renderTreeHeaderAndFooter();
    renderTree();
  }
}

async function disconnectRemote(silent = false): Promise<void> {
  await saveWorkspaceSnapshotNow();
  if (!activeRemote) {
    remoteConnected = false;
    activeTreePopover = "none";
    clearTreeState();
    renderAll(true);
    return;
  }

  const hostLabel = activeRemote.host;
  remoteDisconnecting = true;
  renderTreeHeaderAndFooter();

  try {
    await termManager.closeTabsForHost(hostLabel);
    await callTool("ft_disconnect_ssh", { remote: activeRemote });
  } catch {
    // ignore
  } finally {
    remoteDisconnecting = false;
    remoteConnected = false;
    remoteSystemInfo = null;
    activeTreePopover = "none";
    discoveredProjects = [];
    discoveredForKey = "";
    detectedAgents = [];
    detectedAgentsKey = "";
    clearTreeState();
    const sel = getSelectedProfile();
    rootPath = sel?.defaultPath || "~";
    if (!silent) showToast(`已主动断开 ${hostLabel}`);
    renderAll(true);
  }
}

async function loadRoot(targetPath: string, saveHistory = true): Promise<void> {
  if (mode === "remote" && (!remoteConnected || !activeRemote)) {
    bannerError = "当前未连接远程服务器，请先点击“连接”。";
    renderTreeHeaderAndFooter();
    return;
  }

  rootLoading = true;
  bannerError = null;
  bannerInfo = null;
  searchResult = null;
  renderTreeHeaderAndFooter();
  renderTree();

  try {
    const res = await callTool<ListDirResult>("ft_list_dir", {
      mode,
      path: targetPath || "~",
      showHidden: persisted.showHidden,
      ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
    });

    childrenMap.clear();
    expandedSet.clear();
    loadingSet.clear();
    dirErrorMap.clear();
    dirMtimeMap.clear();
    rootPath = res.path;
    parentPath = res.parentPath;
    totalRootCount = res.totalCount;
    rootTruncated = res.truncated;
    childrenMap.set(rootPath, res.entries || []);

    if (saveHistory) {
      if (mode === "local") {
        const recent = [
          res.path,
          ...persisted.recentLocalPaths.filter((p) => p !== res.path),
        ].slice(0, 8);
        void persistPatch({
          lastMode: "local",
          lastLocalPath: res.path,
          recentLocalPaths: recent,
        });
      } else {
        void persistPatch({
          lastMode: "remote",
          lastRemoteProfileId: selectedProfileId || undefined,
          lastRemotePath: res.path,
        });
      }
    }
  } catch (err) {
    bannerError = err instanceof Error ? err.message : String(err);
  } finally {
    rootLoading = false;
    updateWindowTitle();
    renderInstanceBar();
    renderTreeHeaderAndFooter();
    renderTree();
  }
}

async function toggleExpandDir(dirPath: string, forceReload = false): Promise<void> {
  if (!forceReload && expandedSet.has(dirPath)) {
    expandedSet.delete(dirPath);
    renderTree();
    scheduleSaveWorkspaceSnapshot();
    return;
  }

  expandedSet.add(dirPath);
  if (!forceReload && childrenMap.has(dirPath)) {
    renderTree();
    scheduleSaveWorkspaceSnapshot();
    return;
  }

  loadingSet.add(dirPath);
  dirErrorMap.delete(dirPath);
  renderTree();

  try {
    const res = await callTool<ListDirResult>("ft_list_dir", {
      mode,
      path: dirPath,
      showHidden: persisted.showHidden,
      ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
    });
    childrenMap.set(dirPath, Array.isArray(res.entries) ? res.entries : []);
  } catch (err) {
    dirErrorMap.set(dirPath, err instanceof Error ? err.message : String(err));
  } finally {
    loadingSet.delete(dirPath);
    renderTree();
    scheduleSaveWorkspaceSnapshot();
  }
}

// --- Preview, PDF & Notebook Runner ---
function parseNotebookContent(raw: string): NbDocument {
  const cleaned = raw.replace(/^\uFEFF/, "");
  const parsed = JSON.parse(cleaned) as Partial<NbDocument> & {
    cells?: Array<Record<string, unknown>>;
  };
  const cells: NbCell[] = Array.isArray(parsed.cells)
    ? parsed.cells.map((c) => {
        const src = Array.isArray(c.source)
          ? c.source.map(String).join("")
          : typeof c.source === "string"
          ? c.source
          : "";
        return {
          cell_type:
            c.cell_type === "markdown" || c.cell_type === "raw" ? c.cell_type : "code",
          source: src,
          execution_count: typeof c.execution_count === "number" ? c.execution_count : null,
          outputs: Array.isArray(c.outputs) ? (c.outputs as NotebookOutput[]) : [],
          metadata:
            c.metadata && typeof c.metadata === "object"
              ? (c.metadata as Record<string, unknown>)
              : {},
          id: typeof c.id === "string" ? c.id : undefined,
        };
      })
    : [];
  return {
    cells,
    metadata: parsed.metadata && typeof parsed.metadata === "object" ? parsed.metadata : {},
    nbformat: typeof parsed.nbformat === "number" ? parsed.nbformat : 4,
    nbformat_minor: typeof parsed.nbformat_minor === "number" ? parsed.nbformat_minor : 5,
  };
}

function serializeNotebook(doc: NbDocument): string {
  const out = {
    nbformat: doc.nbformat,
    nbformat_minor: doc.nbformat_minor,
    metadata: doc.metadata,
    cells: doc.cells.map((c) => {
      const lines =
        c.source === ""
          ? []
          : c.source.split("\n").map((l, i, arr) => (i < arr.length - 1 ? l + "\n" : l));
      if (c.cell_type === "code") {
        return {
          cell_type: "code",
          execution_count: c.execution_count ?? null,
          metadata: c.metadata || {},
          outputs: c.outputs || [],
          source: lines,
          ...(c.id ? { id: c.id } : {}),
        };
      }
      return {
        cell_type: c.cell_type,
        metadata: c.metadata || {},
        source: lines,
        ...(c.id ? { id: c.id } : {}),
      };
    }),
  };
  return JSON.stringify(out, null, 2) + "\n";
}

async function loadPythonEnvsForCurrentHost(): Promise<void> {
  const key = `${currentHostKey()}::${rootPath}`;
  if (pythonEnvsKey === key && pythonEnvs.length > 0) return;
  try {
    const res = await callTool<{ envs: PythonEnvInfo[] }>("ft_discover_python", {
      mode,
      cwd: rootPath || "~",
      ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
    });
    pythonEnvs = res.envs || [];
    pythonEnvsKey = key;
    const saved = persisted.pythonByHost[currentHostKey()];
    const merged = getMergedPythonEnvs();
    if (saved) selectedPythonPath = saved;
    else if (merged.length > 0) selectedPythonPath = merged[0].path;
    else selectedPythonPath = "python3";
    if (nbDoc) renderPreview();
  } catch {
    // keep default
  }
}

async function discoverJupyterForCurrentHost(force = false): Promise<void> {
  const key = currentHostKey();
  if (!force && jupyterKey === key && (jupyterServers.length > 0 || jupyterKernelspecs.length > 0)) {
    return;
  }
  jupyterDiscovering = true;
  if (nbDoc) renderPreview();
  try {
    const res = await callTool<JupyterDiscoverResult>("ft_jupyter_discover", {
      mode,
      ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
    });
    if (currentHostKey() !== key) return;
    jupyterServers = res.servers || [];
    jupyterKernelspecs = res.kernelspecs || [];
    jupyterKey = key;
    if (jupyterServers.length > 0 && !selectedJupyterUrl) {
      selectedJupyterUrl = jupyterServers[0].url;
    }
    if (jupyterKernelspecs.length > 0 && !jupyterKernelspecs.some((k) => k.name === selectedKernelName)) {
      selectedKernelName = jupyterKernelspecs[0].name;
    }
    // If no saved python yet and a kernelspec python binary exists, pick it cleanly!
    const saved = persisted.pythonByHost[currentHostKey()];
    if (!saved && selectedPythonPath === "python3") {
      const merged = getMergedPythonEnvs();
      if (merged.length > 0) selectedPythonPath = merged[0].path;
    }
  } catch {
    // non-fatal
  } finally {
    jupyterDiscovering = false;
    if (nbDoc) renderPreview();
  }
}

function resolveSelectedJupyterServer(): JupyterServerInfo | null {
  if (selectedJupyterUrl === "__manual__") {
    const u = manualJupyterUrl.trim();
    if (!u) return null;
    let port = 8888;
    try {
      const parsed = new URL(u);
      port = Number(parsed.port) || (parsed.protocol === "https:" ? 443 : 80);
    } catch {
      return null;
    }
    return { url: u, token: manualJupyterToken.trim(), port, rootDir: "" };
  }
  return jupyterServers.find((s) => s.url === selectedJupyterUrl) || jupyterServers[0] || null;
}

async function openJupyterInBrowser(): Promise<void> {
  const srv = resolveSelectedJupyterServer();
  if (!srv) {
    showToast("请先选择一个运行中的 Jupyter 服务或手动输入 URL");
    return;
  }
  openingTunnel = true;
  renderPreview();
  try {
    const res = await callTool<{ url: string; localPort: number; tunneled: boolean }>(
      "ft_jupyter_open_tunnel",
      {
        mode,
        server: srv,
        notebookPath: previewData?.path,
        ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
      }
    );
    if (IS_STANDALONE) {
      window.open(res.url, "_blank", "noopener,noreferrer");
      showToast(
        res.tunneled
          ? `已建立 SSH 隧道 (localhost:${res.localPort}) 并在浏览器打开 JupyterLab`
          : `已在浏览器打开 JupyterLab`
      );
    } else if (canOpenLinks) {
      await app.openLink({ url: res.url });
      showToast(
        res.tunneled
          ? `已建立 SSH 隧道 (localhost:${res.localPort}) 并在浏览器打开 JupyterLab`
          : "已在浏览器打开 JupyterLab"
      );
    } else {
      await copyText(res.url, `已复制 JupyterLab 地址 (localhost:${res.localPort})`);
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : "打开 Jupyter 隧道失败");
  } finally {
    openingTunnel = false;
    renderPreview();
  }
}

async function openPreview(filePath: string): Promise<void> {
  selectedPath = filePath;
  const targetGroup = activeGroupIdx();
  const existingInGroup = getGroupTabs(targetGroup).find(
    (t) => t.kind === "file" && t.path === filePath
  );

  if (existingInGroup && existingInGroup.fileData) {
    activateWorkbenchTab(existingInGroup.id);
    renderTree();
    return;
  }

  if (pdfHandle) {
    pdfHandle.destroy();
    pdfHandle = null;
  }

  const baseName = filePath.split("/").filter(Boolean).pop() || filePath;
  const existingOther = openTabs.find((t) => t.kind === "file" && t.path === filePath && t.fileData);
  const baseId = `file:${filePath}`;
  const tabId =
    targetGroup === 1 && openTabs.some((t) => t.id === baseId)
      ? openTabs.some((t) => t.id === `${baseId}#g1`)
        ? `${baseId}#g1-${Date.now()}`
        : `${baseId}#g1`
      : baseId;

  let tab = existingInGroup;
  if (!tab) {
    tab = {
      id: tabId,
      kind: "file",
      groupIdx: targetGroup,
      title: baseName,
      path: filePath,
      fileLoading: !existingOther,
      ...(existingOther
        ? {
            fileData: existingOther.fileData,
            nbDoc: existingOther.nbDoc,
            nbDirty: existingOther.nbDirty,
          }
        : {}),
    };
    openTabs.push(tab);
  } else {
    tab.fileLoading = true;
    tab.fileError = undefined;
  }

  previewOpen = true;
  if (targetGroup === 1) {
    secondaryTabId = tab.id;
    focusedSlot = "secondary";
  } else {
    primaryTabId = tab.id;
    focusedSlot = "primary";
  }
  normalizeWorkbenchGroups();

  if (existingOther) {
    syncLegacyFileAliases();
    renderTree();
    syncWorkspaceLayout();
    renderPreview();
    scheduleSaveWorkspaceSnapshot();
    return;
  }

  activeNbCellIdx = 0;
  nbKernelPopoverOpen = false;
  nbBatchRunning = false;
  nbRunningCells.clear();
  nbCellTimings.clear();
  stopNbLiveTimer();
  nbEditingMdCells.clear();
  nbImageZoomPct.clear();
  nbImageBaseW.clear();
  nbImageStore.clear();
  pdfScale = 1.1;

  syncLegacyFileAliases();
  renderTree();
  syncWorkspaceLayout();
  renderPreview();
  scheduleSaveWorkspaceSnapshot();

  try {
    const res = await callTool<FilePreviewResult>("ft_read_file", {
      mode,
      path: filePath,
      ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
    });
    tab.fileData = res;
    tab.title = res.name;
    if (res.isNotebook && res.content) {
      try {
        tab.nbDoc = parseNotebookContent(res.content);
        tab.nbDirty = false;
        const firstCode = tab.nbDoc.cells.findIndex((c) => c.cell_type === "code");
        activeNbCellIdx = firstCode >= 0 ? firstCode : 0;
        const savedPy = persisted.pythonByHost[currentHostKey()];
        const merged = getMergedPythonEnvs();
        selectedPythonPath = savedPy || merged[0]?.path || "python3";
        void loadPythonEnvsForCurrentHost();
        void discoverJupyterForCurrentHost();
      } catch (e) {
        tab.fileError = `解析 .ipynb 失败：${e instanceof Error ? e.message : String(e)}`;
      }
    }
  } catch (err) {
    tab.fileError = err instanceof Error ? err.message : String(err);
  } finally {
    tab.fileLoading = false;
    syncLegacyFileAliases();
    renderPreview();
  }
}

function formatDurationHuman(ms: number): string {
  const n = Math.max(0, ms);
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60_000) return `${(n / 1000).toFixed(n < 10_000 ? 2 : 1)}s`;
  const mins = Math.floor(n / 60_000);
  const secs = ((n % 60_000) / 1000).toFixed(1);
  return `${mins}m ${secs}s`;
}

function formatClockTime(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const pad = (v: number) => String(v).padStart(2, "0");
  const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  if (sameDay) return hms;
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hms}`;
}

function getCellTiming(cell: NbCell, idx: number): NbCellTiming | undefined {
  const mem = nbCellTimings.get(idx);
  if (mem) return mem;
  const ex = cell.metadata?.execution as Record<string, unknown> | undefined;
  if (!ex || typeof ex !== "object") return undefined;
  let startedAtMs =
    typeof ex.ft_started_at_ms === "number" ? ex.ft_started_at_ms : NaN;
  let finishedAtMs =
    typeof ex.ft_finished_at_ms === "number" ? ex.ft_finished_at_ms : NaN;
  if (Number.isNaN(startedAtMs) && typeof ex["iopub.execute_input"] === "string") {
    startedAtMs = Date.parse(ex["iopub.execute_input"]);
  }
  if (Number.isNaN(finishedAtMs)) {
    const endIso =
      (typeof ex["shell.execute_reply"] === "string" && ex["shell.execute_reply"]) ||
      (typeof ex["iopub.status.idle"] === "string" && ex["iopub.status.idle"]) ||
      "";
    if (endIso) finishedAtMs = Date.parse(endIso);
  }
  const durationMs =
    typeof ex.ft_duration_ms === "number"
      ? ex.ft_duration_ms
      : !Number.isNaN(startedAtMs) && !Number.isNaN(finishedAtMs) && finishedAtMs >= startedAtMs
      ? finishedAtMs - startedAtMs
      : undefined;
  if (Number.isNaN(startedAtMs) && durationMs === undefined) return undefined;
  const hasError = (cell.outputs || []).some((o) => o.output_type === "error");
  return {
    startedAtMs: Number.isNaN(startedAtMs) ? (finishedAtMs || Date.now()) : startedAtMs,
    finishedAtMs: Number.isNaN(finishedAtMs) ? undefined : finishedAtMs,
    durationMs,
    hasError,
  };
}

function stopNbLiveTimer(): void {
  if (nbLiveTimer !== null) {
    window.clearInterval(nbLiveTimer);
    nbLiveTimer = null;
  }
}

function ensureNbLiveTimer(): void {
  if (nbLiveTimer !== null) return;
  nbLiveTimer = window.setInterval(() => {
    if (nbRunningCells.size === 0) {
      stopNbLiveTimer();
      return;
    }
    const now = Date.now();
    for (const idx of nbRunningCells) {
      const t = nbCellTimings.get(idx);
      if (!t) continue;
      const elapsed = formatDurationHuman(now - t.startedAtMs);
      document
        .querySelectorAll<HTMLElement>(`[data-nb-live-dur="${idx}"]`)
        .forEach((el) => {
          el.textContent = elapsed;
        });
    }
  }, 150);
}

async function runSingleNotebookCell(cellIdx: number): Promise<void> {
  if (!nbDoc || !previewData) return;
  const cell = nbDoc.cells[cellIdx];
  if (!cell || cell.cell_type !== "code") return;

  const startedAtMs = Date.now();
  activeNbCellIdx = cellIdx;
  nbRunningCells.add(cellIdx);
  nbCellTimings.set(cellIdx, { startedAtMs });
  ensureNbLiveTimer();
  renderPreview();

  try {
    let res: NotebookRunResult;
    if (nbEngine === "jupyter") {
      const srv = resolveSelectedJupyterServer();
      if (!srv) {
        throw new Error("未选择运行中的 Jupyter Server，请点上方内核胶囊切换为“内置 Python”或填写 Jupyter URL。");
      }
      res = await callTool<NotebookRunResult>("ft_jupyter_run_cell", {
        mode,
        serverUrl: srv.url,
        token: srv.token,
        rootDir: srv.rootDir,
        notebookPath: previewData.path,
        kernelName: selectedKernelName || "python3",
        code: cell.source,
        ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
      });
    } else {
      res = await callTool<NotebookRunResult>("ft_nb_run_cell", {
        mode,
        notebookPath: previewData.path,
        code: cell.source,
        pythonPath: selectedPythonPath || "python3",
        ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
      });
    }
    const finishedAtMs = Date.now();
    const durationMs =
      typeof res.durationMs === "number" && res.durationMs >= 0
        ? res.durationMs
        : Math.max(0, finishedAtMs - startedAtMs);
    const hasError = (res.outputs || []).some((o) => o.output_type === "error");

    cell.execution_count = res.executionCount;
    cell.outputs = res.outputs || [];
    cell.metadata = {
      ...(cell.metadata || {}),
      execution: {
        ...((cell.metadata?.execution as Record<string, unknown> | undefined) || {}),
        "iopub.execute_input": new Date(startedAtMs).toISOString(),
        "shell.execute_reply": new Date(finishedAtMs).toISOString(),
        ft_started_at_ms: startedAtMs,
        ft_finished_at_ms: finishedAtMs,
        ft_duration_ms: durationMs,
      },
    };
    nbCellTimings.set(cellIdx, { startedAtMs, finishedAtMs, durationMs, hasError });
    nbDirty = true;
    const ft = getActiveFileTab();
    if (ft) ft.nbDirty = true;
  } catch (err) {
    const finishedAtMs = Date.now();
    const durationMs = Math.max(0, finishedAtMs - startedAtMs);
    nbCellTimings.set(cellIdx, { startedAtMs, finishedAtMs, durationMs, hasError: true });
    cell.outputs = [
      {
        output_type: "error",
        ename: "ExecutionError",
        evalue: err instanceof Error ? err.message : String(err),
        traceback: [err instanceof Error ? err.message : String(err)],
      },
    ];
  } finally {
    nbRunningCells.delete(cellIdx);
    if (nbRunningCells.size === 0) stopNbLiveTimer();
    renderPreview();
  }
}

async function runCellRange(startIdx: number, endIdxInclusive: number): Promise<void> {
  if (!nbDoc || nbBatchRunning) return;
  nbBatchRunning = true;
  renderPreview();
  try {
    const start = Math.max(0, startIdx);
    const end = Math.min(nbDoc.cells.length - 1, endIdxInclusive);
    for (let i = start; i <= end; i++) {
      if (!nbBatchRunning) break;
      if (nbDoc.cells[i]?.cell_type === "code") {
        await runSingleNotebookCell(i);
      }
    }
  } finally {
    nbBatchRunning = false;
    renderPreview();
  }
}

async function restartNotebookKernel(): Promise<void> {
  if (!previewData) return;
  nbBatchRunning = false;
  if (nbEngine === "jupyter") {
    const srv = resolveSelectedJupyterServer();
    if (!srv) {
      showToast("未选择 Jupyter Server");
      return;
    }
    try {
      await callTool("ft_jupyter_restart", {
        mode,
        serverUrl: srv.url,
        token: srv.token,
        rootDir: srv.rootDir,
        notebookPath: previewData.path,
        kernelName: selectedKernelName || "python3",
        ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
      });
      showToast("服务器 Jupyter 内核已重启");
    } catch (err) {
      showToast(`重启失败：${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    await callTool("ft_nb_restart", {
      mode,
      notebookPath: previewData.path,
      host: mode === "remote" ? activeRemote?.host : undefined,
    }).catch(() => {});
    showToast("内置 Python 内核已重启");
  }
  if (nbDoc) {
    for (const c of nbDoc.cells) {
      if (c.cell_type === "code") c.execution_count = null;
    }
  }
  nbCellTimings.clear();
  stopNbLiveTimer();
  renderPreview();
}

async function saveNotebookFile(): Promise<void> {
  if (!nbDoc || !previewData || nbSaving) return;
  nbSaving = true;
  renderPreview();
  try {
    const serialized = serializeNotebook(nbDoc);
    await callTool("ft_write_file", {
      mode,
      path: previewData.path,
      content: serialized,
      ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
    });
    previewData.content = serialized;
    previewData.mtimeMs = Date.now();
    previewData.size = new TextEncoder().encode(serialized).length;
    nbDirty = false;
    const ft = getActiveFileTab();
    if (ft) {
      ft.nbDirty = false;
      if (ft.fileData) {
        ft.fileData.mtimeMs = previewData.mtimeMs;
        ft.fileData.size = previewData.size;
      }
    }
    showToast(`已保存 ${previewData.name}`);
  } catch (err) {
    showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    nbSaving = false;
    renderPreview();
  }
}

// --- Terminal Actions ---
async function openTerminalAt(targetDir?: string): Promise<void> {
  if (mode === "remote" && (!remoteConnected || !activeRemote)) {
    showToast("请先连接远程 SSH 服务器后再打开远程终端");
    return;
  }
  const cwd = targetDir || rootPath || "~";
  termDrawerOpen = true;
  syncDrawerVisibility();
  try {
    await termManager.openNewTab({
      mode,
      cwd,
      remote: mode === "remote" && activeRemote ? activeRemote : undefined,
    });
  } catch (err) {
    showToast(err instanceof Error ? err.message : "打开终端失败");
    if (termManager.getTabs().length === 0) {
      termDrawerOpen = false;
      syncDrawerVisibility();
    }
  }
}

function toggleTerminalDrawer(): void {
  if (termDrawerOpen) {
    termDrawerOpen = false;
    syncDrawerVisibility();
    renderTreeHeaderAndFooter();
    return;
  }
  if (termManager.getTabs().length > 0) {
    termDrawerOpen = true;
    syncDrawerVisibility();
    renderTreeHeaderAndFooter();
    requestAnimationFrame(() => termManager.fitActive());
  } else {
    void openTerminalAt(rootPath);
  }
}

function cdActiveTerminalToCurrentRoot(): void {
  if (!rootPath) return;
  const quoted = `'${rootPath.replace(/'/g, "'\\''")}'`;
  termManager.sendToActive(`cd ${quoted}\r`);
  showToast(`已切换到 ${rootPath}`);
}

// --- Native Actions ---
async function openInAntigravityTab(localFilePath: string): Promise<void> {
  try {
    const result = await app.request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri: toFileUri(localFilePath) },
      },
      z.object({ isError: z.boolean().optional() }).passthrough()
    );
    if (result?.isError) {
      showToast("当前视图不支持独立标签页，已打开内置预览");
      void openPreview(localFilePath);
    } else {
      showToast("已在 Antigravity 侧栏标签页打开");
    }
  } catch {
    showToast("已在内置预览打开");
    void openPreview(localFilePath);
  }
}

async function attachFileToChat(filePath: string, name: string): Promise<void> {
  if (!canAttachContext) return;
  try {
    let data = previewData && previewData.path === filePath ? previewData : null;
    if (!data) {
      data = await callTool<FilePreviewResult>("ft_read_file", {
        mode,
        path: filePath,
        maxBytes: 80 * 1024,
        ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
      });
    }

    const prefix =
      mode === "remote" && activeRemote
        ? `Remote SSH file (${activeRemote.host}:${data.path})`
        : `Local file (${data.path})`;

    const body = data.isBinary
      ? `${prefix}\n[Binary file, ${formatSize(data.size)}]`
      : `${prefix}${data.truncated ? " [truncated]" : ""}:\n\`\`\`${data.language || ""}\n${
          data.content || ""
        }\n\`\`\``;

    await app.updateModelContext({
      content: [
        {
          type: "text",
          text: body,
          _meta: {
            "com.google.antigravity/ui": {
              label: mode === "remote" && activeRemote ? `${activeRemote.host}:${name}` : name,
            },
          },
        },
      ],
    });
    showToast(`已附加 ${name} 到下一条对话`);
  } catch (err) {
    showToast(err instanceof Error ? err.message : "附加文件失败");
  }
}

async function runDeepSearch(): Promise<void> {
  const q = filterText.trim();
  if (!q) {
    searchResult = null;
    renderTree();
    return;
  }
  if (mode === "remote" && (!remoteConnected || !activeRemote)) {
    bannerError = "请先连接远程服务器后再搜索。";
    renderTreeHeaderAndFooter();
    return;
  }

  searching = true;
  bannerError = null;
  renderTreeHeaderAndFooter();
  renderTree();

  try {
    searchResult = await callTool<SearchTreeResult>("ft_search_tree", {
      mode,
      rootPath: rootPath || "~",
      query: q,
      showHidden: persisted.showHidden,
      ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
    });
  } catch (err) {
    bannerError = err instanceof Error ? err.message : String(err);
  } finally {
    searching = false;
    renderTreeHeaderAndFooter();
    renderTree();
  }
}

function isCurrentBookmarked(): Bookmark | undefined {
  return persisted.bookmarks.find(
    (b) =>
      b.mode === mode &&
      b.path === rootPath &&
      (mode === "local" || b.remote?.host === activeRemote?.host)
  );
}

async function toggleBookmark(): Promise<void> {
  if (!rootPath) return;
  if (mode === "remote" && (!remoteConnected || !activeRemote)) {
    showToast("请先连接后再收藏远程目录");
    return;
  }
  const existing = isCurrentBookmarked();
  let next: Bookmark[];
  if (existing) {
    next = persisted.bookmarks.filter((b) => b.id !== existing.id);
    showToast("已取消收藏");
  } else {
    const baseName = rootPath.split("/").filter(Boolean).pop() || rootPath;
    const label =
      mode === "remote" && activeRemote ? `${activeRemote.host}:${baseName}` : baseName;
    const bm: Bookmark = {
      id: `bm-${Date.now()}`,
      label,
      mode,
      path: rootPath,
      remote: mode === "remote" && activeRemote ? { ...activeRemote } : undefined,
    };
    next = [bm, ...persisted.bookmarks];
    showToast(`已收藏 ${label}`);
  }
  await persistPatch({ bookmarks: next });
  renderTreeHeaderAndFooter();
  renderTree();
}

async function removeBookmark(id: string): Promise<void> {
  const next = persisted.bookmarks.filter((b) => b.id !== id);
  await persistPatch({ bookmarks: next });
  showToast("已取消收藏");
  renderTreeHeaderAndFooter();
  renderTree();
}

async function removeHostPinnedProject(hostKey: string, projPath: string): Promise<void> {
  const cfg = persisted.hostProjects[hostKey];
  if (!cfg) return;
  const nextPinned = cfg.pinned.filter((p) => p.path !== projPath);
  const nextDefault = cfg.defaultPath === projPath ? undefined : cfg.defaultPath;
  await persistPatch({
    hostProjects: { [hostKey]: { defaultPath: nextDefault, pinned: nextPinned } },
  });
  showToast("已取消快捷固定");
  renderTreeHeaderAndFooter();
  renderTree();
}

async function openHostPinnedProject(hostKey: string, projPath: string): Promise<void> {
  await saveWorkspaceSnapshotNow();
  activeTreePopover = "none";
  if (hostKey.startsWith("ssh:")) {
    const host = hostKey.slice(4);
    mode = "remote";
    const prof = allRemoteProfiles().find((p) => p.host === host);
    selectedProfileId = prof?.id || "";
    const target: RemoteTarget = prof ? targetFromProfile(prof) : { host };
    if (remoteConnected && activeRemote?.host === host) {
      await loadRoot(projPath, true);
      await restoreWorkspaceSnapshot();
    } else {
      await connectRemote(target, projPath, true);
    }
  } else {
    mode = "local";
    await loadRoot(projPath, true);
    await restoreWorkspaceSnapshot();
  }
}

async function openBookmark(bm: Bookmark): Promise<void> {
  await saveWorkspaceSnapshotNow();
  activeTreePopover = "none";
  mode = bm.mode;
  if (bm.mode === "remote" && bm.remote) {
    const match = allRemoteProfiles().find((p) => p.host === bm.remote?.host);
    selectedProfileId = match?.id || "";
    if (remoteConnected && activeRemote?.host === bm.remote.host) {
      await loadRoot(bm.path, true);
      await restoreWorkspaceSnapshot();
    } else {
      await connectRemote({ ...bm.remote }, bm.path, true);
    }
  } else {
    await loadRoot(bm.path, true);
    await restoreWorkspaceSnapshot();
  }
}

async function switchMode(nextMode: SourceMode): Promise<void> {
  if (mode === nextMode) return;
  await saveWorkspaceSnapshotNow();
  mode = nextMode;
  searchResult = null;
  filterText = "";
  bannerError = null;
  bannerInfo = null;
  activeTreePopover = "none";
  clearPreviewState();

  if (mode === "local") {
    void persistPatch({ lastMode: "local" });
    hydrateAgentPrefs();
    await loadRoot(persisted.lastLocalPath || "~", false);
    void refreshDiscoveredAgents(true);
    renderPreview();
  } else {
    void persistPatch({ lastMode: "remote" });
    hydrateAgentPrefs();
    const profiles = allRemoteProfiles();
    if (!selectedProfileId && profiles.length > 0) {
      const picked =
        profiles.find((p) => p.id === persisted.lastRemoteProfileId) || profiles[0];
      selectedProfileId = picked.id;
    }
    if (remoteConnected && activeRemote) {
      await loadRoot(persisted.lastRemotePath || "~", false);
      void refreshDiscoveredAgents(true);
      renderPreview();
    } else {
      detectedAgents = [];
      detectedAgentsKey = "";
      clearTreeState();
      const sel = getSelectedProfile();
      rootPath = persisted.lastRemotePath || sel?.defaultPath || "~";
      if (profiles.length === 0) activeTreePopover = "ssh-form";
      renderAll(true);
    }
  }
}

async function onProfileSelectChange(profileId: string): Promise<void> {
  const prevConnectedHost = remoteConnected ? activeRemote?.host : null;
  selectedProfileId = profileId;
  const prof = getSelectedProfile();
  if (prof) {
    void persistPatch({ lastRemoteProfileId: prof.id });
    if (prevConnectedHost && prevConnectedHost !== prof.host) {
      await disconnectRemote(true);
      showToast(`已断开 ${prevConnectedHost}，点击“连”进入 ${prof.label}`);
    }
    const cfg = getHostProjectConfig(`ssh:${prof.host}`);
    rootPath = cfg.defaultPath || prof.defaultPath || "~";
  }
  renderTreeHeaderAndFooter();
}

async function testDraftSsh(): Promise<void> {
  if (!sshDraft.host.trim()) {
    sshTestStatus = { ok: false, msg: "请填写主机名或 IP。" };
    renderTreeHeaderAndFooter();
    return;
  }
  sshFormTesting = true;
  sshTestStatus = null;
  renderTreeHeaderAndFooter();

  const remote: RemoteTarget = {
    host: sshDraft.host.trim(),
    user: sshDraft.user.trim() || undefined,
    port: sshDraft.port.trim() ? Number(sshDraft.port.trim()) : undefined,
    identityFile: sshDraft.identityFile.trim() || undefined,
  };

  try {
    const res = await callTool<{
      ok: boolean;
      home?: string;
      system?: string;
      latencyMs: number;
      error?: string;
    }>("ft_test_ssh", { remote });
    if (res.ok) {
      sshTestStatus = {
        ok: true,
        msg: `连通正常 (${res.latencyMs}ms · ${res.system || "remote"})`,
      };
      if ((!sshDraft.defaultPath || sshDraft.defaultPath === "~") && res.home) {
        sshDraft.defaultPath = res.home;
      }
      await callTool("ft_disconnect_ssh", { remote }).catch(() => {});
    } else {
      sshTestStatus = { ok: false, msg: res.error || "连接失败" };
    }
  } catch (err) {
    sshTestStatus = {
      ok: false,
      msg: err instanceof Error ? err.message : String(err),
    };
  } finally {
    sshFormTesting = false;
    renderTreeHeaderAndFooter();
  }
}

async function saveDraftSsh(connectImmediately: boolean): Promise<void> {
  const host = sshDraft.host.trim();
  if (!host) {
    sshTestStatus = { ok: false, msg: "请填写主机名或 IP。" };
    renderTreeHeaderAndFooter();
    return;
  }
  const portNum = sshDraft.port.trim() ? Number(sshDraft.port.trim()) : undefined;
  if (portNum !== undefined && (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535)) {
    sshTestStatus = { ok: false, msg: "端口号必须在 1–65535 之间。" };
    renderTreeHeaderAndFooter();
    return;
  }

  const profile: RemoteProfile = {
    id: `custom:${Date.now()}`,
    label:
      sshDraft.label.trim() ||
      (sshDraft.user.trim() ? `${sshDraft.user.trim()}@${host}` : host),
    host,
    user: sshDraft.user.trim() || undefined,
    port: portNum,
    identityFile: sshDraft.identityFile.trim() || undefined,
    defaultPath: sshDraft.defaultPath.trim() || "~",
    fromSshConfig: false,
  };

  const nextProfiles = [profile, ...persisted.remoteProfiles];
  await persistPatch({ remoteProfiles: nextProfiles, lastRemoteProfileId: profile.id });

  selectedProfileId = profile.id;
  activeTreePopover = "none";
  sshTestStatus = null;
  sshDraft = { label: "", host: "", user: "", port: "", identityFile: "", defaultPath: "~" };

  if (connectImmediately) {
    await connectRemote(
      targetFromProfile(profile),
      profile.defaultPath === "~" ? undefined : profile.defaultPath
    );
  } else {
    rootPath = profile.defaultPath;
    showToast(`已保存主机 ${profile.label}`);
    renderTreeHeaderAndFooter();
  }
}

async function deleteSelectedCustomProfile(): Promise<void> {
  const prof = persisted.remoteProfiles.find((p) => p.id === selectedProfileId);
  if (!prof) return;
  if (remoteConnected && activeRemote?.host === prof.host) {
    await disconnectRemote(true);
  }
  const nextProfiles = persisted.remoteProfiles.filter((p) => p.id !== prof.id);
  await persistPatch({ remoteProfiles: nextProfiles });
  selectedProfileId = "";
  activeRemote = null;
  showToast(`已删除主机 ${prof.label}`);
  renderTreeHeaderAndFooter();
}

// --- Persistent Shell (IDE-style: Tree column owns tree header; Preview spans 100% height!) ---
function mountShell(): void {
  const rootEl = document.getElementById("root");
  if (!rootEl) return;
  rootEl.innerHTML = `
    <div id="ft-instance-bar" class="ft-instance-bar"></div>
    <div id="ft-main-stage" class="main-stage term-dock-bottom">
      <div id="ft-detached-view" class="ft-detached-view"></div>
      <div id="ft-workspace" class="workspace preview-dock-right">
        <div id="ft-tree-col" class="tree-col">
          <div id="ft-tree-header" class="tree-header-slot"></div>
          <div id="ft-tree-pane" class="tree-pane"></div>
        </div>
        <div id="ft-split-handle" class="split-handle" title="拖动调整文件树与预览区域大小"></div>
        <div id="ft-preview-pane" class="preview-pane"></div>
      </div>
      <div id="ft-term-handle" class="term-resize-handle" title="拖动调整终端区域大小"></div>
      <div id="ft-term-drawer" class="term-drawer">
        <div id="ft-term-header" class="term-header"></div>
        <div id="ft-term-stage" class="term-stage"></div>
      </div>
      <div id="ft-dock-overlay" class="dock-overlay">
        <div class="dock-zone dock-zone-top" data-dock-target="top">停靠到顶部</div>
        <div class="dock-zone dock-zone-bottom" data-dock-target="bottom">停靠到底部</div>
        <div class="dock-zone dock-zone-left" data-dock-target="left">停靠到左侧</div>
        <div class="dock-zone dock-zone-right" data-dock-target="right">停靠到右侧</div>
      </div>
    </div>
    <div id="ft-footer" class="status-footer"></div>
    <div id="ft-toast" class="toast"></div>
    <div id="ft-ctx-menu" class="ft-ctx-menu" role="menu"></div>
    <div id="ft-dock-pad" class="ft-dock-pad" role="menu"></div>
    <div id="ft-info-modal" class="ft-info-backdrop" role="dialog" aria-modal="true"></div>
    <div id="ft-rename-modal" class="ft-info-backdrop" role="dialog" aria-modal="true"></div>
    <div id="ft-archive-modal" class="ft-info-backdrop" role="dialog" aria-modal="true"></div>
    <div id="ft-update-modal" class="ft-info-backdrop" role="dialog" aria-modal="true"></div>
    <div id="ft-img-lightbox" class="ft-img-lightbox" role="dialog" aria-modal="true"></div>
    <input id="ft-agent-file-input" type="file" multiple style="display:none" />
  `;
  const stage = document.getElementById("ft-term-stage");
  if (stage) termManager.mountStage(stage);
}

function setPreviewDock(pos: DockPosition): void {
  previewDock = pos;
  void persistPatch({ previewDock: pos });
  syncWorkspaceLayout();
  renderPreview();
  if (termDrawerOpen) requestAnimationFrame(() => termManager.fitActive());
}

function setTermDock(pos: TermDockPosition): void {
  termDock = pos;
  void persistPatch({ termDock: pos });
  syncDrawerVisibility();
  renderTerminalHeader();
  requestAnimationFrame(() => termManager.fitActive());
}

function syncWorkspaceLayout(): void {
  const ws = document.getElementById("ft-workspace");
  const treeCol = document.getElementById("ft-tree-col");
  const handleEl = document.getElementById("ft-split-handle");
  const previewEl = document.getElementById("ft-preview-pane");
  if (!ws || !treeCol || !handleEl || !previewEl) return;

  ws.classList.remove(
    "preview-dock-right",
    "preview-dock-left",
    "preview-dock-top",
    "preview-dock-bottom"
  );
  ws.classList.add(`preview-dock-${previewDock}`);

  const actuallyCollapsed = treeCollapsed && previewOpen;
  ws.classList.toggle("tree-collapsed", actuallyCollapsed);
  treeCol.classList.toggle("collapsed", actuallyCollapsed);

  const isHorizontal = previewDock === "right" || previewDock === "left";
  handleEl.classList.toggle("open", previewOpen && !actuallyCollapsed);
  handleEl.classList.toggle("axis-h", isHorizontal);
  handleEl.classList.toggle("axis-v", !isHorizontal);

  previewEl.classList.toggle("open", previewOpen);
  if (previewOpen && !actuallyCollapsed) {
    if (isHorizontal) {
      previewEl.style.width = `${previewSizePct}%`;
      previewEl.style.height = "";
    } else {
      previewEl.style.height = `${previewSizePct}%`;
      previewEl.style.width = "";
    }
  } else {
    previewEl.style.width = "";
    previewEl.style.height = "";
  }
}

function syncDrawerVisibility(): void {
  const mainStage = document.getElementById("ft-main-stage");
  const handle = document.getElementById("ft-term-handle");
  const drawer = document.getElementById("ft-term-drawer");
  if (!mainStage || !handle || !drawer) return;

  mainStage.classList.remove("term-dock-bottom", "term-dock-top", "term-dock-right");
  mainStage.classList.add(`term-dock-${termDock}`);

  const isHorizontal = termDock === "right";
  handle.classList.toggle("open", termDrawerOpen);
  handle.classList.toggle("axis-h", isHorizontal);
  handle.classList.toggle("axis-v", !isHorizontal);

  drawer.classList.toggle("open", termDrawerOpen);
  if (termDrawerOpen) {
    if (isHorizontal) {
      drawer.style.width = `${termDrawerSizePx}px`;
      drawer.style.height = "";
    } else {
      drawer.style.height = `${termDrawerSizePx}px`;
      drawer.style.width = "";
    }
    requestAnimationFrame(() => termManager.fitActive());
  } else {
    drawer.style.width = "";
    drawer.style.height = "";
  }
}

// --- Tree Column Header (Ultra-Compact 3 Rows!) ---
function renderTreePopoverContent(): string {
  if (activeTreePopover === "ssh-form") {
    return `
      <div class="drawer-popover">
        <div class="popover-head">
          <span>添加 SSH 主机</span>
          <button class="icon-btn" data-action="close-popover">${ICONS.close}</button>
        </div>
        <div class="ssh-form">
          <label class="full">
            主机 / IP / ~/.ssh/config 别名 *
            <input id="ssh-host" class="text-input" placeholder="gpu-server 或 10.0.0.10" value="${escapeHtml(
              sshDraft.host
            )}" />
          </label>
          <label>
            用户名（可选）
            <input id="ssh-user" class="text-input" placeholder="ubuntu" value="${escapeHtml(
              sshDraft.user
            )}" />
          </label>
          <label>
            端口（可选）
            <input id="ssh-port" class="text-input" placeholder="22" value="${escapeHtml(
              sshDraft.port
            )}" />
          </label>
          <label>
            显示名称
            <input id="ssh-label" class="text-input" placeholder="GPU 服务器" value="${escapeHtml(
              sshDraft.label
            )}" />
          </label>
          <label>
            初始路径
            <input id="ssh-path" class="text-input" placeholder="~" value="${escapeHtml(
              sshDraft.defaultPath
            )}" />
          </label>
          <label class="full">
            私钥路径（可选）
            <input id="ssh-key" class="text-input" placeholder="~/.ssh/id_ed25519" value="${escapeHtml(
              sshDraft.identityFile
            )}" />
          </label>
          ${
            sshTestStatus
              ? `<div class="full ssh-status ${sshTestStatus.ok ? "ok" : "err"}">${escapeHtml(
                  sshTestStatus.msg
                )}</div>`
              : ""
          }
          <div class="ssh-form-actions">
            <button class="btn btn-xs" data-action="test-ssh" ${
              sshFormTesting ? "disabled" : ""
            }>${sshFormTesting ? "测试中…" : "测试"}</button>
            <div style="display:flex;gap:4px">
              <button class="btn btn-xs" data-action="save-ssh-only">仅保存</button>
              <button class="btn btn-xs btn-primary" data-action="save-ssh-connect">保存并连接</button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  if (activeTreePopover === "projects" && (mode === "local" || remoteConnected)) {
    const cfg = getHostProjectConfig();
    const pinnedPaths = new Set(cfg.pinned.map((p) => p.path));
    const merged: Array<{
      name: string;
      path: string;
      markers: string[];
      pinned: boolean;
      isDefault: boolean;
    }> = [];
    for (const pin of cfg.pinned) {
      const det = discoveredProjects.find((d) => d.path === pin.path);
      merged.push({
        name: pin.label,
        path: pin.path,
        markers: det?.markers || [],
        pinned: true,
        isDefault: cfg.defaultPath === pin.path,
      });
    }
    for (const det of discoveredProjects) {
      if (pinnedPaths.has(det.path)) continue;
      merged.push({
        name: det.name,
        path: det.path,
        markers: det.markers,
        pinned: false,
        isDefault: cfg.defaultPath === det.path,
      });
    }

    return `
      <div class="drawer-popover">
        <div class="popover-head">
          <span>${mode === "remote" && activeRemote ? escapeHtml(activeRemote.host) : "本地"} 项目目录${
      projectsLoading ? "…" : ` (${merged.length})`
    }</span>
          <div style="display:flex;gap:3px">
            ${
              rootPath
                ? `<button class="btn btn-xs" data-action="pin-current-project">固定当前</button>
                   <button class="btn btn-xs" data-action="default-current-project">设默认</button>`
                : ""
            }
            <button class="icon-btn" data-action="rescan-projects" title="重新扫描">${ICONS.refresh}</button>
            <button class="icon-btn" data-action="close-popover">${ICONS.close}</button>
          </div>
        </div>
        ${
          projectsLoading && merged.length === 0
            ? `<div class="tree-empty" style="padding:8px"><span class="spinner" style="display:inline-block;margin-right:5px;vertical-align:middle"></span>扫描项目目录中…</div>`
            : merged.length === 0
            ? `<div class="tree-empty" style="padding:8px">未扫描到项目，可进入目录后点击“固定当前”。</div>`
            : `<div class="project-list">${merged
                .map(
                  (p) => `
              <div class="project-item" data-action="open-project" data-path="${escapeHtml(p.path)}">
                <div class="project-info">
                  <div class="project-name">
                    <span>${escapeHtml(p.name)}</span>
                    ${p.isDefault ? `<span class="marker-tag default-tag">默认</span>` : ""}
                    ${p.markers.slice(0, 2).map((m) => `<span class="marker-tag">${escapeHtml(m)}</span>`).join("")}
                  </div>
                  <div class="project-path" title="${escapeHtml(p.path)}">${escapeHtml(p.path)}</div>
                </div>
                <div style="display:flex;gap:2px;flex-shrink:0">
                  <button class="btn btn-xs" data-action="set-default-project" data-path="${escapeHtml(p.path)}">${
                    p.isDefault ? "取消默认" : "默认"
                  }</button>
                  <button class="icon-btn ${p.pinned ? "active" : ""}" data-action="pin-project" data-path="${escapeHtml(
                    p.path
                  )}" data-label="${escapeHtml(p.name)}">${p.pinned ? ICONS.starFilled : ICONS.star}</button>
                </div>
              </div>
            `
                )
                .join("")}</div>`
        }
      </div>
    `;
  }

  if (activeTreePopover === "bookmarks") {
    const bookmarked = Boolean(isCurrentBookmarked());
    const hostCfg = getHostProjectConfig();
    const chips: string[] = [];
    if (mode === "local" || remoteConnected) {
      for (const pin of hostCfg.pinned) {
        chips.push(
          `<button class="chip bookmark" data-action="open-project" data-path="${escapeHtml(
            pin.path
          )}" title="${escapeHtml(pin.path)}">${hostCfg.defaultPath === pin.path ? "⌂ " : "▸ "}${escapeHtml(
            pin.label
          )}</button>`
        );
      }
    }
    for (const bm of persisted.bookmarks) {
      chips.push(
        `<button class="chip bookmark" data-action="open-bookmark" data-id="${escapeHtml(
          bm.id
        )}" title="${escapeHtml(
          bm.mode === "remote" ? `${bm.remote?.host}:${bm.path}` : bm.path
        )}">★ ${escapeHtml(bm.label)}<span class="chip-del" data-action="del-bookmark" data-id="${escapeHtml(
          bm.id
        )}">×</span></button>`
      );
    }
    if (mode === "local") {
      for (const qr of quickRoots) {
        chips.push(
          `<button class="chip" data-action="quick-root" data-path="${escapeHtml(
            qr.path
          )}">${escapeHtml(qr.label)}</button>`
        );
      }
    }

    return `
      <div class="drawer-popover">
        <div class="popover-head">
          <span>收藏与快捷目录</span>
          <div style="display:flex;gap:3px">
            <button class="btn btn-xs" data-action="toggle-bookmark">${
              bookmarked ? "取消收藏当前" : "★ 收藏当前目录"
            }</button>
            <button class="icon-btn" data-action="close-popover">${ICONS.close}</button>
          </div>
        </div>
        <div class="chips-wrap">${
          chips.join("") || `<span style="color:var(--fg-3);font-size:11px">暂无收藏</span>`
        }</div>
      </div>
    `;
  }

  return "";
}

function renderTreeHeaderAndFooter(): void {
  const headerSlot = document.getElementById("ft-tree-header");
  const footer = document.getElementById("ft-footer");
  if (!headerSlot || !footer) return;

  const activeEl = document.activeElement as HTMLInputElement | null;
  const activeId = activeEl && headerSlot.contains(activeEl) ? activeEl.id : "";
  const selStart = activeId ? activeEl?.selectionStart ?? null : null;
  const selEnd = activeId ? activeEl?.selectionEnd ?? null : null;

  const profiles = allRemoteProfiles();
  const selProfile = getSelectedProfile();
  const bookmarked = Boolean(isCurrentBookmarked());
  const termCount = termManager.getTabs().length;

  headerSlot.innerHTML = `
    <div class="compact-row">
      <div class="mode-switch">
        <button class="mode-btn ${mode === "local" ? "active" : ""}" data-action="mode-local">${escapeHtml(tr("local"))}</button>
        <button class="mode-btn ${mode === "remote" ? "active" : ""}" data-action="mode-remote">${escapeHtml(tr("ssh"))}</button>
      </div>
      ${
        mode === "remote"
          ? `
        <span class="conn-dot ${
          remoteConnected ? "connected" : remoteConnecting ? "connecting" : ""
        }" title="${
              remoteConnected && activeRemote
                ? `已连接 ${activeRemote.host}`
                : "未连接"
            }"></span>
        <select id="ft-remote-select" class="select-input" style="flex:1" ${
          remoteConnecting || remoteDisconnecting ? "disabled" : ""
        }>
          <option value="">${profiles.length > 0 ? "选择主机…" : "无主机"}</option>
          ${profiles
            .map(
              (p) =>
                `<option value="${escapeHtml(p.id)}" ${
                  p.id === selectedProfileId ? "selected" : ""
                }>${escapeHtml(p.label)}</option>`
            )
            .join("")}
        </select>
        ${
          remoteConnected
            ? `<button class="btn btn-xs btn-danger" data-action="disconnect-ssh" ${
                remoteDisconnecting ? "disabled" : ""
              }>${escapeHtml(remoteDisconnecting ? tr("disconnecting") : tr("disconnect"))}</button>`
            : `<button class="btn btn-xs btn-success" data-action="connect-ssh" ${
                remoteConnecting || (!selProfile && !activeRemote) ? "disabled" : ""
              }>${escapeHtml(remoteConnecting ? tr("connecting") : tr("connect"))}</button>`
        }
        <button class="icon-btn ${activeTreePopover === "ssh-form" ? "active" : ""}" data-action="toggle-ssh-form" title="添加 SSH 主机">+</button>
        ${
          selProfile && !selProfile.fromSshConfig
            ? `<button class="icon-btn btn-danger" data-action="delete-profile" title="删除自定义主机">${ICONS.trash}</button>`
            : ""
        }
      `
          : `<div style="flex:1"></div>`
      }
      ${detectedAgents
        .map((ag) => {
          const icon = ag.id === "claude" ? ICONS.claude : ICONS.codex;
          const ver = ag.version ? ` (${ag.version})` : "";
          const src = ag.source === "extension" ? " [IDE 扩展]" : "";
          const isActive = isAgentVisibleInWorkbench(ag.id);
          return `<button class="agent-btn agent-${ag.id} ${
            isActive ? "active" : ""
          }" data-action="launch-agent" data-agent-id="${
            ag.id
          }" title="打开 ${escapeHtml(ag.name)} 非终端对话界面${escapeHtml(ver)}${src}">${icon}</button>`;
        })
        .join("")}
      <button class="icon-btn ${termDrawerOpen ? "active" : ""}" data-action="toggle-terminal" title="打开/隐藏底部终端（支持多 Tab）${
    termCount > 0 ? ` · 已开 ${termCount} 个` : ""
  }">${ICONS.terminal}</button>
    </div>

    <div class="compact-row">
      <button class="icon-btn" data-action="go-up" title="上一级目录" ${
        !parentPath || (mode === "remote" && !remoteConnected) ? "disabled" : ""
      }>${ICONS.up}</button>
      <input id="ft-path-input" class="text-input path-input" value="${escapeHtml(
        rootPath
      )}" placeholder="${mode === "local" ? "/本地路径" : "~ 或 /workspace"}" ${
    mode === "remote" && !remoteConnected ? "disabled" : ""
  } title="输入路径后按回车进入" />
      <button class="icon-btn ${activeTreePopover === "projects" ? "active" : ""}" data-action="toggle-projects" title="项目主目录与快捷切换" ${
    mode === "remote" && !remoteConnected ? "disabled" : ""
  }>${ICONS.project}</button>
      <button class="icon-btn ${
        activeTreePopover === "bookmarks" || bookmarked ? "active" : ""
      }" data-action="toggle-bookmarks-pop" title="收藏与快捷路径">${
    bookmarked ? ICONS.starFilled : ICONS.star
  }</button>
    </div>

    <div class="compact-row">
      <div class="search-wrap">
        <span class="search-icon">${ICONS.search}</span>
        <input id="ft-search-input" class="text-input" value="${escapeHtml(
          filterText
        )}" placeholder="${escapeHtml(tr("searchPlaceholder"))}" ${
    mode === "remote" && !remoteConnected ? "disabled" : ""
  } />
        ${
          filterText || searchResult
            ? `<button class="search-clear" data-action="clear-search" title="清空">${ICONS.close}</button>`
            : ""
        }
      </div>
      <button class="icon-btn ${
        persisted.showHidden ? "active" : ""
      }" data-action="toggle-hidden" title="${
    persisted.showHidden ? "隐藏点文件" : "显示隐藏文件"
  }">${ICONS.eye}</button>
      <button class="icon-btn" data-action="collapse-all" title="全部折叠">${ICONS.collapse}</button>
      <button class="icon-btn" data-action="refresh" title="刷新目录">${ICONS.refresh}</button>
    </div>

    ${renderTreePopoverContent()}

    ${
      bannerError
        ? `<div class="banner error"><span>${escapeHtml(
            bannerError
          )}</span><button class="mini-btn" data-action="dismiss-banner">${ICONS.close}</button></div>`
        : ""
    }
    ${
      bannerInfo
        ? `<div class="banner info"><span>${escapeHtml(
            bannerInfo
          )}</span><button class="mini-btn" data-action="dismiss-banner">${ICONS.close}</button></div>`
        : ""
    }
  `;

  footer.innerHTML = `
    <span style="display:flex;align-items:center;gap:6px;min-width:0;overflow:hidden">
      <span class="badge ${mode}">${
    mode === "remote"
      ? remoteConnected && activeRemote
        ? `SSH · ${escapeHtml(activeRemote.host)}`
        : escapeHtml(tr("sshDisconnected"))
      : escapeHtml(tr("local"))
  }</span>
      <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(
        rootPath
      )}">${escapeHtml(rootPath)}</span>
    </span>
    <span style="flex-shrink:0">${
      mode === "remote" && !remoteConnected
        ? escapeHtml(tr("manualConnect"))
        : `${escapeHtml(tr("itemsCount", { n: String(totalRootCount) }))}${
            termCount > 0 ? ` · ${escapeHtml(tr("terminalUnit", { n: String(termCount) }))}` : ""
          }`
    }</span>
  `;

  if (activeId) {
    const restored = document.getElementById(activeId) as HTMLInputElement | null;
    if (restored && !restored.disabled) {
      restored.focus();
      if (selStart !== null && selEnd !== null && typeof restored.setSelectionRange === "function") {
        restored.setSelectionRange(selStart, selEnd);
      }
    }
  }
}

// --- Tree Rendering ---
function renderTreeNodes(dirPath: string, depth: number, filterLower: string): string {
  const entries = childrenMap.get(dirPath);
  if (!entries) return "";

  let html = "";
  for (const entry of entries) {
    const isExpanded = entry.isDir && expandedSet.has(entry.path);
    const matchesFilter = !filterLower || entry.name.toLowerCase().includes(filterLower);

    let childHtml = "";
    if (isExpanded) {
      if (loadingSet.has(entry.path)) {
        childHtml = `<div class="tree-loading-row" style="padding-left:${
          10 + (depth + 1) * 14
        }px"><span class="spinner"></span><span>加载中…</span></div>`;
      } else if (dirErrorMap.has(entry.path)) {
        childHtml = `<div class="tree-loading-row" style="padding-left:${
          10 + (depth + 1) * 14
        }px;color:var(--danger);justify-content:space-between;padding-right:6px">
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(
            dirErrorMap.get(entry.path) || ""
          )}">${escapeHtml(dirErrorMap.get(entry.path) || "无法读取")}</span>
          <button class="btn btn-xs" data-action="retry-dir" data-path="${escapeHtml(
            entry.path
          )}">重试</button>
        </div>`;
      } else {
        const sub = renderTreeNodes(entry.path, depth + 1, filterLower);
        const subEntries = childrenMap.get(entry.path);
        if (!sub && subEntries && subEntries.length === 0 && !filterLower) {
          childHtml = `<div class="tree-loading-row" style="padding-left:${
            24 + (depth + 1) * 14
          }px;font-style:italic">空文件夹</div>`;
        } else {
          childHtml = sub;
        }
      }
    }

    if (!matchesFilter && !childHtml) continue;

    const guides = Array.from({ length: depth })
      .map(() => `<span class="indent-guide"></span>`)
      .join("");

    const selectedCls = selectedPath === entry.path ? " selected" : "";
    const symCls = entry.type === "symlink" ? " symlink" : "";
    const titleTip = entry.symlinkTarget
      ? `${entry.path} -> ${entry.symlinkTarget}`
      : entry.path;

    const actions: string[] = [];
    if (entry.isDir) {
      actions.push(
        `<button class="mini-btn" data-action="open-term-dir" data-path="${escapeHtml(
          entry.path
        )}" title="在此目录打开终端">${ICONS.terminal}</button>`
      );
      actions.push(
        `<button class="mini-btn" data-action="enter-dir" data-path="${escapeHtml(
          entry.path
        )}" title="进入此目录">${ICONS.enterDir}</button>`
      );
    } else {
      if (mode === "local") {
        actions.push(
          `<button class="mini-btn" data-action="open-tab" data-path="${escapeHtml(
            entry.path
          )}" title="在标签页打开">${ICONS.openTab}</button>`
        );
      }
      if (canAttachContext || detectedAgents.some((a) => a.installed)) {
        actions.push(
          `<button class="mini-btn" data-action="attach-file" data-path="${escapeHtml(
            entry.path
          )}" data-name="${escapeHtml(entry.name)}" title="附加到当前对话（Claude/Codex 或 Antigravity）">${ICONS.attach}</button>`
        );
      }
    }
    actions.push(
      `<button class="mini-btn" data-action="copy-path" data-path="${escapeHtml(
        entry.path
      )}" title="复制路径">${ICONS.copy}</button>`
    );

    html += `
      <div class="tree-row${selectedCls}"
           data-row-path="${escapeHtml(entry.path)}"
           data-row-isdir="${entry.isDir ? "1" : "0"}"
           title="${escapeHtml(titleTip)}"
           style="padding-left:6px">
        <span class="tree-indent">${guides}</span>
        <span class="chevron ${entry.isDir ? (isExpanded ? "expanded" : "") : "hidden"}">${
      ICONS.chevron
    }</span>
        <span class="node-icon">${getNodeIcon(entry, isExpanded)}</span>
        <span class="node-name${symCls}">${escapeHtml(entry.name)}</span>
        ${!entry.isDir ? `<span class="node-meta">${formatSize(entry.size)}</span>` : ""}
        <span class="row-actions">${actions.join("")}</span>
      </div>
      ${childHtml}
    `;
  }

  return html;
}

function renderHomeFavoritesHtml(): string {
  const cards: string[] = [];

  for (const bm of persisted.bookmarks) {
    const isRemote = bm.mode === "remote";
    const badgeTxt = isRemote && bm.remote?.host ? `SSH · ${bm.remote.host}` : "本地";
    const title = bm.path.split("/").filter(Boolean).pop() || bm.label;
    cards.push(`
      <div class="home-fav-card" data-action="open-bookmark" data-id="${escapeHtml(bm.id)}" title="点击直达 ${escapeHtml(bm.path)}">
        <div class="home-fav-info">
          <div class="home-fav-top">
            <span class="badge ${bm.mode}">${escapeHtml(badgeTxt)}</span>
            <span class="home-fav-title">★ ${escapeHtml(title)}</span>
          </div>
          <div class="home-fav-path">${escapeHtml(bm.path)}</div>
        </div>
        <button class="home-fav-del" data-action="del-bookmark" data-id="${escapeHtml(bm.id)}" title="取消收藏">×</button>
      </div>
    `);
  }

  // Also include pinned host projects not already duplicated in bookmarks
  const bmKeys = new Set(
    persisted.bookmarks.map((b) => `${b.mode}:${b.remote?.host || ""}:${b.path}`)
  );
  for (const [hostKey, cfg] of Object.entries(persisted.hostProjects || {})) {
    const isRemote = hostKey.startsWith("ssh:");
    const hostName = isRemote ? hostKey.slice(4) : "";
    for (const pin of cfg.pinned || []) {
      const dedupKey = `${isRemote ? "remote" : "local"}:${hostName}:${pin.path}`;
      if (bmKeys.has(dedupKey)) continue;
      bmKeys.add(dedupKey);
      const isDef = cfg.defaultPath === pin.path;
      const badgeTxt = isRemote ? `SSH · ${hostName}` : "本地";
      cards.push(`
        <div class="home-fav-card" data-action="open-host-pin" data-host-key="${escapeHtml(
          hostKey
        )}" data-path="${escapeHtml(pin.path)}" title="点击直达 ${escapeHtml(pin.path)}">
          <div class="home-fav-info">
            <div class="home-fav-top">
              <span class="badge ${isRemote ? "remote" : "local"}">${escapeHtml(badgeTxt)}</span>
              <span class="home-fav-title">${isDef ? "⌂ " : "▸ "}${escapeHtml(pin.label)}</span>
            </div>
            <div class="home-fav-path">${escapeHtml(pin.path)}</div>
          </div>
          <button class="home-fav-del" data-action="del-host-pin" data-host-key="${escapeHtml(
            hostKey
          )}" data-path="${escapeHtml(pin.path)}" title="取消快捷收藏">×</button>
        </div>
      `);
    }
  }

  return `
    <div class="home-panel">
      <div class="home-status-tip">
        未连接服务器。选择主机后点击上方 <strong>连接</strong>${
          cards.length > 0 ? "，或直接点击下方收藏一键直达。" : "。"
        }
      </div>
      ${
        cards.length > 0
          ? `
        <div>
          <div class="home-section-head">
            <span>★ ${escapeHtml(tr("favTitle"))} (${cards.length})</span>
          </div>
          <div class="home-fav-grid">${cards.join("")}</div>
        </div>
      `
          : ""
      }
    </div>
  `;
}

function renderTree(): void {
  const treePane = document.getElementById("ft-tree-pane");
  if (!treePane) return;
  const prevScroll = treePane.scrollTop;
  const filterLower = filterText.trim().toLowerCase();

  let html = "";
  if (rootLoading || remoteConnecting) {
    html = `<div class="tree-empty"><span class="spinner" style="display:inline-block;margin-right:6px;vertical-align:middle"></span>${
      remoteConnecting ? "正在连接 SSH…" : "加载中…"
    }</div>`;
  } else if (mode === "remote" && !remoteConnected) {
    html = renderHomeFavoritesHtml();
  } else if (searchResult) {
    const hitsHtml =
      searchResult.hits.length === 0
        ? `<div class="tree-empty">无匹配 “${escapeHtml(searchResult.query)}”</div>`
        : searchResult.hits
            .map(
              (h) => `
          <div class="search-hit" data-hit-path="${escapeHtml(h.path)}" data-hit-isdir="${
                h.isDir ? "1" : "0"
              }">
            <div class="search-hit-name">
              <span class="node-icon">${getNodeIcon(h, false)}</span>
              <span>${escapeHtml(h.name)}</span>
            </div>
            <div class="search-hit-rel">${escapeHtml(h.relativePath)}</div>
          </div>
        `
            )
            .join("");
    html = `
      <div class="search-header">
        <span>找到 ${searchResult.hits.length}${searchResult.truncated ? "+" : ""} 项</span>
        <button class="btn btn-xs" data-action="clear-search">返回目录树</button>
      </div>
      ${hitsHtml}
    `;
  } else if (childrenMap.has(rootPath)) {
    const rendered = renderTreeNodes(rootPath, 0, filterLower);
    html =
      rendered ||
      `<div class="tree-empty">${
        filterLower ? `无匹配 “${escapeHtml(filterText)}”，按 Enter 深搜` : "空目录"
      }</div>`;
    if (rootTruncated) {
      html += `<div class="banner info">仅显示前 1,500 / ${totalRootCount} 项。</div>`;
    }
  } else if (!initialized) {
    html = `<div class="tree-empty"><span class="spinner" style="display:inline-block;margin-right:5px;vertical-align:middle"></span>初始化中…</div>`;
  } else {
    html = `<div class="tree-empty">输入路径并按回车进入。</div>`;
  }

  treePane.innerHTML = html;
  treePane.scrollTop = prevScroll;
}

// --- Notebook Rendering (Sticky Bars OUTSIDE Scrollable Body!) ---
function renderNotebookOutput(out: NotebookOutput, cellIdx: number, outIdx: number): string {
  if (out.output_type === "stream") {
    const txt = Array.isArray(out.text) ? out.text.join("") : out.text || "";
    const cls = out.name === "stderr" ? "nb-out-stream nb-out-stderr" : "nb-out-stream";
    return `<pre class="${cls}">${renderAnsiSafe(txt)}</pre>`;
  }

  if (out.output_type === "error") {
    const tb = Array.isArray(out.traceback)
      ? out.traceback.join("\n")
      : `${out.ename || "Error"}: ${out.evalue || ""}`;
    return `<pre class="nb-out-error">${renderAnsiSafe(tb)}</pre>`;
  }

  if (out.data) {
    const pieces: string[] = [];
    const renderImgCard = (b64Raw: string | string[], mime: string, tag: string) => {
      const b64 = (Array.isArray(b64Raw) ? b64Raw.join("") : b64Raw).replace(/\s+/g, "");
      const imgKey = `${cellIdx}:${outIdx}:${tag}`;
      nbImageStore.set(imgKey, { base64: b64, mimeType: mime });
      const zoomPct = nbImageZoomPct.get(imgKey) ?? 100;
      const isZoomed = zoomPct !== 100;
      const cachedBaseW = nbImageBaseW.get(imgKey);
      const imgStyle = isZoomed
        ? cachedBaseW
          ? `style="width:${Math.max(80, Math.round((cachedBaseW * zoomPct) / 100))}px;height:auto;max-width:none;max-height:none"`
          : `style="width:${zoomPct}%;height:auto;max-width:none;max-height:none"`
        : "";
      return `
        <div class="nb-img-card ${isZoomed ? "zoomed" : ""}" data-nb-img-card="${escapeHtml(imgKey)}">
          <div class="nb-img-toolbar">
            <button class="btn btn-xs" data-action="nb-copy-img" data-img-key="${escapeHtml(
              imgKey
            )}" title="复制高清图片到系统剪贴板">📋 复制</button>
            <button class="btn btn-xs" data-action="nb-zoom-out" data-img-key="${escapeHtml(
              imgKey
            )}" title="缩小图片 (⌘/Ctrl+滚轮)">−</button>
            <button class="btn btn-xs nb-img-zoom-pct" data-action="nb-zoom-reset" data-img-key="${escapeHtml(
              imgKey
            )}" title="还原 100%">${zoomPct}%</button>
            <button class="btn btn-xs" data-action="nb-zoom-in" data-img-key="${escapeHtml(
              imgKey
            )}" title="放大图片 (⌘/Ctrl+滚轮)">+</button>
            <button class="btn btn-xs" data-action="nb-img-lightbox" data-img-key="${escapeHtml(
              imgKey
            )}" title="全屏查看（支持滚轮缩放与拖拽平移）">⤢</button>
          </div>
          <div class="nb-img-viewport">
            <img class="nb-out-img" data-nb-img-el="${escapeHtml(
              imgKey
            )}" title="双击全屏查看 · ⌘/Ctrl+滚轮缩放 · 放大后可拖动平移" ${imgStyle} src="data:${mime};base64,${escapeHtml(b64)}" />
          </div>
        </div>
      `;
    };

    if (out.data["image/png"]) {
      pieces.push(renderImgCard(out.data["image/png"], "image/png", "png"));
    }
    if (out.data["image/jpeg"]) {
      pieces.push(renderImgCard(out.data["image/jpeg"], "image/jpeg", "jpg"));
    }
    const svg = out.data["image/svg+xml"];
    if (svg) {
      const raw = Array.isArray(svg) ? svg.join("") : svg;
      pieces.push(`<div class="nb-out-html">${sanitizeRichHtml(raw)}</div>`);
    }
    const htmlData = out.data["text/html"];
    if (htmlData) {
      const raw = Array.isArray(htmlData) ? htmlData.join("") : htmlData;
      pieces.push(`<div class="nb-out-html">${sanitizeRichHtml(raw)}</div>`);
    } else if (!out.data["image/png"] && !out.data["image/jpeg"] && !svg && out.data["text/plain"]) {
      const raw = Array.isArray(out.data["text/plain"])
        ? out.data["text/plain"].join("")
        : out.data["text/plain"];
      pieces.push(`<pre class="nb-out-stream">${renderAnsiSafe(raw)}</pre>`);
    }
    return pieces.join("");
  }

  return "";
}

function renderNotebookKernelPopover(): string {
  if (!nbKernelPopoverOpen) return "";
  const mergedEnvs = getMergedPythonEnvs();
  const envOptions = mergedEnvs.map((env) => {
    const label = env.version ? `${env.label} (${env.version})` : env.label;
    return `<option value="${escapeHtml(env.path)}" ${
      env.path === selectedPythonPath ? "selected" : ""
    }>${escapeHtml(label)}</option>`;
  });
  if (!mergedEnvs.some((e) => e.path === selectedPythonPath)) {
    envOptions.unshift(
      `<option value="${escapeHtml(selectedPythonPath)}" selected>${escapeHtml(
        selectedPythonPath
      )}</option>`
    );
  }

  const jupyterOptions = jupyterServers.map((s) => {
    const label = s.rootDir ? `:${s.port} · ${s.rootDir}` : s.url;
    return `<option value="${escapeHtml(s.url)}" ${
      selectedJupyterUrl === s.url ? "selected" : ""
    }>${escapeHtml(label)}</option>`;
  });
  jupyterOptions.push(
    `<option value="__manual__" ${
      selectedJupyterUrl === "__manual__" ? "selected" : ""
    }>手动输入 Jupyter URL…</option>`
  );

  const ksOptions = (
    jupyterKernelspecs.length > 0
      ? jupyterKernelspecs
      : [{ name: "python3", displayName: "python3", language: "python", executable: "" }]
  ).map(
    (k) =>
      `<option value="${escapeHtml(k.name)}" ${
        k.name === selectedKernelName ? "selected" : ""
      }>${escapeHtml(k.displayName)}</option>`
  );

  return `
    <div class="kernel-popover">
      <div class="kernel-popover-row">
        <div class="mode-switch">
          <button class="mode-btn ${nbEngine === "python" ? "active" : ""}" data-action="nb-engine-python">内置 Python</button>
          <button class="mode-btn ${nbEngine === "jupyter" ? "active" : ""}" data-action="nb-engine-jupyter">服务器 Jupyter${
    jupyterServers.length > 0 ? ` (${jupyterServers.length})` : ""
  }</button>
        </div>
        ${
          nbEngine === "python"
            ? `<select id="ft-nb-python" class="select-input" style="flex:1;min-width:140px">${envOptions.join(
                ""
              )}</select>`
            : `
          <select id="ft-nb-jupyter-srv" class="select-input" style="flex:1;min-width:130px">
            ${
              jupyterServers.length === 0 && selectedJupyterUrl !== "__manual__"
                ? `<option value="">未发现运行中的 Jupyter</option>`
                : ""
            }
            ${jupyterOptions.join("")}
          </select>
          <select id="ft-nb-kernelspec" class="select-input" style="width:auto;max-width:125px">${ksOptions.join(
            ""
          )}</select>
          <button class="icon-btn" data-action="nb-refresh-jupyter" title="重新扫描">${
            jupyterDiscovering ? "…" : ICONS.refresh
          }</button>
          <button class="btn btn-xs" data-action="nb-open-jupyter-browser" ${
            openingTunnel || !resolveSelectedJupyterServer() ? "disabled" : ""
          }>${openingTunnel ? "隧道中…" : "浏览器打开"}</button>
        `
        }
        <button class="icon-btn" data-action="toggle-nb-kernel" title="收起">${ICONS.close}</button>
      </div>
      ${
        nbEngine === "jupyter" && selectedJupyterUrl === "__manual__"
          ? `
        <div class="kernel-popover-row">
          <input id="ft-nb-manual-url" class="text-input" style="flex:1" placeholder="http://127.0.0.1:8888/?token=..." value="${escapeHtml(
            manualJupyterUrl
          )}" />
          <input id="ft-nb-manual-token" class="text-input" style="width:110px" placeholder="Token(可选)" value="${escapeHtml(
            manualJupyterToken
          )}" />
        </div>
      `
          : ""
      }
    </div>
  `;
}

function renderNotebookStickySubbar(): string {
  if (!nbDoc) return "";
  const activeCell = nbDoc.cells[activeNbCellIdx];
  const canRunCurrent = Boolean(activeCell && activeCell.cell_type === "code");
  const busy = nbBatchRunning || nbRunningCells.size > 0;
  return `
    <div class="preview-subbar">
      <div class="subbar-group">
        <button class="btn btn-xs btn-primary" data-action="nb-run-current" ${
          busy || !canRunCurrent ? "disabled" : ""
        }>${escapeHtml(tr("nbRunCurrent"))}</button>
        <button class="btn btn-xs" data-action="nb-run-from-here" ${
          busy ? "disabled" : ""
        }>${escapeHtml(tr("nbRunFromHere"))}</button>
        <button class="btn btn-xs" data-action="nb-run-all" ${
          busy ? "disabled" : ""
        }>${escapeHtml(tr("nbRunAll"))}</button>
        <button class="btn btn-xs" data-action="nb-run-above" ${
          busy || activeNbCellIdx <= 0 ? "disabled" : ""
        }>${escapeHtml(tr("nbRunAbove"))}</button>
      </div>
      <div class="subbar-group">
        <button class="btn btn-xs" data-action="nb-add-code">${escapeHtml(tr("nbAddCode"))}</button>
        <button class="btn btn-xs" data-action="nb-add-md">${escapeHtml(tr("nbAddMd"))}</button>
        <button class="btn btn-xs" data-action="nb-restart">${escapeHtml(tr("nbRestart"))}</button>
        <button class="btn btn-xs ${nbDirty ? "btn-success" : ""}" data-action="nb-save" ${
    nbSaving ? "disabled" : ""
  }>${nbSaving ? "…" : nbDirty ? `${escapeHtml(tr("nbSave"))}*` : escapeHtml(tr("nbSave"))}</button>
      </div>
    </div>
  `;
}

function buildLineNumbers(source: string): string {
  const count = Math.max(1, source.split("\n").length);
  return Array.from({ length: count }, (_, i) => String(i + 1)).join("\n");
}

function renderInsertDivider(insertAt: number): string {
  return `
    <div class="nb-insert-divider">
      <div class="nb-insert-btns">
        <button class="btn btn-xs" data-action="nb-insert-code-at" data-at="${insertAt}">+ 代码</button>
        <button class="btn btn-xs" data-action="nb-insert-md-at" data-at="${insertAt}">+ Markdown</button>
      </div>
    </div>
  `;
}

function renderNotebookCellsHtml(): string {
  if (!nbDoc) return "";
  nbImageStore.clear();
  const total = nbDoc.cells.length;

  const cellsHtml = nbDoc.cells
    .map((cell, idx) => {
      const isRunning = nbRunningCells.has(idx);
      const isActive = idx === activeNbCellIdx;

      let cardHtml = "";
      if (cell.cell_type === "markdown") {
        const isEditing = nbEditingMdCells.has(idx);
        const mdLines = Math.max(3, Math.min(20, cell.source.split("\n").length + 1));
        cardHtml = `
          <div class="nb-cell cell-md ${isActive ? "active-cell" : ""}" data-nb-select="${idx}">
            <div class="nb-cell-head">
              <div style="display:flex;align-items:center;gap:5px">
                <span class="nb-cell-pill md">Markdown</span>
                <span style="color:var(--fg-3)">#${idx + 1}</span>
              </div>
              <div style="display:flex;align-items:center;gap:3px">
                <button class="btn btn-xs ${isEditing ? "btn-primary" : ""}" data-action="nb-toggle-md-edit" data-idx="${idx}" title="${
          isEditing ? "完成编辑并渲染预览 (Shift+Enter)" : "编辑 Markdown 文本"
        }">${isEditing ? "✓ 预览" : "✎ 编辑"}</button>
                <button class="btn btn-xs" data-action="nb-convert-cell" data-idx="${idx}" title="转换为代码单元">转代码</button>
                <button class="btn btn-xs" data-action="nb-move-up" data-idx="${idx}" ${
          idx === 0 ? "disabled" : ""
        } title="上移">↑</button>
                <button class="btn btn-xs" data-action="nb-move-down" data-idx="${idx}" ${
          idx === total - 1 ? "disabled" : ""
        } title="下移">↓</button>
                <button class="icon-btn" data-action="nb-del-cell" data-idx="${idx}" title="删除单元格">${
          ICONS.trash
        }</button>
              </div>
            </div>
            ${
              isEditing
                ? `<textarea class="nb-md-input" data-nb-md="${idx}" rows="${mdLines}" placeholder="输入 Markdown / LaTeX 公式（如 $E = mc^2$），按 Shift+Enter 预览…" spellcheck="false">${escapeHtml(
                    cell.source
                  )}</textarea>`
                : `<div class="md-view nb-md-preview-click" data-nb-md-dbl="${idx}" title="双击编辑 Markdown">${
                    cell.source.trim()
                      ? renderMarkdownSafe(cell.source)
                      : '<span style="color:var(--fg-3);font-style:italic">空 Markdown（双击或点“✎ 编辑”输入内容）</span>'
                  }</div>`
            }
          </div>
        `;
      } else {
        const timing = getCellTiming(cell, idx);
        const hasRan = cell.execution_count !== null && cell.execution_count !== undefined;
        const countBadge = isRunning ? "[*]" : hasRan ? `[${cell.execution_count}]` : "[ ]";
        const outputsHtml = (cell.outputs || [])
          .map((o, oi) => renderNotebookOutput(o, idx, oi))
          .filter(Boolean)
          .join("");

        let headTimingPill = "";
        let footTimingHtml = "";
        if (isRunning && timing) {
          const liveStr = formatDurationHuman(Date.now() - timing.startedAtMs);
          const startClock = formatClockTime(timing.startedAtMs);
          headTimingPill = `<span class="nb-cell-pill">运行中 <span data-nb-live-dur="${idx}">${liveStr}</span></span>`;
          footTimingHtml = `
            <div class="nb-cell-foot running">
              <span class="spinner" style="width:9px;height:9px"></span>
              <span>${escapeHtml(tr("nbRunTime"))} ${escapeHtml(startClock)} ~ ${escapeHtml(tr("nbRunning"))}</span>
              <span class="nb-foot-sep">·</span>
              <span>${escapeHtml(tr("nbElapsed"))} <strong data-nb-live-dur="${idx}">${liveStr}</strong></span>
            </div>
          `;
        } else if (timing && timing.durationMs !== undefined) {
          const durStr = formatDurationHuman(timing.durationMs);
          const startClock = formatClockTime(timing.startedAtMs);
          const endClock = timing.finishedAtMs ? formatClockTime(timing.finishedAtMs) : "";
          const timeRange =
            endClock && endClock !== startClock ? `${startClock} – ${endClock}` : startClock;
          headTimingPill = `<span class="nb-cell-pill ${timing.hasError ? "err" : "ok"}">${
            timing.hasError ? "✗" : "✓"
          } ${durStr}</span>`;
          footTimingHtml = `
            <div class="nb-cell-foot ${timing.hasError ? "err" : "ok"}">
              <span class="nb-foot-status">${timing.hasError ? "✗" : "✓"}</span>
              <span>${escapeHtml(tr("nbRunTime"))} ${escapeHtml(timeRange || "-")}</span>
              <span class="nb-foot-sep">·</span>
              <span>${escapeHtml(tr("nbDuration"))} <strong>${escapeHtml(durStr)}</strong></span>
            </div>
          `;
        }

        cardHtml = `
          <div class="nb-cell cell-code ${hasRan ? "cell-executed" : ""} ${
          isActive ? "active-cell" : ""
        } ${isRunning ? "running" : ""}" data-nb-select="${idx}">
            <div class="nb-cell-head">
              <div style="display:flex;align-items:center;gap:5px">
                <span class="nb-cell-badge">In ${countBadge}</span>
                ${headTimingPill}
              </div>
              <div style="display:flex;align-items:center;gap:3px">
                <button class="btn btn-xs btn-primary" data-action="nb-run-cell" data-idx="${idx}" ${
          isRunning || nbBatchRunning ? "disabled" : ""
        } title="仅运行此单元格 (Shift+Enter)">${isRunning ? "…" : "▶"}</button>
                <button class="btn btn-xs" data-action="nb-run-from-idx" data-idx="${idx}" ${
          isRunning || nbBatchRunning ? "disabled" : ""
        } title="从此单元格运行到末尾">▶↓</button>
                <button class="btn btn-xs" data-action="nb-move-up" data-idx="${idx}" ${
          idx === 0 ? "disabled" : ""
        } title="上移">↑</button>
                <button class="btn btn-xs" data-action="nb-move-down" data-idx="${idx}" ${
          idx === total - 1 ? "disabled" : ""
        } title="下移">↓</button>
                <button class="btn btn-xs" data-action="nb-attach-cell" data-idx="${idx}" title="附加此单元格（或已选代码行）到对话">📎</button>
                <button class="btn btn-xs" data-action="nb-convert-cell" data-idx="${idx}" title="转换为 Markdown 单元">MD</button>
                <button class="btn btn-xs" data-action="nb-clear-out" data-idx="${idx}" title="清空输出">清</button>
                <button class="icon-btn" data-action="nb-del-cell" data-idx="${idx}" title="删除单元格">${
          ICONS.trash
        }</button>
              </div>
            </div>
            <div class="nb-editor-wrap">
              <div class="nb-gutter" data-nb-gutter="${idx}">${buildLineNumbers(cell.source)}</div>
              <div class="nb-editor-stack">
                <pre class="nb-code-highlight" aria-hidden="true"><code data-nb-hl="${idx}">${highlightCodeBlock(
          cell.source,
          "python"
        )}\n</code></pre>
                <textarea class="nb-code-overlay" data-nb-cell="${idx}" spellcheck="false" autocomplete="off" autocorrect="off" autocapitalize="off">${escapeHtml(
          cell.source
        )}</textarea>
              </div>
            </div>
            ${footTimingHtml}
            ${outputsHtml ? `<div class="nb-outputs">${outputsHtml}</div>` : ""}
          </div>
        `;
      }

      return `${idx === 0 ? renderInsertDivider(0) : ""}${cardHtml}${renderInsertDivider(idx + 1)}`;
    })
    .join("");

  return `
    <div class="nb-cells">
      ${cellsHtml || `<div class="tree-empty">空的 Notebook，点击下方按钮添加单元格。</div>`}
      <div class="nb-add-footer">
        <button class="btn btn-xs" data-action="nb-append-code">+ 添加代码单元</button>
        <button class="btn btn-xs" data-action="nb-append-md">+ 添加 Markdown 单元</button>
      </div>
    </div>
  `;
}

function cycleAgentPermissionMode(agentId: "claude" | "codex"): void {
  const sess = agentSessions[agentId];
  const order =
    agentId === "claude"
      ? ["acceptEdits", "plan", "default", "bypassPermissions"]
      : ["workspace-write", "read-only", "danger-full-access"];
  const idx = order.indexOf(sess.permissionMode);
  sess.permissionMode = order[(idx + 1) % order.length];
  persistAgentPrefs(agentId);
  renderPreview();
  const labelMap: Record<string, string> = {
    acceptEdits: tr("modeAccept"),
    plan: tr("modePlan"),
    default: tr("modeAsk"),
    bypassPermissions: tr("modeBypass"),
    "workspace-write": tr("modeWsWrite"),
    "read-only": tr("modeReadOnly"),
    "danger-full-access": tr("modeFullAccess"),
  };
  showToast(`${agentId === "claude" ? "Claude Code" : "Codex"}: ${labelMap[sess.permissionMode] || sess.permissionMode}`);
}

function renderAgentMessagesInner(agentId: "claude" | "codex"): string {
  const sess = agentSessions[agentId];
  const isClaude = agentId === "claude";
  const brandName = isClaude ? "Claude Code" : "Codex";

  if (sess.messages.length === 0) {
    const hist = agentHistory[agentId];
    const recentList = hist.sessions.slice(0, 4);
    const recentHtml =
      hist.loading && recentList.length === 0
        ? `<div class="cc-recent-wrap"><div class="cc-recent-head"><span>${escapeHtml(tr("recentHistory"))}</span><span class="spinner" style="width:10px;height:10px"></span></div></div>`
        : recentList.length > 0
        ? `
          <div class="cc-recent-wrap">
            <div class="cc-recent-head">
              <span>${escapeHtml(tr("recentHistory"))}</span>
              <button class="cc-link-btn" data-action="agent-toggle-history" data-agent-id="${agentId}">${escapeHtml(tr("viewAll"))} (${hist.sessions.length})</button>
            </div>
            <div class="cc-recent-list">
              ${recentList
                .map((h) => {
                  const isBusy = hist.loadingSessionId === h.sessionId;
                  return `
                    <button class="cc-recent-row" data-action="agent-load-history" data-agent-id="${agentId}" data-session-id="${escapeHtml(
                    h.sessionId
                  )}" data-file-path="${escapeHtml(h.filePath || "")}" title="${escapeHtml(
                    `${h.title}\n${h.cwd || ""}`
                  )}">
                      <span class="cc-recent-title">${
                        isBusy ? `<span class="spinner" style="width:10px;height:10px"></span> ` : ""
                      }${escapeHtml(h.title)}</span>
                      <span class="cc-recent-time">${escapeHtml(formatRelativeTime(h.updatedAtMs))}</span>
                    </button>
                  `;
                })
                .join("")}
            </div>
          </div>
        `
        : "";

    return `
      <div class="cc-welcome">
        <div class="cc-brand-row ${agentId}">
          <span class="cc-brand-icon ${agentId}">${isClaude ? ICONS.claude : ICONS.codex}</span>
          <span>${brandName}</span>
        </div>
        <div class="cc-mascot">${isClaude ? ICONS.claudeMascot : ICONS.codexMascot}</div>
        <div class="cc-welcome-tip">
          ${escapeHtml(tr("welcomePlanPrefix"))} <span style="white-space:nowrap"><kbd>Shift</kbd> <kbd>Tab</kbd></span> ${escapeHtml(tr("welcomePlanSuffix"))}
        </div>
        ${recentHtml}
      </div>
    `;
  }

  const msgsHtml = sess.messages
    .map((m, idx) => {
      if (m.role === "user") {
        const filePills =
          m.attachments && m.attachments.length > 0
            ? `<div class="cc-user-files">${m.attachments
                .map((att) => {
                  const icon =
                    att.kind === "lines"
                      ? "✂️"
                      : att.previewDataUrl
                      ? `<img class="agent-pill-thumb" src="${att.previewDataUrl}" alt="" />`
                      : att.isImage
                      ? "🖼"
                      : att.kind === "upload"
                      ? "📎"
                      : "📄";
                  const tip = att.snippet
                    ? `${att.path}\n${att.snippet.slice(0, 240)}`
                    : att.path;
                  return `<span class="cc-mention-chip ${
                    att.kind === "lines" ? "is-lines" : ""
                  }" title="${escapeHtml(tip)}">${icon} <span>${escapeHtml(att.name)}</span></span>`;
                })
                .join("")}</div>`
            : "";
        return `
          <div class="cc-user-turn">
            ${filePills}
            <div class="cc-user-box">${escapeHtml(m.text || "")}</div>
          </div>
        `;
      }

      const blocks = m.blocks || [];
      const blocksHtml = blocks
        .map((b) => {
          if (b.type === "thinking" && b.text) {
            return `
              <div class="cc-tl-step thinking">
                <span class="cc-tl-dot muted"></span>
                <details class="cc-think-details">
                  <summary>${escapeHtml(tr("thinkingLabel"))} (${b.text.length})</summary>
                  <div class="cc-think-body">${escapeHtml(b.text)}</div>
                </details>
              </div>
            `;
          }
          if (b.type === "tool") {
            const dotCls =
              b.toolStatus === "running"
                ? "busy"
                : b.toolStatus === "error"
                ? "err"
                : "ok";
            return `
              <div class="cc-tl-step tool">
                <span class="cc-tl-dot ${dotCls}"></span>
                <details class="cc-tool-details">
                  <summary>
                    <span class="cc-tool-verb">${escapeHtml(b.toolName || "Tool")}</span>
                    <span class="cc-tool-arg" title="${escapeHtml(b.toolInput || "")}">${escapeHtml(
              b.toolInput || ""
            )}</span>
                  </summary>
                  ${
                    b.toolOutput
                      ? `<pre class="cc-tool-out">${escapeHtml(b.toolOutput)}</pre>`
                      : ""
                  }
                </details>
              </div>
            `;
          }
          if (b.type === "error" && b.text) {
            return `<div class="banner error" style="margin:4px 0">${escapeHtml(b.text)}</div>`;
          }
          if (b.type === "text" && b.text) {
            return `
              <div class="cc-tl-step prose">
                <span class="cc-tl-dot ${isClaude ? "claude" : "codex"}"></span>
                <div class="md-view cc-prose">${renderMarkdownSafe(b.text)}</div>
              </div>
            `;
          }
          return "";
        })
        .join("");

      const fullText = blocks
        .filter((b) => b.type === "text" && b.text)
        .map((b) => b.text)
        .join("\n\n");

      const metaBits: string[] = [];
      if (m.model) metaBits.push(m.model);
      if (m.durationMs) metaBits.push(`${(m.durationMs / 1000).toFixed(1)}s`);
      if (typeof m.costUsd === "number" && m.costUsd > 0) metaBits.push(`$${m.costUsd.toFixed(4)}`);
      if (m.status === "stopped") metaBits.push("Stopped");

      return `
        <div class="cc-assistant-turn">
          ${
            blocksHtml ||
            (m.status === "running"
              ? `<div class="cc-tl-step thinking"><span class="cc-tl-dot busy"></span><span class="cc-working-txt">${escapeHtml(tr("workingLabel"))}</span></div>`
              : "")
          }
          ${
            m.error
              ? `<div class="banner error" style="margin:4px 0">${escapeHtml(m.error)}</div>`
              : ""
          }
          ${
            metaBits.length > 0 || fullText
              ? `<div class="cc-turn-foot">
                   <span>${escapeHtml(metaBits.join(" · "))}</span>
                   ${
                     fullText
                       ? `<button class="cc-icon-btn" data-action="agent-copy-msg" data-msg-idx="${idx}" title="${escapeHtml(tr("copyReply"))}">${ICONS.copy}</button>`
                       : ""
                   }
                 </div>`
              : ""
          }
        </div>
      `;
    })
    .join("");

  return `<div class="cc-feed">${msgsHtml}</div>`;
}

function updateAgentMessagesDom(agentId: "claude" | "codex"): void {
  const scrollEl = document.getElementById(`ft-agent-scroll-${agentId}`);
  if (!scrollEl) return;
  const nearBottom =
    scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 90;
  scrollEl.innerHTML = renderAgentMessagesInner(agentId);
  if (nearBottom) scrollEl.scrollTop = scrollEl.scrollHeight;
}

function renderAgentTabInner(agentId: "claude" | "codex", _isSplit: boolean): string {
  const sess = agentSessions[agentId];
  const agent = detectedAgents.find((a) => a.id === agentId);
  const isClaude = agentId === "claude";
  const brandName = isClaude ? "Claude Code" : "Codex";
  const busy = Boolean(sess.activeRunId);
  const hostLabel = mode === "remote" && activeRemote ? `Remote ${activeRemote.host}` : tr("local");

  const modeMeta: Record<string, { short: string; label: string }> = isClaude
    ? {
        acceptEdits: { short: "A", label: tr("modeAccept") },
        plan: { short: "Plan", label: tr("modePlan") },
        default: { short: "Ask", label: tr("modeAsk") },
        bypassPermissions: { short: "Auto", label: tr("modeBypass") },
      }
    : {
        "workspace-write": { short: "W", label: tr("modeWsWrite") },
        "read-only": { short: "RO", label: tr("modeReadOnly") },
        "danger-full-access": { short: "Full", label: tr("modeFullAccess") },
      };
  const curMode = modeMeta[sess.permissionMode] || Object.values(modeMeta)[0];

  const modelList = agent?.models || [];
  const effortOptions = isClaude
    ? [
        { val: "", label: tr("effortDefault") },
        { val: "low", label: "Low" },
        { val: "medium", label: "Medium" },
        { val: "high", label: "High" },
        { val: "xhigh", label: "Extra high" },
        { val: "max", label: "Max" },
      ]
    : [
        { val: "", label: agent?.defaultEffort || tr("effortDefault") },
        { val: "low", label: "Low" },
        { val: "medium", label: "Medium" },
        { val: "high", label: "High" },
        { val: "xhigh", label: "Extra high" },
        { val: "ultra", label: "Ultra" },
      ];

  const activeModelDisplay =
    (sess.selectedModel === "__custom__" ? sess.customModel.trim() : sess.selectedModel) ||
    sess.model ||
    agent?.defaultModel ||
    tr("defaultModel");
  const activeEffortObj = effortOptions.find((e) => e.val === sess.selectedEffort);
  const activeEffortDisplay =
    sess.selectedEffort
      ? activeEffortObj?.label || sess.selectedEffort
      : agent?.defaultEffort || "";

  const attachMenuOpen = agentAttachMenuFor === agentId;
  const slashMenuOpen = agentSlashMenuFor === agentId;
  const modelPickerOpen = agentModelPickerFor === agentId;
  const isUploading = agentUploadingFor === agentId;

  const quickAttachCandidates: Array<{ path: string; name: string; tag: string }> = [];
  const seenCand = new Set<string>();
  for (const t of openTabs) {
    if (t.kind === "file" && t.path && !seenCand.has(t.path)) {
      seenCand.add(t.path);
      quickAttachCandidates.push({ path: t.path, name: t.title, tag: "Tab" });
    }
  }
  if (selectedPath && !seenCand.has(selectedPath)) {
    const selName = selectedPath.split("/").filter(Boolean).pop() || selectedPath;
    quickAttachCandidates.push({ path: selectedPath, name: selName, tag: "Tree" });
  }

  const attachMenuHtml = attachMenuOpen
    ? `
      <div class="agent-attach-menu">
        <button class="agent-attach-item" data-action="agent-upload-local" data-agent-id="${agentId}">
          <span>📤 ${escapeHtml(tr("uploadLocal"))}</span>
          <span class="agent-attach-hint">${escapeHtml(tr("uploadHint"))}</span>
        </button>
        ${
          activeCodeSelection
            ? `<button class="agent-attach-item" data-action="agent-attach-active-lines" data-agent-id="${agentId}">
                 <span>✂️ ${escapeHtml(tr("attachSelectedLines"))}</span>
                 <span class="agent-attach-hint">${escapeHtml(formatLineSelLabel(activeCodeSelection))}</span>
               </button>`
            : ""
        }
        ${
          quickAttachCandidates.length > 0
            ? `<div class="agent-attach-sep">${escapeHtml(tr("quickAttachWorkspace"))}</div>
               ${quickAttachCandidates
                 .slice(0, 6)
                 .map(
                   (c) => `
                 <button class="agent-attach-item" data-action="agent-attach-file-path" data-agent-id="${agentId}" data-path="${escapeHtml(
                     c.path
                   )}" data-name="${escapeHtml(c.name)}">
                   <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">📄 ${escapeHtml(
                     c.name
                   )}</span>
                   <span class="agent-attach-hint">${c.tag}</span>
                 </button>
               `
                 )
                 .join("")}`
            : ""
        }
        <div class="agent-attach-tip">${escapeHtml(tr("attachTip"))}</div>
      </div>
    `
    : "";

  const slashMenuHtml = slashMenuOpen
    ? `
      <div class="agent-attach-menu">
        <div class="agent-attach-sep" style="border-top:none;margin-top:0">${escapeHtml(tr("slashTitle"))}</div>
        <button class="agent-attach-item" data-action="agent-slash-cmd" data-agent-id="${agentId}" data-cmd="plan">
          <span>/plan</span><span class="agent-attach-hint">${escapeHtml(tr("modePlan"))}</span>
        </button>
        <button class="agent-attach-item" data-action="agent-slash-cmd" data-agent-id="${agentId}" data-cmd="accept">
          <span>/edit</span><span class="agent-attach-hint">${escapeHtml(tr("modeAccept"))}</span>
        </button>
        <button class="agent-attach-item" data-action="agent-slash-cmd" data-agent-id="${agentId}" data-cmd="review">
          <span>/review</span><span class="agent-attach-hint">Review current file</span>
        </button>
        <button class="agent-attach-item" data-action="agent-slash-cmd" data-agent-id="${agentId}" data-cmd="explain">
          <span>/explain</span><span class="agent-attach-hint">Explain selected code</span>
        </button>
        <button class="agent-attach-item" data-action="agent-slash-cmd" data-agent-id="${agentId}" data-cmd="clear">
          <span>/clear</span><span class="agent-attach-hint">${escapeHtml(tr("newChat"))}</span>
        </button>
      </div>
    `
    : "";

  const mFilter = agentModelFilter.trim().toLowerCase();
  const filteredModels = modelList.filter(
    (m) =>
      !mFilter ||
      m.id.toLowerCase().includes(mFilter) ||
      m.label.toLowerCase().includes(mFilter)
  );

  const modelPickerHtml = modelPickerOpen
    ? `
      <div class="cc-model-popover">
        <div class="cc-popover-head">
          <span>${escapeHtml(tr("modelPickerTitle"))}</span>
          <button class="cc-icon-btn" data-action="agent-toggle-model-picker" data-agent-id="${agentId}">${ICONS.close}</button>
        </div>
        <div class="cc-effort-section">
          <div class="cc-popover-sub">${escapeHtml(tr("effortLabel"))}</div>
          <div class="cc-effort-pills">
            ${effortOptions
              .map(
                (e) =>
                  `<button class="cc-effort-pill ${
                    sess.selectedEffort === e.val ? "active" : ""
                  }" data-action="agent-pick-effort" data-agent-id="${agentId}" data-effort="${escapeHtml(
                    e.val
                  )}">${escapeHtml(e.label)}</button>`
              )
              .join("")}
          </div>
        </div>
        ${
          modelList.length > 6
            ? `<input class="text-input" data-agent-model-filter="${agentId}" style="height:24px;font-size:11px;margin:4px 6px" placeholder="${escapeHtml(
                tr("searchModelPh")
              )}" value="${escapeHtml(agentModelFilter)}" />`
            : ""
        }
        <div class="cc-model-list">
          <button class="cc-model-opt ${sess.selectedModel === "" ? "active" : ""}" data-action="agent-pick-model" data-agent-id="${agentId}" data-model="">
            <span>${escapeHtml(agent?.defaultModel ? `${tr("defaultModel")} (${agent.defaultModel})` : tr("defaultModel"))}</span>
            ${sess.selectedModel === "" ? "<span>✓</span>" : ""}
          </button>
          ${filteredModels
            .map(
              (m) => `
            <button class="cc-model-opt ${
              sess.selectedModel === m.id ? "active" : ""
            }" data-action="agent-pick-model" data-agent-id="${agentId}" data-model="${escapeHtml(
                m.id
              )}" title="${escapeHtml(m.id)}">
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(
                m.label.length > 36 ? m.id : m.label
              )}</span>
              ${sess.selectedModel === m.id ? "<span>✓</span>" : ""}
            </button>
          `
            )
            .join("")}
          <button class="cc-model-opt ${sess.selectedModel === "__custom__" ? "active" : ""}" data-action="agent-pick-model" data-agent-id="${agentId}" data-model="__custom__">
            <span>${escapeHtml(tr("customModel"))}</span>
            ${sess.selectedModel === "__custom__" ? "<span>✓</span>" : ""}
          </button>
        </div>
        ${
          sess.selectedModel === "__custom__"
            ? `<div style="padding:4px 6px 6px"><input class="text-input" data-agent-custom-model="${agentId}" style="width:100%;height:24px;font-size:11px" placeholder="${escapeHtml(
                tr("customModelPh")
              )}" value="${escapeHtml(sess.customModel)}" /></div>`
            : ""
        }
      </div>
    `
    : "";

  const hist = agentHistory[agentId];
  const histQuery = hist.query.trim().toLowerCase();
  const filteredHist = hist.sessions.filter((h) => {
    if (hist.scope === "cwd" && !h.matchesCwd) return false;
    if (!histQuery) return true;
    return (
      h.title.toLowerCase().includes(histQuery) ||
      (h.cwd || "").toLowerCase().includes(histQuery) ||
      (h.model || "").toLowerCase().includes(histQuery)
    );
  });

  const historyPanelHtml = hist.open
    ? `
      <div class="agent-history-panel">
        <div class="agent-history-bar">
          <input class="text-input" data-agent-hist-search="${agentId}" style="flex:1;height:23px;font-size:11px" placeholder="${escapeHtml(
            tr("searchHistoryPh")
          )}" value="${escapeHtml(hist.query)}" />
          <div class="seg-ctrl" style="flex-shrink:0">
            <button class="seg-btn ${hist.scope === "all" ? "active" : ""}" data-action="agent-hist-scope" data-agent-id="${agentId}" data-scope="all">${escapeHtml(tr("allScope"))}</button>
            <button class="seg-btn ${hist.scope === "cwd" ? "active" : ""}" data-action="agent-hist-scope" data-agent-id="${agentId}" data-scope="cwd">${escapeHtml(tr("cwdScope"))}</button>
          </div>
          <button class="icon-btn" data-action="agent-hist-refresh" data-agent-id="${agentId}" title="Refresh">↻</button>
          <button class="icon-btn" data-action="agent-toggle-history" data-agent-id="${agentId}">${ICONS.close}</button>
        </div>
        ${
          hist.error
            ? `<div class="banner error" style="margin:4px 8px">${escapeHtml(hist.error)}</div>`
            : ""
        }
        <div class="agent-history-list">
          ${
            hist.loading && hist.sessions.length === 0
              ? `<div class="tree-empty"><span class="spinner" style="display:inline-block;vertical-align:middle;margin-right:6px"></span>Loading…</div>`
              : filteredHist.length === 0
              ? `<div class="tree-empty">${escapeHtml(tr("history"))} (0)</div>`
              : filteredHist
                  .map((h) => {
                    const isCurrent = sess.sessionId === h.sessionId;
                    const isLoadingThis = hist.loadingSessionId === h.sessionId;
                    const dirShort = h.cwd ? h.cwd.split("/").filter(Boolean).slice(-2).join("/") : "";
                    return `
                      <button class="agent-hist-item ${isCurrent ? "active" : ""}" data-action="agent-load-history" data-agent-id="${agentId}" data-session-id="${escapeHtml(
                      h.sessionId
                    )}" data-file-path="${escapeHtml(h.filePath || "")}" title="${escapeHtml(
                      `${h.title}\n${h.cwd || ""}`
                    )}">
                        <div class="agent-hist-title">
                          ${
                            isLoadingThis
                              ? `<span class="spinner" style="width:10px;height:10px"></span> `
                              : ""
                          }
                          <span>${escapeHtml(h.title)}</span>
                        </div>
                        <div class="agent-hist-meta">
                          ${h.matchesCwd ? `<span class="badge local">${escapeHtml(tr("cwdScope"))}</span>` : ""}
                          ${dirShort ? `<span class="agent-hist-dir">${escapeHtml(dirShort)}</span>` : ""}
                          ${h.model ? `<span>${escapeHtml(h.model)}</span>` : ""}
                          <span>${escapeHtml(formatRelativeTime(h.updatedAtMs))}</span>
                        </div>
                      </button>
                    `;
                  })
                  .join("")
          }
        </div>
      </div>
    `
    : "";

  const headerTitle = sess.title || tr("untitled");
  const placeholderText = tr("askPlaceholder", { brand: brandName });

  return `
    <div class="cc-header">
      <button class="cc-header-title" data-action="agent-toggle-history" data-agent-id="${agentId}" title="${escapeHtml(headerTitle)}">
        <span>${escapeHtml(headerTitle)}</span>
      </button>
      <div class="cc-header-actions">
        <button class="cc-icon-btn ${hist.open ? "active" : ""}" data-action="agent-toggle-history" data-agent-id="${agentId}" title="${escapeHtml(tr("history"))}">${ICONS.ccHistory}</button>
        <button class="cc-icon-btn" data-action="agent-new-session" data-agent-id="${agentId}" title="${escapeHtml(tr("newChat"))}">${ICONS.ccNewChat}</button>
        <button class="cc-icon-btn" data-action="agent-open-tui" data-agent-id="${agentId}" title="${escapeHtml(tr("openTui"))}">${ICONS.terminal}</button>
      </div>
    </div>

    <div class="agent-chat-shell cc-shell">
      ${historyPanelHtml}
      <div class="agent-chat-scroll cc-scroll" id="ft-agent-scroll-${agentId}">
        ${renderAgentMessagesInner(agentId)}
      </div>

      <div class="cc-composer-dock">
        <div id="ft-agent-sel-chip-${agentId}">${buildAgentSelChipHtml(agentId)}</div>
        <div class="cc-composer-card" data-agent-drop="${agentId}">
          <textarea class="cc-composer-input" data-agent-input="${agentId}" rows="2" placeholder="${escapeHtml(
            placeholderText
          )}" ${busy ? "disabled" : ""}>${escapeHtml(sess.draft)}</textarea>

          <div class="cc-composer-bar">
            <div class="cc-composer-left">
              <div class="agent-attach-anchor">
                <button class="cc-icon-btn ${attachMenuOpen ? "active" : ""}" data-action="agent-toggle-attach-menu" data-agent-id="${agentId}" title="${escapeHtml(tr("uploadLocal"))}" ${
                  busy ? "disabled" : ""
                }>${ICONS.ccPlus}</button>
                ${attachMenuHtml}
              </div>
              <div class="agent-attach-anchor">
                <button class="cc-icon-btn ${slashMenuOpen ? "active" : ""}" data-action="agent-toggle-slash-menu" data-agent-id="${agentId}" title="${escapeHtml(tr("slashTitle"))}" ${
                  busy ? "disabled" : ""
                }>${ICONS.ccSlash}</button>
                ${slashMenuHtml}
              </div>
              <span class="cc-bar-divider"></span>
              ${sess.attachments
                .map((att, i) => {
                  const icon =
                    att.kind === "lines"
                      ? "✂️"
                      : att.previewDataUrl
                      ? `<img class="agent-pill-thumb" src="${att.previewDataUrl}" alt="" />`
                      : att.isImage
                      ? "🖼"
                      : att.kind === "upload"
                      ? "📎"
                      : "📄";
                  const tip = att.snippet
                    ? `${att.path}\n${att.snippet.slice(0, 260)}`
                    : att.path;
                  return `<span class="cc-inline-pill ${
                    att.kind === "lines" ? "is-lines" : ""
                  }" title="${escapeHtml(tip)}">${icon}<span>${escapeHtml(
                    att.name
                  )}</span><button class="term-tab-close" data-action="agent-remove-attachment" data-agent-id="${agentId}" data-idx="${i}">×</button></span>`;
                })
                .join("")}
              ${
                isUploading
                  ? `<span class="cc-inline-pill"><span class="spinner" style="width:10px;height:10px"></span><span>…</span></span>`
                  : ""
              }
            </div>

            <div class="cc-composer-right">
              <button class="cc-mode-btn ${
                sess.permissionMode === "plan" ? "plan" : ""
              }" data-action="agent-cycle-mode" data-agent-id="${agentId}" title="${escapeHtml(
                `${curMode.label} (Shift+Tab)`
              )}" ${busy ? "disabled" : ""}>
                <span class="cc-bolt-ic">${ICONS.ccBolt}</span>
                <span>${escapeHtml(curMode.short)}</span>
              </button>
              ${
                busy
                  ? `<button class="cc-send-btn stop" data-action="agent-stop" data-agent-id="${agentId}" title="Stop">■</button>`
                  : `<button class="cc-send-btn ${agentId}" data-action="agent-send" data-agent-id="${agentId}" title="Send (Enter)">${ICONS.ccSend}</button>`
              }
            </div>
          </div>

          <div class="cc-model-anchor">
            <button class="cc-model-pill" data-action="agent-toggle-model-picker" data-agent-id="${agentId}" title="${escapeHtml(tr("modelPickerTitle"))}" ${
              busy ? "disabled" : ""
            }>
              <span class="cc-model-pill-main">${escapeHtml(activeModelDisplay)} · ${escapeHtml(hostLabel)}</span>
              ${
                activeEffortDisplay
                  ? `<span class="cc-model-pill-effort">${escapeHtml(activeEffortDisplay)}</span>`
                  : ""
              }
            </button>
            ${modelPickerHtml}
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderFileTabInner(
  tab: WorkbenchTab,
  slot: "primary" | "secondary",
  isSplit: boolean
): { html: string; pdfTarget?: { b64: string; path: string; slot: "primary" | "secondary" } } {
  if (tab.fileLoading) {
    return {
      html: `<div class="preview-placeholder"><span class="spinner"></span><span>正在读取 ${escapeHtml(
        tab.title
      )}…</span></div>`,
    };
  }
  if (tab.fileError) {
    return { html: `<div class="banner error">${escapeHtml(tab.fileError)}</div>` };
  }
  const fdata = tab.fileData;
  if (!fdata) {
    return {
      html: `<div class="preview-placeholder">点击左侧文件即可预览（支持 .ipynb / .pdf / .py / .md / 图片）。</div>`,
    };
  }

  const prevData = previewData;
  const prevNb = nbDoc;
  const prevDirty = nbDirty;
  previewData = fdata;
  nbDoc = tab.nbDoc ?? null;
  nbDirty = Boolean(tab.nbDirty);

  const isMarkdown = fdata.language === "markdown";
  const isNotebook = Boolean(fdata.isNotebook && tab.nbDoc);
  const isPdf = Boolean(fdata.isPdf);

  let stickySubbarHtml = "";
  let bodyHtml = "";
  let pdfTarget: { b64: string; path: string; slot: "primary" | "secondary" } | undefined;

  if (isPdf) {
    if (fdata.pdfBase64) {
      pdfTarget = { b64: fdata.pdfBase64, path: fdata.path, slot };
      stickySubbarHtml = `
        <div class="preview-subbar">
          <span id="ft-pdf-info" style="font-size:11px;color:var(--fg-2)">PDF 渲染中…</span>
          <div class="subbar-group">
            <button class="btn btn-xs" data-action="pdf-zoom-out">−</button>
            <span id="ft-pdf-zoom" style="font-size:11px;min-width:34px;text-align:center">${Math.round(
              pdfScale * 100
            )}%</span>
            <button class="btn btn-xs" data-action="pdf-zoom-in">+</button>
          </div>
        </div>
      `;
      bodyHtml = `<div id="ft-pdf-pages" class="pdf-pages"><div class="preview-placeholder"><span class="spinner"></span><span>正在渲染 PDF…</span></div></div>`;
    } else {
      bodyHtml = `<div class="preview-placeholder"><strong>PDF 超过 25 MB 预览上限</strong>（${formatSize(
        fdata.size
      )}）</div>`;
    }
  } else if (isNotebook) {
    stickySubbarHtml = `${renderNotebookKernelPopover()}${renderNotebookStickySubbar()}`;
    bodyHtml = renderNotebookCellsHtml();
  } else if (fdata.isImage && fdata.dataUrl) {
    bodyHtml = `<div class="image-preview-wrap"><img src="${escapeHtml(
      fdata.dataUrl
    )}" alt="${escapeHtml(fdata.name)}" /></div>`;
  } else if (fdata.isBinary) {
    bodyHtml = `<div class="preview-placeholder"><strong>二进制文件</strong> (${formatSize(
      fdata.size
    )})</div>`;
  } else if (isMarkdown && mdRenderMode) {
    bodyHtml = `<div class="md-view">${renderMarkdownSafe(fdata.content || "")}</div>`;
  } else {
    const lines = (fdata.content || "").split(/\r?\n/);
    const maxDisplayLines = 4000;
    const shown = lines.slice(0, maxDisplayLines);
    const matchSel =
      activeCodeSelection && !activeCodeSelection.cellIndex && activeCodeSelection.path === fdata.path;
    const escapedPath = escapeHtml(fdata.path);
    const rows = shown
      .map((line, i) => {
        const ln = i + 1;
        const isSel = Boolean(
          matchSel && ln >= activeCodeSelection!.startLine && ln <= activeCodeSelection!.endLine
        );
        return `<div class="code-line ${
          isSel ? "line-selected" : ""
        }" data-code-line="${ln}"><span class="code-ln" data-ln-click="${ln}" data-ln-path="${escapedPath}" title="点击或按住 Shift/拖动行号选择代码行">${ln}</span><span class="code-txt">${highlightCodeLine(
          line,
          fdata.language
        )}</span></div>`;
      })
      .join("");
    bodyHtml = `<div class="code-view" data-code-view-path="${escapedPath}">${rows}</div>${
      lines.length > maxDisplayLines
        ? `<div class="banner info">仅显示前 ${maxDisplayLines} / ${lines.length} 行。</div>`
        : ""
    }`;
  }

  const selBarInner = buildCodeSelectionBarHtml(fdata.path);
  const selBarHtml = `<div class="code-sel-bar ${
    selBarInner ? "visible" : ""
  }" id="ft-code-sel-bar-${slot}" data-sel-bar-path="${escapeHtml(fdata.path)}">${selBarInner}</div>`;

  const subheadHtml = `
    <div class="wb-pane-subhead">
      <div style="display:flex;align-items:center;gap:5px;min-width:0;flex:1">
        <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600" title="${escapeHtml(
          fdata.path
        )}">${escapeHtml(fdata.name)}</span>
        ${
          isNotebook
            ? `<button class="kernel-pill" data-action="toggle-nb-kernel" title="切换 内置 Python / 服务器 Jupyter">${escapeHtml(
                getKernelPillLabel()
              )} ▾</button>`
            : `<span class="preview-meta-chip">${formatSize(fdata.size)}</span>`
        }
      </div>
      <div style="display:flex;align-items:center;gap:3px;flex-shrink:0">
        ${
          isMarkdown
            ? `<button class="btn btn-xs" data-action="toggle-md-mode">${
                mdRenderMode ? "源码" : "渲染"
              }</button>`
            : ""
        }
        ${
          fdata.isImage && fdata.dataUrl
            ? `<button class="btn btn-xs" data-action="copy-preview-img">📋 复制图</button>`
            : ""
        }
        ${
          mode === "local"
            ? `<button class="icon-btn" data-action="open-tab" data-path="${escapeHtml(
                fdata.path
              )}" title="在 Antigravity 标签页打开">${ICONS.openTab}</button>`
            : ""
        }
        ${
          detectedAgents.some((a) => a.installed)
            ? `<button class="btn btn-xs" data-action="attach-file-to-agent" data-path="${escapeHtml(
                fdata.path
              )}" data-name="${escapeHtml(fdata.name)}" title="附加此文件到 Claude Code / Codex 对话">📎→AI</button>`
            : ""
        }
        ${
          canAttachContext
            ? `<button class="btn btn-xs btn-primary" data-action="attach-file" data-path="${escapeHtml(
                fdata.path
              )}" data-name="${escapeHtml(fdata.name)}" title="附加到 Antigravity 对话">附加</button>`
            : ""
        }
        ${
          !fdata.isBinary && fdata.content !== undefined && !isNotebook
            ? `<button class="icon-btn" data-action="copy-content" title="复制内容">${ICONS.copy}</button>`
            : ""
        }
        ${
          isSplit && slot === "secondary"
            ? `<button class="icon-btn" data-action="wb-close-split" title="关闭右侧分屏">${ICONS.close}</button>`
            : ""
        }
      </div>
    </div>
  `;

  previewData = prevData;
  nbDoc = prevNb;
  nbDirty = prevDirty;

  return {
    html: `${subheadHtml}${stickySubbarHtml}${selBarHtml}<div class="preview-body" id="ft-preview-body-${slot}">${bodyHtml}</div>`,
    pdfTarget,
  };
}

function renderDockDirectionIcon(pos: DockPosition | TermDockPosition): string {
  const fill =
    pos === "top"
      ? `<rect x="2.2" y="2.2" width="11.6" height="4.4" rx="1" fill="currentColor" opacity="0.88"/>`
      : pos === "bottom"
      ? `<rect x="2.2" y="9.4" width="11.6" height="4.4" rx="1" fill="currentColor" opacity="0.88"/>`
      : pos === "left"
      ? `<rect x="2.2" y="2.2" width="4.6" height="11.6" rx="1" fill="currentColor" opacity="0.88"/>`
      : `<rect x="9.2" y="2.2" width="4.6" height="11.6" rx="1" fill="currentColor" opacity="0.88"/>`;
  return `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="1.5" y="1.5" width="13" height="13" rx="2" stroke="currentColor" stroke-width="1.35"/>${fill}</svg>`;
}

function closeDockPad(): void {
  dockPadState = null;
  const pad = document.getElementById("ft-dock-pad");
  if (pad) {
    pad.classList.remove("open");
    pad.innerHTML = "";
  }
}

function openDockPad(kind: "preview" | "term", anchorEl: HTMLElement): void {
  if (dockPadState && dockPadState.kind === kind) {
    closeDockPad();
    return;
  }
  const rect = anchorEl.getBoundingClientRect();
  dockPadState = { kind, x: rect.right, y: rect.bottom + 5 };
  const pad = document.getElementById("ft-dock-pad");
  if (!pad) return;

  const isPreview = kind === "preview";
  const cur = isPreview ? previewDock : termDock;
  const act = isPreview ? "dock-preview" : "dock-term";
  const title = isPreview ? "工作区停靠方向" : "终端停靠方向";

  pad.innerHTML = `
    <div class="ft-dock-pad-title">${escapeHtml(title)}</div>
    <div class="ft-dpad-grid">
      <span></span>
      <button class="ft-dpad-btn ${cur === "top" ? "active" : ""}" data-action="${act}" data-pos="top" title="顶部">↑</button>
      <span></span>
      <button class="ft-dpad-btn ${cur === "left" ? "active" : ""}" data-action="${act}" data-pos="left" title="左侧" ${
        isPreview ? "" : "disabled"
      }>←</button>
      <span class="ft-dpad-hub"><span class="ft-dpad-hub-dot"></span></span>
      <button class="ft-dpad-btn ${cur === "right" ? "active" : ""}" data-action="${act}" data-pos="right" title="右侧">→</button>
      <span></span>
      <button class="ft-dpad-btn ${cur === "bottom" ? "active" : ""}" data-action="${act}" data-pos="bottom" title="底部">↓</button>
      <span></span>
    </div>
  `;

  pad.classList.add("open");
  const padRect = pad.getBoundingClientRect();
  const left = Math.max(8, Math.min(rect.right - padRect.width, window.innerWidth - padRect.width - 8));
  const fitsBelow = rect.bottom + 6 + padRect.height <= window.innerHeight - 8;
  const top = fitsBelow
    ? rect.bottom + 5
    : Math.max(8, rect.top - padRect.height - 5);
  pad.style.left = `${left}px`;
  pad.style.top = `${top}px`;
}

function renderWorkbenchGroupTabBar(
  groupIdx: 0 | 1,
  tabs: WorkbenchTab[],
  activeId: string | null,
  isSplit: boolean
): string {
  const dockControls = `
    <button class="icon-btn dock-trigger-btn ${dockPadState?.kind === "preview" ? "open" : ""}"
            data-action="toggle-dock-pad"
            data-dock-kind="preview"
            title="切换停靠方向（点击打开方向盘）">${renderDockDirectionIcon(previewDock)}</button>
  `;

  return `
    <div class="wb-tabbar wb-group-tabbar" data-wb-drop-bar="${groupIdx}">
      ${
        groupIdx === 0
          ? `<div class="wb-tabbar-lead">
               <button class="icon-btn ${treeCollapsed ? "active" : ""}" data-action="toggle-tree-col" title="${
              treeCollapsed ? "展开文件树" : "折叠文件树（全宽阅读）"
            }">${ICONS.sidebar}</button>
               <span class="drag-grip" data-drag-dock="preview" title="按住拖动可停靠到 上 / 下 / 左 / 右">⋮⋮</span>
             </div>`
          : ""
      }
      <div class="wb-tabs-left" id="ft-wb-tabs-${groupIdx}" data-wb-drop-bar="${groupIdx}">
        ${tabs
          .map((t) => {
            const isAct = t.id === activeId;
            const iconHtml =
              t.kind === "agent"
                ? `<span style="width:12px;height:12px;display:inline-flex;color:${
                    t.agentId === "claude" ? "#d97757" : "#10a37f"
                  }">${t.agentId === "claude" ? ICONS.claude : ICONS.codex}</span>`
                : `<span style="width:12px;height:12px;display:inline-flex">${getNodeIcon(
                    { name: t.title, isDir: false },
                    false
                  )}</span>`;
            const dirtyMark = t.nbDirty ? "*" : "";
            const moveDirLabel = groupIdx === 0 ? "→" : "←";
            const moveDirTip = groupIdx === 0 ? "移到右侧分屏组" : "移到左侧分屏组";
            return `
              <div class="wb-tab ${isAct ? "active-group-tab" : ""}"
                   draggable="true"
                   data-drag-tab-id="${escapeHtml(t.id)}"
                   data-drag-grp="${groupIdx}"
                   data-action="wb-activate-tab"
                   data-tab-id="${escapeHtml(t.id)}"
                   title="${escapeHtml(t.path || t.title)}（可拖动排序或拖到分屏）">
                ${iconHtml}
                <span class="wb-tab-label">${escapeHtml(t.title)}${dirtyMark}</span>
                <button class="wb-tab-icon-btn" data-action="wb-move-tab" data-tab-id="${escapeHtml(
                  t.id
                )}" data-target-grp="${groupIdx === 0 ? "1" : "0"}" title="${moveDirTip}">${moveDirLabel}</button>
                <button class="wb-tab-icon-btn close" data-action="wb-close-tab" data-tab-id="${escapeHtml(
                  t.id
                )}" title="关闭标签">×</button>
              </div>
            `;
          })
          .join("")}
      </div>
      ${
        tabs.length >= 2
          ? `<div class="wb-tab-scroll-btns">
               <button class="wb-tab-scroll-btn" data-action="wb-scroll-tabs" data-grp="${groupIdx}" data-dir="-1" title="向左滚动标签栏">‹</button>
               <button class="wb-tab-scroll-btn" data-action="wb-scroll-tabs" data-grp="${groupIdx}" data-dir="1" title="向右滚动标签栏">›</button>
             </div>`
          : ""
      }
      <div class="preview-actions">
        ${
          groupIdx === 0
            ? `<button class="icon-btn" data-action="wb-split-right" data-grp="0" title="向右拆分当前编辑器（VS Code 分屏）">${ICONS.split}</button>`
            : `<button class="icon-btn active" data-action="wb-split-right" data-grp="1" title="合并右侧标签回左侧">${ICONS.split}</button>`
        }
        ${!isSplit || groupIdx === 1 ? dockControls : ""}
        <button class="icon-btn" data-action="wb-close-group" data-grp="${groupIdx}" title="${
    isSplit ? (groupIdx === 0 ? "关闭左侧组" : "关闭右侧组") : "关闭全部标签"
  }">${ICONS.close}</button>
      </div>
    </div>
  `;
}

function renderPreview(): void {
  const pane = document.getElementById("ft-preview-pane");
  if (!pane) return;

  normalizeWorkbenchGroups();
  syncLegacyFileAliases();

  const prevScrollPrimary = document.getElementById("ft-preview-body-primary")?.scrollTop ?? 0;
  const prevScrollSecondary = document.getElementById("ft-preview-body-secondary")?.scrollTop ?? 0;
  const prevTabsScroll0 = document.getElementById("ft-wb-tabs-0")?.scrollLeft ?? 0;
  const prevTabsScroll1 = document.getElementById("ft-wb-tabs-1")?.scrollLeft ?? 0;

  if (openTabs.length === 0) {
    pane.innerHTML = `
      <div class="preview-placeholder">
        <div>${escapeHtml(tr("emptyWorkbenchHint"))}</div>
      </div>
    `;
    return;
  }

  const g0Tabs = getGroupTabs(0);
  const g1Tabs = getGroupTabs(1);
  const isSplit = g1Tabs.length > 0;
  const primaryTab = getTab(primaryTabId) || g0Tabs[0];
  primaryTabId = primaryTab.id;
  const secondaryTab = isSplit ? getTab(secondaryTabId) || g1Tabs[0] : undefined;
  if (secondaryTab) secondaryTabId = secondaryTab.id;

  let pdfToMount: { b64: string; path: string; slot: "primary" | "secondary" } | undefined;

  let primaryInner = "";
  if (primaryTab.kind === "agent" && primaryTab.agentId) {
    primaryInner = renderAgentTabInner(primaryTab.agentId, false);
  } else {
    const r = renderFileTabInner(primaryTab, "primary", isSplit);
    primaryInner = r.html;
    if (r.pdfTarget) pdfToMount = r.pdfTarget;
  }

  let secondaryInner = "";
  if (secondaryTab) {
    if (secondaryTab.kind === "agent" && secondaryTab.agentId) {
      secondaryInner = renderAgentTabInner(secondaryTab.agentId, true);
    } else {
      const r = renderFileTabInner(secondaryTab, "secondary", true);
      secondaryInner = r.html;
      if (r.pdfTarget) pdfToMount = r.pdfTarget;
    }
  }

  pane.innerHTML = `
    <div class="wb-panes" id="ft-wb-panes">
      <div class="wb-pane ${focusedSlot === "primary" ? "focused-split" : ""}"
           data-wb-slot="primary"
           data-wb-drop-pane="0"
           style="${isSplit ? `flex:0 0 ${wbSplitPct}%` : ""}">
        ${renderWorkbenchGroupTabBar(0, g0Tabs, primaryTab.id, isSplit)}
        <div class="wb-pane-content">
          ${primaryInner}
        </div>
        <div class="wb-drop-overlay" data-wb-drop-overlay="0"></div>
      </div>
      ${
        secondaryTab
          ? `<div id="ft-wb-split-handle" class="wb-split-handle" title="拖动调整左右分屏宽度"></div>
             <div class="wb-pane ${focusedSlot === "secondary" ? "focused-split" : ""}"
                  data-wb-slot="secondary"
                  data-wb-drop-pane="1">
               ${renderWorkbenchGroupTabBar(1, g1Tabs, secondaryTab.id, true)}
               <div class="wb-pane-content">
                 ${secondaryInner}
               </div>
               <div class="wb-drop-overlay" data-wb-drop-overlay="1"></div>
             </div>`
          : ""
      }
    </div>
  `;

  const pBody = document.getElementById("ft-preview-body-primary");
  if (pBody && (!pdfToMount || pdfToMount.slot !== "primary")) pBody.scrollTop = prevScrollPrimary;
  const sBody = document.getElementById("ft-preview-body-secondary");
  if (sBody && (!pdfToMount || pdfToMount.slot !== "secondary")) sBody.scrollTop = prevScrollSecondary;

  const tabsStrip0 = document.getElementById("ft-wb-tabs-0");
  if (tabsStrip0) {
    tabsStrip0.scrollLeft = prevTabsScroll0;
    if (primaryTab.id !== lastScrolledPrimaryTabId) {
      lastScrolledPrimaryTabId = primaryTab.id;
      tabsStrip0
        .querySelector<HTMLElement>(".wb-tab.active-group-tab")
        ?.scrollIntoView({ inline: "nearest", block: "nearest" });
    }
  }
  const tabsStrip1 = document.getElementById("ft-wb-tabs-1");
  if (tabsStrip1 && secondaryTab) {
    tabsStrip1.scrollLeft = prevTabsScroll1;
    if (secondaryTab.id !== lastScrolledSecondaryTabId) {
      lastScrolledSecondaryTabId = secondaryTab.id;
      tabsStrip1
        .querySelector<HTMLElement>(".wb-tab.active-group-tab")
        ?.scrollIntoView({ inline: "nearest", block: "nearest" });
    }
  }

  for (const ag of ["claude", "codex"] as const) {
    const sc = document.getElementById(`ft-agent-scroll-${ag}`);
    if (sc && agentSessions[ag].messages.length > 0) {
      sc.scrollTop = sc.scrollHeight;
    }
  }

  if (pdfToMount) {
    const pagesEl = document.getElementById("ft-pdf-pages");
    const infoEl = document.getElementById("ft-pdf-info");
    if (pagesEl) {
      if (pdfHandle) {
        pdfHandle.destroy();
        pdfHandle = null;
      }
      const { b64, path: targetPath, slot: pdfSlot } = pdfToMount;
      const savedScrollTop =
        pendingPdfScrollRestore && pendingPdfScrollRestore.path === targetPath
          ? pendingPdfScrollRestore.scrollTop
          : lastRenderedPdfPath === targetPath
          ? pdfSlot === "primary"
            ? prevScrollPrimary
            : prevScrollSecondary
          : 0;
      pendingPdfScrollRestore = null;
      lastRenderedPdfPath = targetPath;

      void mountPdfViewer(pagesEl, b64, pdfScale, fetchPdfAsset)
        .then((handle) => {
          const curPrimary = getTab(primaryTabId);
          const curSecondary = getTab(secondaryTabId);
          if (curPrimary?.path !== targetPath && curSecondary?.path !== targetPath) {
            handle.destroy();
            return;
          }
          pdfHandle = handle;
          pdfAutoRetryCount.delete(targetPath);
          if (infoEl) infoEl.textContent = `共 ${handle.numPages} 页`;
          if (savedScrollTop > 0) {
            const pdfBody = document.getElementById(`ft-preview-body-${pdfSlot}`);
            if (pdfBody) {
              requestAnimationFrame(() => {
                pdfBody.scrollTop = savedScrollTop;
              });
            }
          }
        })
        .catch((err) => {
          const retries = pdfAutoRetryCount.get(targetPath) ?? 0;
          const tab = openTabs.find((t) => t.kind === "file" && t.path === targetPath);
          if (tab && retries < 2) {
            pdfAutoRetryCount.set(targetPath, retries + 1);
            window.setTimeout(() => {
              void refreshSingleOpenFileTab(tab, true);
            }, 900);
            return;
          }
          pagesEl.innerHTML = `<div class="banner error">PDF 渲染失败：${escapeHtml(
            err instanceof Error ? err.message : String(err)
          )}</div>`;
        });
    }
  } else {
    lastRenderedPdfPath = "";
  }
}

// --- Auto-Refresh Open Files (PDF, Code, Markdown, Images, Notebooks) ---
async function fetchPdfAsset(
  kind: "cMapUrl" | "standardFontDataUrl",
  filename: string
): Promise<Uint8Array> {
  const res = await callTool<{ dataBase64: string }>("ft_pdf_asset", { kind, filename });
  const bin = atob(res.dataBase64 || "");
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function refreshSingleOpenFileTab(tab: WorkbenchTab, silent = false): Promise<void> {
  if (tab.kind !== "file" || !tab.path) return;
  if (!openTabs.includes(tab)) return;
  if (mode === "remote" && (!remoteConnected || !activeRemote)) return;

  const targetPath = tab.path;
  const reqMode = mode;
  const reqHost = activeRemote?.host;

  try {
    const res = await callTool<FilePreviewResult>("ft_read_file", {
      mode: reqMode,
      path: targetPath,
      ...(reqMode === "remote" && activeRemote ? { remote: activeRemote } : {}),
    });
    if (mode !== reqMode || (reqMode === "remote" && activeRemote?.host !== reqHost)) return;
    if (!openTabs.includes(tab)) return;

    if (res.isNotebook && res.content) {
      if (tab.nbDirty) {
        const mtime = Math.round(res.mtimeMs || 0);
        if (tab.lastNotifiedMtimeMs !== mtime) {
          tab.lastNotifiedMtimeMs = mtime;
          showToast(tr("diskChangedDirty", { name: tab.title }));
        }
        return;
      }
      try {
        tab.nbDoc = parseNotebookContent(res.content);
        if (activeNbCellIdx >= tab.nbDoc.cells.length) {
          activeNbCellIdx = Math.max(0, tab.nbDoc.cells.length - 1);
        }
      } catch {
        // Keep current notebook if file is mid-write
        return;
      }
    }

    if (res.isPdf) {
      const slot: "primary" | "secondary" | null =
        primaryTabId === tab.id ? "primary" : secondaryTabId === tab.id ? "secondary" : null;
      if (slot) {
        const bodyEl = document.getElementById(`ft-preview-body-${slot}`);
        if (bodyEl) {
          pendingPdfScrollRestore = { slot, path: targetPath, scrollTop: bodyEl.scrollTop };
        }
      }
    }

    tab.fileData = res;
    tab.title = res.name;
    tab.fileError = undefined;
    tab.lastNotifiedMtimeMs = Math.round(res.mtimeMs || 0);

    // Sync updated file size/mtime into the file tree entry if visible
    const parentDir = targetPath.slice(0, Math.max(1, targetPath.lastIndexOf("/")));
    const siblings = childrenMap.get(parentDir);
    if (siblings) {
      const entry = siblings.find((e) => e.path === targetPath);
      if (entry && (entry.size !== res.size || entry.mtimeMs !== res.mtimeMs)) {
        entry.size = res.size;
        if (res.mtimeMs) entry.mtimeMs = res.mtimeMs;
        renderTree();
      }
    }

    const isVisible = primaryTabId === tab.id || secondaryTabId === tab.id;
    if (isVisible) {
      syncLegacyFileAliases();
      renderPreview();
      if (!silent) {
        showToast(tr("autoRefreshed", { name: res.name }));
      }
    }
  } catch {
    // Ignore transient read errors while external process writes file
  }
}

async function pollOpenFilesForChanges(): Promise<void> {
  if (fileWatchInFlight) return;
  if (detachedState) return;
  if (document.visibilityState !== "visible") return;
  if (mode === "remote" && (!remoteConnected || !activeRemote)) return;

  const watchTabs = openTabs.filter(
    (t) => t.kind === "file" && t.path && t.fileData && !t.fileLoading
  );
  const watchDirs: string[] = [];
  if (rootPath && childrenMap.has(rootPath) && !rootLoading) {
    watchDirs.push(rootPath);
    for (const d of expandedSet) {
      if (d !== rootPath && childrenMap.has(d) && !loadingSet.has(d)) {
        watchDirs.push(d);
        if (watchDirs.length >= 40) break;
      }
    }
  }
  if (watchTabs.length === 0 && watchDirs.length === 0) return;

  const reqMode = mode;
  const reqHost = activeRemote?.host;
  const allPaths = Array.from(new Set([...watchTabs.map((t) => t.path!), ...watchDirs])).slice(0, 80);
  fileWatchInFlight = true;
  try {
    const res = await callTool<StatFilesResult>("ft_stat_files", {
      mode: reqMode,
      paths: allPaths,
      ...(reqMode === "remote" && activeRemote ? { remote: activeRemote } : {}),
    });
    if (mode !== reqMode || (reqMode === "remote" && activeRemote?.host !== reqHost)) return;

    const changedTabs: WorkbenchTab[] = [];
    for (const tab of watchTabs) {
      const p = tab.path!;
      const st = res.stats?.[p];
      const cur = tab.fileData;
      if (!st || !st.exists || st.isDir || !cur) continue;
      // Skip 0-byte transient truncations during atomic/LaTeX rewrites
      if (st.size === 0 && cur.size > 0) continue;
      const prevMtime = Math.round(cur.mtimeMs || 0);
      const changed =
        (st.mtimeMs > 0 && prevMtime > 0 && Math.abs(st.mtimeMs - prevMtime) >= 1) ||
        st.size !== cur.size;
      if (!changed) continue;
      if (tab.nbDirty && tab.lastNotifiedMtimeMs === st.mtimeMs) continue;
      changedTabs.push(tab);
    }

    const changedDirs: string[] = [];
    let treeMutated = false;
    for (const d of watchDirs) {
      const st = res.stats?.[d];
      if (!st || !st.exists || !st.isDir) {
        if (d !== rootPath) {
          expandedSet.delete(d);
          childrenMap.delete(d);
          dirMtimeMap.delete(d);
          treeMutated = true;
        }
        continue;
      }
      const prevDirMtime = dirMtimeMap.get(d);
      if (prevDirMtime === undefined) {
        dirMtimeMap.set(d, st.mtimeMs);
      } else if (st.mtimeMs > 0 && Math.abs(st.mtimeMs - prevDirMtime) >= 1) {
        dirMtimeMap.set(d, st.mtimeMs);
        changedDirs.push(d);
      }
    }

    if (changedTabs.length > 0 || changedDirs.length > 0) {
      // Brief debounce so LaTeX / matplotlib / AI multi-chunk writes finish flushing
      await new Promise((r) => window.setTimeout(r, 220));
    }

    for (const d of changedDirs) {
      if (mode !== reqMode || (reqMode === "remote" && activeRemote?.host !== reqHost)) return;
      try {
        const listRes = await callTool<ListDirResult>("ft_list_dir", {
          mode: reqMode,
          path: d,
          showHidden: persisted.showHidden,
          ...(reqMode === "remote" && activeRemote ? { remote: activeRemote } : {}),
        });
        if (mode !== reqMode || (reqMode === "remote" && activeRemote?.host !== reqHost)) return;
        childrenMap.set(d, listRes.entries || []);
        if (d === rootPath) {
          totalRootCount = listRes.totalCount;
          rootTruncated = listRes.truncated;
        }
        treeMutated = true;
      } catch {
        // ignore transient dir read error
      }
    }

    if (treeMutated) {
      renderTree();
      renderTreeHeaderAndFooter();
    }

    for (const tab of changedTabs) {
      await refreshSingleOpenFileTab(tab, false);
    }
  } catch {
    // non-fatal background poll error
  } finally {
    fileWatchInFlight = false;
  }
}

function startFileAutoRefreshWatcher(): void {
  if (fileWatchTimer !== null) {
    window.clearTimeout(fileWatchTimer);
    fileWatchTimer = null;
  }
  const loop = async () => {
    await pollOpenFilesForChanges();
    const delay = mode === "remote" ? 3500 : 2000;
    fileWatchTimer = window.setTimeout(() => {
      void loop();
    }, delay);
  };
  fileWatchTimer = window.setTimeout(() => {
    void loop();
  }, 2500);
}

// --- Right-Click Context Menu & File Info Modal ---
function formatFullDateTime(ms?: number): string {
  if (!ms || ms <= 0) return "—";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "—";
  const pad = (v: number) => String(v).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes()
  )}:${pad(d.getSeconds())}`;
}

function closeContextMenu(): void {
  ctxMenuState = null;
  const menu = document.getElementById("ft-ctx-menu");
  if (menu) {
    menu.classList.remove("open");
    menu.innerHTML = "";
  }
}

function isArchiveFilename(name: string): boolean {
  const lower = name.toLowerCase();
  return [
    ".zip",
    ".tar.gz",
    ".tgz",
    ".tar.bz2",
    ".tbz2",
    ".tar.xz",
    ".txz",
    ".tar.zst",
    ".tzst",
    ".tar",
    ".gz",
    ".bz2",
    ".xz",
    ".7z",
    ".rar",
  ].some((ext) => lower.endsWith(ext));
}

function stripArchiveExtension(name: string): string {
  const lower = name.toLowerCase();
  const compound = [".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst"];
  for (const ext of compound) {
    if (lower.endsWith(ext) && name.length > ext.length) {
      return name.slice(0, -ext.length);
    }
  }
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : `${name}_extracted`;
}

function openContextMenu(st: ContextMenuState): void {
  ctxMenuState = st;
  const menu = document.getElementById("ft-ctx-menu");
  if (!menu) return;

  const isOpenFile = !st.isDir && openTabs.some((t) => t.kind === "file" && t.path === st.path);
  const hasRelPath = Boolean(rootPath && st.path.startsWith(rootPath.replace(/\/+$/, "") + "/"));
  const canExtract = !st.isDir && isArchiveFilename(st.name);
  menu.innerHTML = `
    <button class="ft-ctx-item" data-action="ctx-rename"><span>✏️</span><span>${escapeHtml(
      tr("ctxRename")
    )}</span></button>
    <button class="ft-ctx-item" data-action="ctx-compress"><span>📦</span><span>${escapeHtml(
      tr("ctxCompress")
    )}</span></button>
    ${
      canExtract
        ? `<button class="ft-ctx-item" data-action="ctx-extract"><span>📂</span><span>${escapeHtml(
            tr("ctxExtract")
          )}</span></button>`
        : ""
    }
    <div class="ft-ctx-sep"></div>
    <button class="ft-ctx-item" data-action="ctx-copy-name"><span>📄</span><span>${escapeHtml(
      tr("ctxCopyName")
    )}</span></button>
    <button class="ft-ctx-item" data-action="ctx-copy-path"><span>📋</span><span>${escapeHtml(
      tr("ctxCopyPath")
    )}</span></button>
    ${
      hasRelPath
        ? `<button class="ft-ctx-item" data-action="ctx-copy-relpath"><span>🔗</span><span>${escapeHtml(
            tr("ctxCopyRelPath")
          )}</span></button>`
        : ""
    }
    <div class="ft-ctx-sep"></div>
    <button class="ft-ctx-item" data-action="ctx-file-info"><span>ℹ</span><span>${escapeHtml(
      tr("ctxFileInfo")
    )}</span></button>
    ${
      isOpenFile
        ? `<button class="ft-ctx-item" data-action="ctx-reload-file"><span>↻</span><span>${escapeHtml(
            tr("ctxReload")
          )}</span></button>`
        : ""
    }
    <button class="ft-ctx-item" data-action="ctx-open-terminal"><span>⌘</span><span>${escapeHtml(
      tr("ctxOpenTerminal")
    )}</span></button>
    ${
      !st.isDir && canAttachContext
        ? `<button class="ft-ctx-item" data-action="ctx-attach-chat"><span>📎</span><span>${escapeHtml(
            tr("ctxAttachChat")
          )}</span></button>`
        : ""
    }
  `;

  menu.classList.add("open");
  const rect = menu.getBoundingClientRect();
  const maxX = Math.max(8, window.innerWidth - rect.width - 8);
  const maxY = Math.max(8, window.innerHeight - rect.height - 8);
  menu.style.left = `${Math.min(st.x, maxX)}px`;
  menu.style.top = `${Math.min(st.y, maxY)}px`;
}

function closeImgLightbox(): void {
  imgLightboxState = null;
  const lb = document.getElementById("ft-img-lightbox");
  if (lb) {
    lb.classList.remove("open");
    lb.innerHTML = "";
  }
}

function applyLightboxZoomInPlace(
  nextPct: number,
  anchorClientX?: number,
  anchorClientY?: number
): void {
  if (!imgLightboxState) return;
  const stage = document.getElementById("ft-lightbox-stage");
  const img = document.getElementById("ft-lightbox-img") as HTMLImageElement | null;
  const pctEl = document.getElementById("ft-lightbox-pct");
  if (!stage || !img) return;

  // Measure fit base width once if not captured yet
  if (imgLightboxState.baseW <= 0) {
    const curW = img.getBoundingClientRect().width;
    imgLightboxState.baseW = curW > 20 ? curW : img.naturalWidth || Math.max(320, stage.clientWidth - 40);
  }

  const prevW = img.getBoundingClientRect().width || imgLightboxState.baseW;
  const prevH = img.getBoundingClientRect().height || 1;
  const stageRect = stage.getBoundingClientRect();
  const relX =
    anchorClientX !== undefined
      ? (stage.scrollLeft + (anchorClientX - stageRect.left)) / Math.max(1, stage.scrollWidth)
      : 0.5;
  const relY =
    anchorClientY !== undefined
      ? (stage.scrollTop + (anchorClientY - stageRect.top)) / Math.max(1, stage.scrollHeight)
      : 0.5;

  if (nextPct === 0) {
    imgLightboxState.zoomPct = 0;
    img.style.width = "auto";
    img.style.height = "auto";
    img.style.maxWidth = "100%";
    img.style.maxHeight = "100%";
    if (pctEl) pctEl.textContent = "适应";
    stage.scrollLeft = 0;
    stage.scrollTop = 0;
    requestAnimationFrame(() => {
      if (imgLightboxState && imgLightboxState.zoomPct === 0) {
        const w = img.getBoundingClientRect().width;
        if (w > 20) imgLightboxState.baseW = w;
      }
    });
    return;
  }

  const clamped = Math.max(25, Math.min(500, Math.round(nextPct)));
  imgLightboxState.zoomPct = clamped;
  const targetW = Math.max(80, Math.round((imgLightboxState.baseW * clamped) / 100));
  img.style.maxWidth = "none";
  img.style.maxHeight = "none";
  img.style.width = `${targetW}px`;
  img.style.height = "auto";
  if (pctEl) pctEl.textContent = `${clamped}%`;

  // Keep cursor/center anchored after zoom
  if (prevW > 0 && prevH > 0) {
    const targetLeft =
      anchorClientX !== undefined
        ? relX * stage.scrollWidth - (anchorClientX - stageRect.left)
        : (stage.scrollWidth - stage.clientWidth) * 0.5;
    const targetTop =
      anchorClientY !== undefined
        ? relY * stage.scrollHeight - (anchorClientY - stageRect.top)
        : (stage.scrollHeight - stage.clientHeight) * 0.5;
    stage.scrollLeft = Math.max(0, targetLeft);
    stage.scrollTop = Math.max(0, targetTop);
  }
}

function renderImgLightbox(): void {
  const lb = document.getElementById("ft-img-lightbox");
  if (!lb) return;
  if (!imgLightboxState) {
    lb.classList.remove("open");
    lb.innerHTML = "";
    return;
  }
  const st = imgLightboxState;
  lb.innerHTML = `
    <div class="ft-lightbox-bar">
      <div class="ft-lightbox-controls">
        <button class="btn btn-xs" data-action="lb-zoom-out" title="缩小">−</button>
        <button class="btn btn-xs nb-img-zoom-pct" id="ft-lightbox-pct" data-action="lb-zoom-fit" title="还原适应窗口">适应</button>
        <button class="btn btn-xs" data-action="lb-zoom-in" title="放大">+</button>
        <button class="btn btn-xs" data-action="lb-zoom-100" title="100%">100%</button>
        <button class="btn btn-xs" data-action="lb-zoom-150" title="150%">150%</button>
        <button class="btn btn-xs" data-action="lb-zoom-200" title="200%">200%</button>
        <span class="ft-lightbox-hint">滚轮缩放 · 拖拽平移 · Esc 关闭</span>
      </div>
      <div class="ft-lightbox-controls">
        <button class="btn btn-xs" data-action="nb-copy-img" data-img-key="${escapeHtml(
          st.imgKey
        )}">📋 复制图片</button>
        <button class="icon-btn" data-action="lb-close" title="关闭 (Esc)">${ICONS.close}</button>
      </div>
    </div>
    <div class="ft-lightbox-stage" id="ft-lightbox-stage">
      <img id="ft-lightbox-img" style="max-width:100%;max-height:100%;width:auto;height:auto" src="data:${st.mimeType};base64,${escapeHtml(st.base64)}" />
    </div>
  `;
  lb.classList.add("open");
  requestAnimationFrame(() => {
    const img = document.getElementById("ft-lightbox-img") as HTMLImageElement | null;
    if (img && imgLightboxState) {
      const capture = () => {
        if (!imgLightboxState) return;
        const w = img.getBoundingClientRect().width;
        if (w > 20) imgLightboxState.baseW = w;
      };
      if (img.complete) capture();
      else img.addEventListener("load", capture, { once: true });
    }
  });
}

function updateInlineNbImageZoom(
  imgKey: string,
  nextPct: number,
  anchorClientX?: number,
  anchorClientY?: number
): void {
  const clamped = Math.max(25, Math.min(400, Math.round(nextPct)));
  if (clamped === 100) nbImageZoomPct.delete(imgKey);
  else nbImageZoomPct.set(imgKey, clamped);

  const cards = document.querySelectorAll<HTMLElement>("[data-nb-img-card]");
  for (const card of cards) {
    if (card.dataset.nbImgCard !== imgKey) continue;
    const viewport = card.querySelector<HTMLElement>(".nb-img-viewport");
    const img = card.querySelector<HTMLImageElement>(".nb-out-img");
    const pctBtn = card.querySelector<HTMLElement>(".nb-img-zoom-pct");
    if (!img) continue;

    // Capture true 100% rendered base width before first zoom so + always grows and - always shrinks!
    let baseW = nbImageBaseW.get(imgKey);
    if (!baseW || baseW < 20) {
      const curPct = nbImageZoomPct.get(imgKey) ?? 100;
      const curW = img.getBoundingClientRect().width;
      if (curW > 20) {
        baseW = Math.round(curW / ((card.classList.contains("zoomed") ? curPct : 100) / 100));
        nbImageBaseW.set(imgKey, baseW);
      } else {
        baseW = img.naturalWidth || 480;
        nbImageBaseW.set(imgKey, baseW);
      }
    }

    const vpRect = viewport?.getBoundingClientRect();
    const relX =
      viewport && vpRect && anchorClientX !== undefined
        ? (viewport.scrollLeft + (anchorClientX - vpRect.left)) / Math.max(1, viewport.scrollWidth)
        : 0.5;
    const relY =
      viewport && vpRect && anchorClientY !== undefined
        ? (viewport.scrollTop + (anchorClientY - vpRect.top)) / Math.max(1, viewport.scrollHeight)
        : 0.5;

    const isZoomed = clamped !== 100;
    card.classList.toggle("zoomed", isZoomed);
    if (pctBtn) pctBtn.textContent = `${clamped}%`;

    if (isZoomed) {
      const targetW = Math.max(80, Math.round((baseW * clamped) / 100));
      img.style.width = `${targetW}px`;
      img.style.height = "auto";
      img.style.maxWidth = "none";
      img.style.maxHeight = "none";
      if (viewport && vpRect) {
        viewport.scrollLeft = Math.max(
          0,
          anchorClientX !== undefined
            ? relX * viewport.scrollWidth - (anchorClientX - vpRect.left)
            : (viewport.scrollWidth - viewport.clientWidth) * 0.5
        );
        viewport.scrollTop = Math.max(
          0,
          anchorClientY !== undefined
            ? relY * viewport.scrollHeight - (anchorClientY - vpRect.top)
            : 0
        );
      }
    } else {
      img.style.width = "";
      img.style.height = "";
      img.style.maxWidth = "";
      img.style.maxHeight = "";
      if (viewport) {
        viewport.scrollLeft = 0;
        viewport.scrollTop = 0;
      }
    }
  }
}

function closeFileInfoModal(): void {
  fileInfoModalState = null;
  const modal = document.getElementById("ft-info-modal");
  if (modal) {
    modal.classList.remove("open");
    modal.innerHTML = "";
  }
}

function closeRenameModal(): void {
  renameModalState = null;
  const modal = document.getElementById("ft-rename-modal");
  if (modal) {
    modal.classList.remove("open");
    modal.innerHTML = "";
  }
}

function closeArchiveModal(): void {
  archiveModalState = null;
  const modal = document.getElementById("ft-archive-modal");
  if (modal) {
    modal.classList.remove("open");
    modal.innerHTML = "";
  }
}

function renderArchiveModal(): void {
  const modal = document.getElementById("ft-archive-modal");
  if (!modal) return;
  if (!archiveModalState) {
    modal.classList.remove("open");
    modal.innerHTML = "";
    return;
  }

  const st = archiveModalState;
  if (st.kind === "compress") {
    const formats: ArchiveFormat[] = st.isDir
      ? ["zip", "tar.gz", "tar.xz", "tar.bz2", "tar", "7z"]
      : ["zip", "tar.gz", "tar.xz", "tar.bz2", "tar", "gz", "7z"];
    modal.innerHTML = `
      <div class="ft-info-card" style="width:min(450px, 100%)">
        <div class="ft-info-head">
          <div class="ft-info-head-title">
            <span>📦</span>
            <span>${escapeHtml(tr("archiveCompressTitle"))}</span>
            <span style="color:var(--fg-3)">·</span>
            <span class="ft-info-head-name" title="${escapeHtml(st.sourceName)}">${escapeHtml(
              st.sourceName
            )}</span>
          </div>
          <button class="icon-btn" data-action="close-archive-modal" ${
            st.submitting ? "disabled" : ""
          }>${ICONS.close}</button>
        </div>
        <div class="ft-info-body">
          <div class="ft-archive-field">
            <span class="ft-archive-label">${escapeHtml(tr("archiveFormat"))}</span>
            <div class="ft-archive-pills">
              ${formats
                .map(
                  (f) =>
                    `<button class="ft-archive-pill ${st.format === f ? "active" : ""}" data-action="archive-set-fmt" data-fmt="${f}" ${
                      st.submitting ? "disabled" : ""
                    }>.${f}</button>`
                )
                .join("")}
            </div>
          </div>
          <div class="ft-archive-field">
            <label class="ft-archive-label" for="ft-archive-out-name">${escapeHtml(
              tr("archiveOutName")
            )}</label>
            <input id="ft-archive-out-name" class="text-input" value="${escapeHtml(
              st.outputName
            )}" ${st.submitting ? "disabled" : ""} />
          </div>
          <div class="ft-archive-field">
            <label class="ft-archive-label" for="ft-archive-out-dir">${escapeHtml(
              tr("archiveOutDir")
            )}</label>
            <input id="ft-archive-out-dir" class="text-input" value="${escapeHtml(
              st.outputDir
            )}" ${st.submitting ? "disabled" : ""} />
          </div>
          ${
            st.submitting
              ? `<div class="banner info" style="display:flex;align-items:center;gap:8px"><span class="spinner" style="width:12px;height:12px"></span><span>${escapeHtml(
                  tr("archiveCompressing")
                )}</span></div>`
              : ""
          }
          ${st.error ? `<div class="banner error">${escapeHtml(st.error)}</div>` : ""}
        </div>
        <div class="ft-info-foot">
          <button class="btn btn-xs" data-action="close-archive-modal" ${
            st.submitting ? "disabled" : ""
          }>${escapeHtml(tr("renameCancel"))}</button>
          <button class="btn btn-xs btn-primary" data-action="submit-archive" ${
            st.submitting ? "disabled" : ""
          }>${st.submitting ? "…" : `📦 ${escapeHtml(tr("archiveCompressBtn"))}`}</button>
        </div>
      </div>
    `;
    modal.classList.add("open");
    const inp = document.getElementById("ft-archive-out-name") as HTMLInputElement | null;
    if (inp && !st.submitting) inp.focus();
    return;
  }

  // Extract mode
  const stem = stripArchiveExtension(st.sourceName);
  const subPath = `${st.parentDir.replace(/\/+$/, "")}/${stem}`;
  const isCurrent = st.destDir.replace(/\/+$/, "") === st.parentDir.replace(/\/+$/, "");
  const isSub = st.destDir.replace(/\/+$/, "") === subPath;

  modal.innerHTML = `
    <div class="ft-info-card" style="width:min(460px, 100%)">
      <div class="ft-info-head">
        <div class="ft-info-head-title">
          <span>📂</span>
          <span>${escapeHtml(tr("archiveExtractTitle"))}</span>
          <span style="color:var(--fg-3)">·</span>
          <span class="ft-info-head-name" title="${escapeHtml(st.sourceName)}">${escapeHtml(
            st.sourceName
          )}</span>
        </div>
        <button class="icon-btn" data-action="close-archive-modal" ${
          st.submitting ? "disabled" : ""
        }>${ICONS.close}</button>
      </div>
      <div class="ft-info-body">
        <div class="ft-archive-field">
          <label class="ft-archive-label" for="ft-archive-dest-dir">${escapeHtml(
            tr("archiveDestDir")
          )}</label>
          <input id="ft-archive-dest-dir" class="text-input" value="${escapeHtml(st.destDir)}" ${
            st.submitting ? "disabled" : ""
          } />
        </div>
        <div class="ft-archive-pills">
          <button class="ft-archive-pill ${isCurrent ? "active" : ""}" data-action="archive-set-dest" data-dest="${escapeHtml(
            st.parentDir
          )}" ${st.submitting ? "disabled" : ""}>${escapeHtml(tr("archiveDestCurrent"))}</button>
          <button class="ft-archive-pill ${isSub ? "active" : ""}" data-action="archive-set-dest" data-dest="${escapeHtml(
            subPath
          )}" ${st.submitting ? "disabled" : ""}>${escapeHtml(
            tr("archiveDestSubfolder")
          )} (${escapeHtml(stem)}/)</button>
        </div>
        ${
          st.submitting
            ? `<div class="banner info" style="display:flex;align-items:center;gap:8px"><span class="spinner" style="width:12px;height:12px"></span><span>${escapeHtml(
                tr("archiveExtracting")
              )}</span></div>`
            : ""
        }
        ${st.error ? `<div class="banner error">${escapeHtml(st.error)}</div>` : ""}
      </div>
      <div class="ft-info-foot">
        <button class="btn btn-xs" data-action="close-archive-modal" ${
          st.submitting ? "disabled" : ""
        }>${escapeHtml(tr("renameCancel"))}</button>
        <button class="btn btn-xs btn-primary" data-action="submit-archive" ${
          st.submitting ? "disabled" : ""
        }>${st.submitting ? "…" : `📂 ${escapeHtml(tr("archiveExtractBtn"))}`}</button>
      </div>
    </div>
  `;
  modal.classList.add("open");
  const inp = document.getElementById("ft-archive-dest-dir") as HTMLInputElement | null;
  if (inp && !st.submitting) inp.focus();
}

function openCompressModal(sourcePath: string, sourceName: string, isDir: boolean): void {
  const parentDir = sourcePath.slice(0, Math.max(1, sourcePath.lastIndexOf("/"))) || rootPath;
  const defaultFmt: ArchiveFormat = "zip";
  archiveModalState = {
    kind: "compress",
    sourcePath,
    sourceName,
    isDir,
    parentDir,
    format: defaultFmt,
    outputName: `${sourceName}.${defaultFmt}`,
    outputDir: parentDir,
    destDir: parentDir,
    submitting: false,
  };
  renderArchiveModal();
}

function openExtractModal(archivePath: string, archiveName: string): void {
  const parentDir = archivePath.slice(0, Math.max(1, archivePath.lastIndexOf("/"))) || rootPath;
  archiveModalState = {
    kind: "extract",
    sourcePath: archivePath,
    sourceName: archiveName,
    isDir: false,
    parentDir,
    format: "zip",
    outputName: "",
    outputDir: parentDir,
    destDir: parentDir,
    submitting: false,
  };
  renderArchiveModal();
}

async function refreshTreeDirsIfLoaded(dirs: string[]): Promise<void> {
  const unique = Array.from(new Set(dirs.map((d) => d.replace(/\/+$/, "") || "/")));
  let changed = false;
  for (const d of unique) {
    if (!childrenMap.has(d)) continue;
    try {
      const listRes = await callTool<ListDirResult>("ft_list_dir", {
        mode,
        path: d,
        showHidden: persisted.showHidden,
        ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
      });
      childrenMap.set(d, listRes.entries || []);
      if (d === rootPath) {
        totalRootCount = listRes.totalCount;
        rootTruncated = listRes.truncated;
      }
      changed = true;
    } catch {
      // ignore
    }
  }
  if (changed) {
    renderTree();
    renderTreeHeaderAndFooter();
  }
}

async function submitArchiveModal(): Promise<void> {
  if (!archiveModalState || archiveModalState.submitting) return;
  const st = archiveModalState;

  if (st.kind === "compress") {
    const nameInp = document.getElementById("ft-archive-out-name") as HTMLInputElement | null;
    const dirInp = document.getElementById("ft-archive-out-dir") as HTMLInputElement | null;
    const outputName = (nameInp?.value || st.outputName).trim();
    const outputDir = (dirInp?.value || st.outputDir).trim() || st.parentDir;
    if (!outputName) {
      st.error = "请输入压缩包文件名";
      renderArchiveModal();
      return;
    }
    st.outputName = outputName;
    st.outputDir = outputDir;
    st.submitting = true;
    st.error = undefined;
    renderArchiveModal();
    try {
      const res = await callTool<{
        ok: boolean;
        outputPath: string;
        name: string;
        size: number;
      }>("ft_compress_path", {
        mode,
        sourcePath: st.sourcePath,
        format: st.format,
        outputDir,
        outputName,
        ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
      });
      closeArchiveModal();
      await refreshTreeDirsIfLoaded([outputDir, st.parentDir]);
      showToast(tr("archiveCompressDone", { name: res.name, size: formatSize(res.size) }));
    } catch (err) {
      if (archiveModalState) {
        archiveModalState.submitting = false;
        archiveModalState.error = err instanceof Error ? err.message : String(err);
        renderArchiveModal();
      }
    }
    return;
  }

  // Extract
  const destInp = document.getElementById("ft-archive-dest-dir") as HTMLInputElement | null;
  const destDir = (destInp?.value || st.destDir).trim() || st.parentDir;
  st.destDir = destDir;
  st.submitting = true;
  st.error = undefined;
  renderArchiveModal();
  try {
    const res = await callTool<{
      ok: boolean;
      destDir: string;
      archiveName: string;
      extractedCount?: number;
    }>("ft_extract_archive", {
      mode,
      archivePath: st.sourcePath,
      destDir,
      ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
    });
    const destParent = res.destDir.slice(0, Math.max(1, res.destDir.lastIndexOf("/"))) || rootPath;
    closeArchiveModal();
    await refreshTreeDirsIfLoaded([res.destDir, destParent, st.parentDir]);
    showToast(tr("archiveExtractDone", { dir: res.destDir }));
  } catch (err) {
    if (archiveModalState) {
      archiveModalState.submitting = false;
      archiveModalState.error = err instanceof Error ? err.message : String(err);
      renderArchiveModal();
    }
  }
}

function renderRenameModal(): void {
  const modal = document.getElementById("ft-rename-modal");
  if (!modal) return;
  if (!renameModalState) {
    modal.classList.remove("open");
    modal.innerHTML = "";
    return;
  }
  const st = renameModalState;
  modal.innerHTML = `
    <div class="ft-info-card" style="width:min(400px, 100%)">
      <div class="ft-info-head">
        <div class="ft-info-head-title">
          <span>✏️</span>
          <span>${escapeHtml(tr("renameTitle"))}</span>
        </div>
        <button class="icon-btn" data-action="close-rename-modal" title="${escapeHtml(
          tr("renameCancel")
        )}">${ICONS.close}</button>
      </div>
      <div class="ft-info-body">
        <label style="font-size:11.5px;color:var(--fg-2)" for="ft-rename-input">${escapeHtml(
          tr("renameLabel")
        )}</label>
        <input id="ft-rename-input" class="text-input" value="${escapeHtml(st.oldName)}" ${
          st.submitting ? "disabled" : ""
        } />
        ${st.error ? `<div class="banner error">${escapeHtml(st.error)}</div>` : ""}
      </div>
      <div class="ft-info-foot">
        <button class="btn btn-xs" data-action="close-rename-modal" ${
          st.submitting ? "disabled" : ""
        }>${escapeHtml(tr("renameCancel"))}</button>
        <button class="btn btn-xs btn-primary" data-action="submit-rename" ${
          st.submitting ? "disabled" : ""
        }>${st.submitting ? "…" : escapeHtml(tr("renameConfirm"))}</button>
      </div>
    </div>
  `;
  modal.classList.add("open");
  const inp = document.getElementById("ft-rename-input") as HTMLInputElement | null;
  if (inp && !st.submitting) {
    inp.focus();
    const dotIdx = !st.isDir ? st.oldName.lastIndexOf(".") : -1;
    if (dotIdx > 0) inp.setSelectionRange(0, dotIdx);
    else inp.select();
  }
}

function openRenameModal(targetPath: string, oldName: string, isDir: boolean): void {
  renameModalState = { path: targetPath, oldName, isDir, submitting: false };
  renderRenameModal();
}

async function submitRenameModal(): Promise<void> {
  if (!renameModalState || renameModalState.submitting) return;
  const inp = document.getElementById("ft-rename-input") as HTMLInputElement | null;
  const newName = (inp?.value || "").trim();
  if (!newName) {
    renameModalState.error = "请输入新名称";
    renderRenameModal();
    return;
  }
  if (newName === renameModalState.oldName) {
    closeRenameModal();
    return;
  }

  const { path: oldPath, isDir } = renameModalState;
  renameModalState.submitting = true;
  renameModalState.error = undefined;
  renderRenameModal();

  try {
    const res = await callTool<{ ok: boolean; oldPath: string; newPath: string; name: string }>(
      "ft_rename_path",
      {
        mode,
        path: oldPath,
        newName,
        ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
      }
    );

    const newPath = res.newPath;
    // Update open tabs pointing to renamed file or inside renamed folder
    const oldPrefix = oldPath.replace(/\/+$/, "") + "/";
    const newPrefix = newPath.replace(/\/+$/, "") + "/";
    let tabsUpdated = false;
    for (const tab of openTabs) {
      if (tab.kind !== "file" || !tab.path) continue;
      if (tab.path === oldPath) {
        tab.path = newPath;
        tab.title = res.name;
        if (tab.fileData) {
          tab.fileData.path = newPath;
          tab.fileData.name = res.name;
        }
        tabsUpdated = true;
      } else if (isDir && tab.path.startsWith(oldPrefix)) {
        tab.path = newPrefix + tab.path.slice(oldPrefix.length);
        if (tab.fileData) tab.fileData.path = tab.path;
        tabsUpdated = true;
      }
    }
    if (selectedPath === oldPath) selectedPath = newPath;
    else if (isDir && selectedPath && selectedPath.startsWith(oldPrefix)) {
      selectedPath = newPrefix + selectedPath.slice(oldPrefix.length);
    }

    // Update expanded directories & children cache for renamed folder
    if (isDir) {
      const nextExpanded = new Set<string>();
      for (const d of expandedSet) {
        if (d === oldPath) nextExpanded.add(newPath);
        else if (d.startsWith(oldPrefix)) nextExpanded.add(newPrefix + d.slice(oldPrefix.length));
        else nextExpanded.add(d);
      }
      expandedSet.clear();
      for (const d of nextExpanded) expandedSet.add(d);

      const remapped = new Map<string, TreeEntry[]>();
      for (const [k, v] of childrenMap.entries()) {
        const nk = k === oldPath ? newPath : k.startsWith(oldPrefix) ? newPrefix + k.slice(oldPrefix.length) : k;
        remapped.set(
          nk,
          v.map((entry) =>
            entry.path.startsWith(oldPrefix)
              ? { ...entry, path: newPrefix + entry.path.slice(oldPrefix.length) }
              : entry
          )
        );
      }
      childrenMap.clear();
      for (const [k, v] of remapped.entries()) childrenMap.set(k, v);
      dirMtimeMap.clear();
    }

    // Refresh parent directory listing immediately
    const parentDir = oldPath.slice(0, Math.max(1, oldPath.lastIndexOf("/")));
    if (childrenMap.has(parentDir)) {
      try {
        const listRes = await callTool<ListDirResult>("ft_list_dir", {
          mode,
          path: parentDir,
          showHidden: persisted.showHidden,
          ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
        });
        childrenMap.set(parentDir, listRes.entries || []);
        if (parentDir === rootPath) {
          totalRootCount = listRes.totalCount;
          rootTruncated = listRes.truncated;
        }
      } catch {
        // watcher will catch up if needed
      }
    }

    closeRenameModal();
    renderTree();
    renderTreeHeaderAndFooter();
    if (tabsUpdated) {
      syncLegacyFileAliases();
      renderPreview();
      scheduleSaveWorkspaceSnapshot();
    }
    showToast(tr("renameSuccess", { name: res.name }));
  } catch (err) {
    if (renameModalState) {
      renameModalState.submitting = false;
      renameModalState.error = err instanceof Error ? err.message : String(err);
      renderRenameModal();
    }
  }
}

function renderFileInfoModal(): void {
  const modal = document.getElementById("ft-info-modal");
  if (!modal) return;
  if (!fileInfoModalState) {
    modal.classList.remove("open");
    modal.innerHTML = "";
    return;
  }

  const st = fileInfoModalState;
  let bodyHtml = "";
  if (st.loading) {
    bodyHtml = `<div class="preview-placeholder" style="min-height:110px"><span class="spinner"></span><span>${escapeHtml(
      tr("infoLoading")
    )}</span></div>`;
  } else if (st.error) {
    bodyHtml = `<div class="banner error">${escapeHtml(st.error)}</div>`;
  } else if (st.info) {
    const info = st.info;
    const typeLabel =
      info.type === "dir"
        ? tr("infoTypeDir")
        : info.type === "symlink"
        ? tr("infoTypeSymlink")
        : `${tr("infoTypeFile")}${info.extension ? ` (${info.extension})` : ""}`;
    const sizeText = `${formatSize(info.size)} (${info.size.toLocaleString()} B)`;
    const rows: Array<[string, string, boolean?]> = [
      [tr("infoType"), typeLabel],
      [tr("infoSize"), sizeText, true],
    ];
    if (typeof info.lineCount === "number") {
      rows.push([tr("infoLines"), info.lineCount.toLocaleString(), true]);
    }
    if (typeof info.childCount === "number") {
      rows.push([tr("infoChildren"), info.childCount.toLocaleString(), true]);
    }
    rows.push([tr("infoPermissions"), `${info.permissions} (${info.modeOctal})`, true]);
    if (info.owner || info.group) {
      rows.push([tr("infoOwner"), [info.owner, info.group].filter(Boolean).join(" : "), true]);
    }
    rows.push([tr("infoModified"), formatFullDateTime(info.mtimeMs), true]);
    if (info.birthtimeMs) {
      rows.push([tr("infoCreated"), formatFullDateTime(info.birthtimeMs), true]);
    }
    rows.push([tr("infoAccessed"), formatFullDateTime(info.atimeMs), true]);
    if (info.symlinkTarget) {
      rows.push([tr("infoSymlinkTarget"), info.symlinkTarget, true]);
    }

    bodyHtml = `
      <div class="ft-info-grid">
        <div class="ft-info-k">${escapeHtml(tr("infoLocation"))}</div>
        <div class="ft-info-v mono ft-info-path-row">
          <span style="flex:1">${escapeHtml(
            info.mode === "remote" && info.host ? `${info.host}:${info.path}` : info.path
          )}</span>
          <button class="mini-btn" data-action="copy-path" data-path="${escapeHtml(
            info.path
          )}" title="${escapeHtml(tr("ctxCopyPath"))}">${ICONS.copy}</button>
        </div>
        ${rows
          .map(
            ([k, v, mono]) => `
          <div class="ft-info-k">${escapeHtml(k)}</div>
          <div class="ft-info-v${mono ? " mono" : ""}">${escapeHtml(v)}</div>
        `
          )
          .join("")}
      </div>
    `;
  }

  modal.innerHTML = `
    <div class="ft-info-card">
      <div class="ft-info-head">
        <div class="ft-info-head-title">
          <span>ℹ</span>
          <span>${escapeHtml(tr("infoTitle"))}</span>
          <span style="color:var(--fg-3)">·</span>
          <span class="ft-info-head-name" title="${escapeHtml(st.name)}">${escapeHtml(st.name)}</span>
        </div>
        <button class="icon-btn" data-action="close-file-info" title="${escapeHtml(
          tr("infoClose")
        )}">${ICONS.close}</button>
      </div>
      <div class="ft-info-body">${bodyHtml}</div>
      <div class="ft-info-foot">
        <button class="btn btn-xs btn-primary" data-action="close-file-info">${escapeHtml(
          tr("infoClose")
        )}</button>
      </div>
    </div>
  `;
  modal.classList.add("open");
}

async function openFileInfoModal(targetPath: string, name?: string): Promise<void> {
  const displayName = name || targetPath.split("/").filter(Boolean).pop() || targetPath;
  fileInfoModalState = { loading: true, path: targetPath, name: displayName };
  renderFileInfoModal();
  try {
    const info = await callTool<FileInfoResult>("ft_file_info", {
      mode,
      path: targetPath,
      ...(mode === "remote" && activeRemote ? { remote: activeRemote } : {}),
    });
    if (!fileInfoModalState || fileInfoModalState.path !== targetPath) return;
    fileInfoModalState = { loading: false, path: targetPath, name: info.name, info };
    renderFileInfoModal();
  } catch (err) {
    if (!fileInfoModalState || fileInfoModalState.path !== targetPath) return;
    fileInfoModalState = {
      loading: false,
      path: targetPath,
      name: displayName,
      error: err instanceof Error ? err.message : String(err),
    };
    renderFileInfoModal();
  }
}

// --- GitHub Update Checker & 1-Click Updater ---
function scheduleAutoUpdateCheck(): void {
  if (updateAutoCheckScheduled) return;
  updateAutoCheckScheduled = true;
  const lastCheck = persisted.lastUpdateCheckMs || 0;
  const fourHoursMs = 4 * 60 * 60 * 1000;
  if (Date.now() - lastCheck < fourHoursMs) return;
  window.setTimeout(() => {
    void checkGithubUpdates(false);
  }, 3000);
}

function closeUpdateModal(): void {
  updateModalOpen = false;
  const modal = document.getElementById("ft-update-modal");
  if (modal) {
    modal.classList.remove("open");
    modal.innerHTML = "";
  }
}

function renderUpdateModal(): void {
  const modal = document.getElementById("ft-update-modal");
  if (!modal) return;
  if (!updateModalOpen || !availableUpdate) {
    modal.classList.remove("open");
    modal.innerHTML = "";
    return;
  }

  const u = availableUpdate;
  const curLabel = u.currentCommit ? `v${u.currentVersion} (${u.currentCommit})` : `v${u.currentVersion}`;
  const latestLabel = u.latestVersion
    ? u.latestCommit
      ? `${u.latestVersion} (${u.latestCommit})`
      : u.latestVersion
    : u.releaseTitle || u.latestCommit || "latest";

  const notesHtml = u.releaseNotes
    ? `<div class="ft-update-notes md-view">${renderMarkdownSafe(u.releaseNotes)}</div>`
    : `<div class="ft-update-notes">
        <ul class="ft-update-highlights">
          ${(u.highlights.length > 0 ? u.highlights : [latestLabel])
            .map((h) => `<li>${escapeHtml(h)}</li>`)
            .join("")}
        </ul>
      </div>`;

  const statusHtml = updateApplying
    ? `<div class="banner info" style="display:flex;align-items:center;gap:8px"><span class="spinner" style="width:12px;height:12px"></span><span>${escapeHtml(
        tr("updateApplying")
      )}</span></div>`
    : updateApplyResult?.ok
    ? `<div class="banner" style="background:var(--success-bg);color:var(--success);border:1px solid color-mix(in srgb, var(--success) 40%, transparent)">✅ ${escapeHtml(
        tr("updateDoneBanner", {
          ver: updateApplyResult.newCommit
            ? `v${updateApplyResult.newVersion || u.currentVersion} (${updateApplyResult.newCommit})`
            : `v${updateApplyResult.newVersion || latestLabel}`,
        })
      )}</div>`
    : updateApplyResult && !updateApplyResult.ok
    ? `<div class="banner error">${escapeHtml(updateApplyResult.error || "Update failed")}</div>`
    : "";

  const footHtml = updateApplyResult?.ok
    ? `
      <div class="ft-update-foot">
        <span></span>
        <div class="ft-update-foot-right">
          <button class="btn btn-xs" data-action="update-close">${escapeHtml(tr("infoClose"))}</button>
          <button class="btn btn-xs btn-primary" data-action="update-reload">${escapeHtml(
            tr("updateReloadBtn")
          )}</button>
        </div>
      </div>
    `
    : `
      <div class="ft-update-foot">
        <button class="btn btn-xs" data-action="update-ignore" ${
          updateApplying ? "disabled" : ""
        }>${escapeHtml(tr("updateIgnoreBtn"))}</button>
        <div class="ft-update-foot-right">
          <button class="btn btn-xs" data-action="update-close" ${
            updateApplying ? "disabled" : ""
          }>${escapeHtml(tr("updateLaterBtn"))}</button>
          <button class="btn btn-xs btn-primary" data-action="update-apply" ${
            updateApplying ? "disabled" : ""
          }>${escapeHtml(tr("updateApplyBtn"))}</button>
        </div>
      </div>
    `;

  modal.innerHTML = `
    <div class="ft-info-card ft-update-card">
      <div class="ft-info-head">
        <div class="ft-info-head-title">
          <span>✨</span>
          <span>${escapeHtml(tr("updateModalTitle"))}</span>
          <span style="color:var(--fg-3);font-weight:400;font-size:11px">${escapeHtml(u.repo)}</span>
        </div>
        <button class="icon-btn" data-action="update-close" title="${escapeHtml(tr("infoClose"))}">${
    ICONS.close
  }</button>
      </div>
      <div class="ft-info-body">
        <div class="ft-update-ver-row">
          <span>${escapeHtml(tr("updateCurrent"))}:</span>
          <span class="ft-update-ver-badge">${escapeHtml(curLabel)}</span>
          <span style="color:var(--fg-3)">→</span>
          <span>${escapeHtml(tr("updateLatest"))}:</span>
          <span class="ft-update-ver-badge latest">${escapeHtml(latestLabel)}</span>
        </div>
        <div class="ft-update-section-title">${escapeHtml(tr("updateWhatsNew"))}</div>
        ${notesHtml}
        ${
          u.releaseUrl
            ? `<button class="ft-update-link" data-action="update-open-github">${escapeHtml(
                tr("updateViewGithub")
              )}</button>`
            : ""
        }
        ${statusHtml}
      </div>
      ${footHtml}
    </div>
  `;
  modal.classList.add("open");
}

async function checkGithubUpdates(manual: boolean): Promise<void> {
  if (updateChecking) return;
  updateChecking = true;
  if (manual) renderInstanceBar();
  try {
    const res = await callTool<UpdateCheckResult>("ft_check_update", { force: manual });
    if (!res.ok) {
      if (manual) showToast(tr("updateCheckFailed", { err: res.error || "network" }));
      return;
    }
    persisted.lastUpdateCheckMs = Date.now();
    if (res.hasUpdate && res.updateId) {
      availableUpdate = res;
      updateApplyResult = null;
      const isIgnored = !manual && res.updateId === persisted.ignoredUpdateId;
      renderInstanceBar();
      if (manual) {
        updateModalOpen = true;
        renderUpdateModal();
      } else if (!isIgnored) {
        showToast(
          tr("updateFoundToast", {
            ver: res.latestVersion || res.latestCommit || "new",
          })
        );
      }
    } else {
      availableUpdate = null;
      renderInstanceBar();
      if (manual) {
        const curVer = res.currentCommit
          ? `v${res.currentVersion} · ${res.currentCommit}`
          : `v${res.currentVersion}`;
        showToast(tr("updateUpToDate", { ver: curVer }));
      }
    }
  } catch (err) {
    if (manual) {
      showToast(
        tr("updateCheckFailed", { err: err instanceof Error ? err.message : String(err) })
      );
    }
  } finally {
    updateChecking = false;
    renderInstanceBar();
  }
}

async function applyAvailableUpdate(): Promise<void> {
  if (!availableUpdate || updateApplying) return;
  updateApplying = true;
  updateApplyResult = null;
  renderUpdateModal();
  try {
    const ref =
      availableUpdate.source === "release" && availableUpdate.latestVersion
        ? availableUpdate.latestVersion
        : "main";
    const res = await callTool<UpdateApplyResult>("ft_apply_update", { targetRef: ref });
    updateApplyResult = res;
    if (res.ok) {
      availableUpdate = { ...availableUpdate, hasUpdate: false };
      renderInstanceBar();
    }
  } catch (err) {
    updateApplyResult = {
      ok: false,
      method: availableUpdate.installMethod,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    updateApplying = false;
    renderUpdateModal();
  }
}

async function ignoreCurrentUpdate(): Promise<void> {
  if (!availableUpdate?.updateId) {
    closeUpdateModal();
    return;
  }
  const id = availableUpdate.updateId;
  persisted.ignoredUpdateId = id;
  closeUpdateModal();
  renderInstanceBar();
  await persistPatch({ ignoredUpdateId: id });
  showToast(tr("updateIgnoredToast"));
}

function renderTerminalHeader(): void {
  const header = document.getElementById("ft-term-header");
  if (!header) return;
  const tabs = termManager.getTabs();
  const active = termManager.getActiveTab();

  header.innerHTML = `
    <div class="term-tabs">
      <span class="drag-grip" data-drag-dock="term" title="按住拖动可将终端区停靠到 上 / 下 / 右">⋮⋮</span>
      ${tabs
        .map(
          (t) => `
        <div class="term-tab ${active?.sessionId === t.sessionId ? "active" : ""}"
             data-action="term-activate"
             data-sid="${escapeHtml(t.sessionId)}"
             title="${escapeHtml(t.cwd)}">
          <span class="term-tab-dot ${t.alive ? "" : "dead"}"></span>
          <span>${escapeHtml(t.title)}</span>
          <button class="term-tab-close" data-action="term-close-tab" data-sid="${escapeHtml(
            t.sessionId
          )}" title="关闭此终端">×</button>
        </div>
      `
        )
        .join("")}
      <button class="icon-btn" data-action="term-new-tab" title="在当前目录新建终端标签页">+</button>
    </div>
    <div class="term-actions">
      <button class="icon-btn dock-trigger-btn ${dockPadState?.kind === "term" ? "open" : ""}"
              data-action="toggle-dock-pad"
              data-dock-kind="term"
              title="切换终端停靠方向（点击打开方向盘）">${renderDockDirectionIcon(termDock)}</button>
      <button class="btn btn-xs" data-action="term-cd-root" title="切换到当前浏览目录">cd</button>
      <button class="btn btn-xs" data-action="term-ctrl-c" title="发送 Ctrl+C">^C</button>
      <button class="icon-btn" data-action="term-hide" title="隐藏终端区">−</button>
      <button class="icon-btn btn-danger" data-action="term-close-all" title="关闭全部终端">${ICONS.close}</button>
    </div>
  `;
}

function renderAll(includePreview = false): void {
  renderInstanceBar();
  renderDetachedView();
  if (detachedState) return;
  renderTreeHeaderAndFooter();
  renderTree();
  syncWorkspaceLayout();
  syncDrawerVisibility();
  renderTerminalHeader();
  if (includePreview) renderPreview();
}

// --- Draggable Split, Workbench Split, Terminal Resize, and 4-Way Drag-to-Dock ---
function bindDragHandles(): void {
  let dragTarget: "split" | "wb-split" | "term" | "dock-preview" | "dock-term" | null = null;
  let hoveredDockZone: string | null = null;

  function showDockOverlay(kind: "preview" | "term"): void {
    const overlay = document.getElementById("ft-dock-overlay");
    if (!overlay) return;
    overlay.classList.add("active");
    const leftZone = overlay.querySelector<HTMLElement>(".dock-zone-left");
    if (leftZone) leftZone.style.display = kind === "preview" ? "flex" : "none";
  }

  function hideDockOverlay(): void {
    const overlay = document.getElementById("ft-dock-overlay");
    if (!overlay) return;
    overlay.classList.remove("active");
    overlay.querySelectorAll(".dock-zone").forEach((z) => z.classList.remove("hover"));
    hoveredDockZone = null;
  }

  document.addEventListener("mousedown", (ev) => {
    const target = ev.target as HTMLElement;
    const dockGrip = target.closest<HTMLElement>("[data-drag-dock]");
    if (dockGrip) {
      const kind = dockGrip.dataset.dragDock;
      if (kind === "preview" || kind === "term") {
        dragTarget = kind === "preview" ? "dock-preview" : "dock-term";
        document.body.style.userSelect = "none";
        showDockOverlay(kind);
        ev.preventDefault();
        return;
      }
    }
    if (target.id === "ft-split-handle") {
      dragTarget = "split";
      target.classList.add("dragging");
      document.body.style.userSelect = "none";
      ev.preventDefault();
    } else if (target.id === "ft-wb-split-handle") {
      dragTarget = "wb-split";
      target.classList.add("dragging");
      document.body.style.userSelect = "none";
      ev.preventDefault();
    } else if (target.id === "ft-term-handle") {
      dragTarget = "term";
      target.classList.add("dragging");
      document.body.style.userSelect = "none";
      ev.preventDefault();
    }
  });

  document.addEventListener("mousemove", (ev) => {
    if (!dragTarget) return;

    if (dragTarget === "dock-preview" || dragTarget === "dock-term") {
      const overlay = document.getElementById("ft-dock-overlay");
      if (!overlay) return;
      hoveredDockZone = null;
      overlay.querySelectorAll<HTMLElement>(".dock-zone").forEach((zone) => {
        if (zone.style.display === "none") return;
        const r = zone.getBoundingClientRect();
        const inside =
          ev.clientX >= r.left &&
          ev.clientX <= r.right &&
          ev.clientY >= r.top &&
          ev.clientY <= r.bottom;
        zone.classList.toggle("hover", inside);
        if (inside) hoveredDockZone = zone.dataset.dockTarget || null;
      });
      return;
    }

    if (dragTarget === "split") {
      const ws = document.getElementById("ft-workspace");
      if (!ws) return;
      const rect = ws.getBoundingClientRect();
      if (previewDock === "right") {
        previewSizePct = Math.round(
          Math.max(20, Math.min(84, ((rect.right - ev.clientX) / rect.width) * 100))
        );
      } else if (previewDock === "left") {
        previewSizePct = Math.round(
          Math.max(20, Math.min(84, ((ev.clientX - rect.left) / rect.width) * 100))
        );
      } else if (previewDock === "bottom") {
        previewSizePct = Math.round(
          Math.max(18, Math.min(84, ((rect.bottom - ev.clientY) / rect.height) * 100))
        );
      } else {
        previewSizePct = Math.round(
          Math.max(18, Math.min(84, ((ev.clientY - rect.top) / rect.height) * 100))
        );
      }
      syncWorkspaceLayout();
    } else if (dragTarget === "wb-split") {
      const panesEl = document.getElementById("ft-wb-panes");
      if (!panesEl) return;
      const rect = panesEl.getBoundingClientRect();
      wbSplitPct = Math.round(
        Math.max(22, Math.min(78, ((ev.clientX - rect.left) / rect.width) * 100))
      );
      const pri = panesEl.querySelector<HTMLElement>('[data-wb-slot="primary"]');
      if (pri) pri.style.flex = `0 0 ${wbSplitPct}%`;
    } else if (dragTarget === "term") {
      const stage = document.getElementById("ft-main-stage");
      if (!stage) return;
      const rect = stage.getBoundingClientRect();
      if (termDock === "bottom") {
        termDrawerSizePx = Math.round(
          Math.max(120, Math.min(rect.height * 0.75, rect.bottom - ev.clientY))
        );
      } else if (termDock === "top") {
        termDrawerSizePx = Math.round(
          Math.max(120, Math.min(rect.height * 0.75, ev.clientY - rect.top))
        );
      } else {
        termDrawerSizePx = Math.round(
          Math.max(180, Math.min(rect.width * 0.75, rect.right - ev.clientX))
        );
      }
      syncDrawerVisibility();
    }
  });

  document.addEventListener("mouseup", () => {
    if (!dragTarget) return;
    if (dragTarget === "dock-preview") {
      if (hoveredDockZone && ["top", "bottom", "left", "right"].includes(hoveredDockZone)) {
        setPreviewDock(hoveredDockZone as DockPosition);
      }
      hideDockOverlay();
    } else if (dragTarget === "dock-term") {
      if (hoveredDockZone && ["top", "bottom", "right"].includes(hoveredDockZone)) {
        setTermDock(hoveredDockZone as TermDockPosition);
      }
      hideDockOverlay();
    } else if (dragTarget === "term") {
      termManager.fitActive();
    }
    document.getElementById("ft-split-handle")?.classList.remove("dragging");
    document.getElementById("ft-wb-split-handle")?.classList.remove("dragging");
    document.getElementById("ft-term-handle")?.classList.remove("dragging");
    document.body.style.userSelect = "";
    dragTarget = null;
  });

  window.addEventListener("resize", () => {
    syncWorkspaceLayout();
    if (termDrawerOpen) termManager.fitActive();
  });
}

// --- Delegated Events ---
function bindEvents(): void {
  const rootEl = document.getElementById("root");
  if (!rootEl) return;

  rootEl.addEventListener("click", (ev) => {
    const target = ev.target as HTMLElement;

    // Track focused split pane on click
    const slotEl = target.closest<HTMLElement>("[data-wb-slot]");
    if (slotEl && secondaryTabId) {
      const slot = slotEl.dataset.wbSlot as "primary" | "secondary";
      if (slot && slot !== focusedSlot) {
        focusedSlot = slot;
        const tab = getTab(slot === "secondary" ? secondaryTabId : primaryTabId);
        if (tab?.kind === "agent" && tab.agentId) activeChatAgentId = tab.agentId;
        syncLegacyFileAliases();
        document.querySelectorAll(".wb-pane.focused-split").forEach((el) => el.classList.remove("focused-split"));
        slotEl.classList.add("focused-split");
      }
    }

    // Clicking inside any notebook cell selects it as active cell (for ▶当前 / ▶↓自此以后 / ↑▶以上)
    const nbCellEl = target.closest<HTMLElement>("[data-nb-select]");
    if (nbCellEl && !target.closest("[data-action]")) {
      const idx = Number(nbCellEl.dataset.nbSelect);
      if (Number.isInteger(idx) && idx !== activeNbCellIdx) {
        activeNbCellIdx = idx;
        // Update active highlight + sticky bar without destroying focused textarea!
        document.querySelectorAll(".nb-cell.active-cell").forEach((el) => el.classList.remove("active-cell"));
        nbCellEl.classList.add("active-cell");
        const subbar = document.querySelector("#ft-preview-pane .preview-subbar");
        if (subbar && nbDoc) {
          const tmp = document.createElement("div");
          tmp.innerHTML = renderNotebookStickySubbar().trim();
          if (tmp.firstElementChild) subbar.replaceWith(tmp.firstElementChild);
        }
      }
    }

    const actionEl = target.closest<HTMLElement>("[data-action]");
    if (actionEl) {
      ev.stopPropagation();
      const action = actionEl.dataset.action;
      switch (action) {
        case "mode-local":
          void switchMode("local");
          return;
        case "mode-remote":
          void switchMode("remote");
          return;
        case "connect-ssh":
          void connectRemote();
          return;
        case "disconnect-ssh":
          void disconnectRemote(false);
          return;
        case "close-popover":
          activeTreePopover = "none";
          renderTreeHeaderAndFooter();
          return;
        case "toggle-projects":
          activeTreePopover = activeTreePopover === "projects" ? "none" : "projects";
          renderTreeHeaderAndFooter();
          if (activeTreePopover === "projects") void refreshDiscoveredProjects();
          return;
        case "toggle-bookmarks-pop":
          activeTreePopover = activeTreePopover === "bookmarks" ? "none" : "bookmarks";
          renderTreeHeaderAndFooter();
          return;
        case "toggle-ssh-form":
          activeTreePopover = activeTreePopover === "ssh-form" ? "none" : "ssh-form";
          sshTestStatus = null;
          renderTreeHeaderAndFooter();
          return;
        case "rescan-projects":
          void refreshDiscoveredProjects(true);
          return;
        case "open-project": {
          const p = actionEl.dataset.path;
          if (p) {
            activeTreePopover = "none";
            void loadRoot(p, true);
          }
          return;
        }
        case "pin-project": {
          const p = actionEl.dataset.path;
          if (p) void pinProject(p, actionEl.dataset.label);
          return;
        }
        case "pin-current-project":
          if (rootPath) void pinProject(rootPath);
          return;
        case "set-default-project": {
          const p = actionEl.dataset.path;
          if (p) void setDefaultProject(p);
          return;
        }
        case "default-current-project":
          if (rootPath) void setDefaultProject(rootPath);
          return;
        case "toggle-tree-col":
          treeCollapsed = !treeCollapsed;
          syncWorkspaceLayout();
          renderPreview();
          scheduleSaveWorkspaceSnapshot();
          return;
        case "ft-switch-inst": {
          const id = actionEl.dataset.instId;
          if (id) switchFileTreeInstance(id);
          return;
        }
        case "ft-new-inst":
          createNewFileTreeInstance();
          showToast("已新建 File Tree 工作区标签");
          return;
        case "ft-close-inst": {
          const id = actionEl.dataset.instId;
          if (id) closeFileTreeInstance(id);
          return;
        }
        case "ft-popout-window":
          void popOutStandaloneWindow(false);
          return;
        case "ft-dock-back":
          void dockBackToAntigravity();
          return;
        case "ft-recall-detached": {
          const wid = actionEl.dataset.winId || detachedState?.windowId;
          const wsKey = actionEl.dataset.wsKey || detachedState?.wsKey;
          if (wid) void recallDetachedWindow(wid, wsKey);
          return;
        }
        case "ft-open-home-here": {
          detachedState = null;
          mode = "remote";
          remoteConnected = false;
          activeRemote = null;
          rootPath = "";
          clearTreeState();
          clearPreviewState();
          renderDetachedView();
          renderAll(true);
          return;
        }
        case "ft-sync-from-popout":
          void checkDockBackHandoff();
          return;
        case "launch-agent": {
          const aid = actionEl.dataset.agentId;
          if (aid === "claude" || aid === "codex") openAgentChatGui(aid);
          return;
        }
        case "open-host-pin": {
          const hk = actionEl.dataset.hostKey;
          const p = actionEl.dataset.path;
          if (hk && p) void openHostPinnedProject(hk, p);
          return;
        }
        case "del-host-pin": {
          const hk = actionEl.dataset.hostKey;
          const p = actionEl.dataset.path;
          if (hk && p) void removeHostPinnedProject(hk, p);
          return;
        }
        case "ctx-rename": {
          const st = ctxMenuState;
          closeContextMenu();
          if (st) openRenameModal(st.path, st.name, st.isDir);
          return;
        }
        case "ctx-compress": {
          const st = ctxMenuState;
          closeContextMenu();
          if (st) openCompressModal(st.path, st.name, st.isDir);
          return;
        }
        case "ctx-extract": {
          const st = ctxMenuState;
          closeContextMenu();
          if (st && !st.isDir) openExtractModal(st.path, st.name);
          return;
        }
        case "close-archive-modal":
          if (!archiveModalState?.submitting) closeArchiveModal();
          return;
        case "archive-set-fmt": {
          const fmt = actionEl.dataset.fmt as ArchiveFormat | undefined;
          if (archiveModalState && fmt && !archiveModalState.submitting) {
            const nameInp = document.getElementById("ft-archive-out-name") as HTMLInputElement | null;
            const dirInp = document.getElementById("ft-archive-out-dir") as HTMLInputElement | null;
            const curName = (nameInp?.value || archiveModalState.outputName).trim();
            const oldExt = `.${archiveModalState.format}`;
            const base = curName.toLowerCase().endsWith(oldExt)
              ? curName.slice(0, -oldExt.length)
              : archiveModalState.sourceName;
            archiveModalState.format = fmt;
            archiveModalState.outputName = `${base}.${fmt}`;
            if (dirInp) archiveModalState.outputDir = dirInp.value;
            renderArchiveModal();
          }
          return;
        }
        case "archive-set-dest": {
          const dest = actionEl.dataset.dest;
          if (archiveModalState && dest && !archiveModalState.submitting) {
            archiveModalState.destDir = dest;
            renderArchiveModal();
          }
          return;
        }
        case "submit-archive":
          void submitArchiveModal();
          return;
        case "close-rename-modal":
          closeRenameModal();
          return;
        case "submit-rename":
          void submitRenameModal();
          return;
        case "ctx-copy-name": {
          const st = ctxMenuState;
          closeContextMenu();
          if (st) void copyText(st.name, tr("copiedName"));
          return;
        }
        case "ctx-copy-relpath": {
          const st = ctxMenuState;
          closeContextMenu();
          if (st) {
            const base = rootPath.replace(/\/+$/, "") + "/";
            const rel = st.path.startsWith(base) ? st.path.slice(base.length) : st.name;
            void copyText(rel, tr("copiedRelPath"));
          }
          return;
        }
        case "wb-scroll-tabs": {
          const grp = actionEl.dataset.grp === "1" ? "1" : "0";
          const dir = actionEl.dataset.dir === "-1" ? -1 : 1;
          const strip = document.getElementById(`ft-wb-tabs-${grp}`);
          if (strip) {
            strip.scrollBy({ left: dir * 180, behavior: "smooth" });
          }
          return;
        }
        case "ctx-file-info": {
          const st = ctxMenuState;
          closeContextMenu();
          if (st) void openFileInfoModal(st.path, st.name);
          return;
        }
        case "ctx-copy-path": {
          const st = ctxMenuState;
          closeContextMenu();
          if (st) void copyText(st.path, "路径已复制");
          return;
        }
        case "ctx-reload-file": {
          const st = ctxMenuState;
          closeContextMenu();
          if (st) {
            const tab = openTabs.find((t) => t.kind === "file" && t.path === st.path);
            if (tab) void refreshSingleOpenFileTab(tab, false);
          }
          return;
        }
        case "ctx-open-terminal": {
          const st = ctxMenuState;
          closeContextMenu();
          if (st) {
            const dir = st.isDir
              ? st.path
              : st.path.slice(0, Math.max(1, st.path.lastIndexOf("/"))) || rootPath;
            void openTerminalAt(dir);
          }
          return;
        }
        case "ctx-attach-chat": {
          const st = ctxMenuState;
          closeContextMenu();
          if (st && !st.isDir) void attachFileToChat(st.path, st.name);
          return;
        }
        case "close-file-info":
          closeFileInfoModal();
          return;
        case "check-update-manual":
          void checkGithubUpdates(true);
          return;
        case "open-update-modal":
          if (availableUpdate) {
            updateModalOpen = true;
            renderUpdateModal();
          }
          return;
        case "update-close":
          closeUpdateModal();
          return;
        case "update-ignore":
          void ignoreCurrentUpdate();
          return;
        case "update-apply":
          void applyAvailableUpdate();
          return;
        case "update-reload":
          window.location.reload();
          return;
        case "update-open-github": {
          const url = availableUpdate?.releaseUrl || availableUpdate?.repoUrl;
          if (url) {
            if (IS_STANDALONE) {
              window.open(url, "_blank", "noopener,noreferrer");
            } else if (canOpenLinks) {
              void app.openLink({ url });
            } else {
              void copyText(url, "GitHub 链接已复制");
            }
          }
          return;
        }
        case "wb-activate-tab": {
          const tid = actionEl.dataset.tabId;
          if (tid) activateWorkbenchTab(tid);
          return;
        }
        case "wb-move-tab": {
          const tid = actionEl.dataset.tabId;
          const tg = actionEl.dataset.targetGrp === "1" ? 1 : 0;
          if (tid) moveWorkbenchTab(tid, tg);
          return;
        }
        case "wb-split-tab": {
          const tid = actionEl.dataset.tabId;
          if (tid) moveWorkbenchTab(tid, 1);
          return;
        }
        case "wb-split-right": {
          const grp = actionEl.dataset.grp === "1" ? 1 : 0;
          splitEditorGroupRight(grp);
          return;
        }
        case "wb-close-group": {
          const grp = actionEl.dataset.grp === "1" ? 1 : 0;
          closeEditorGroup(grp);
          return;
        }
        case "wb-close-tab": {
          const tid = actionEl.dataset.tabId;
          if (tid) closeWorkbenchTab(tid);
          return;
        }
        case "wb-toggle-split":
          toggleWorkbenchSplit();
          return;
        case "wb-close-split":
          closeEditorGroup(1);
          return;
        case "agent-new-session": {
          const aid = (actionEl.dataset.agentId as "claude" | "codex" | undefined) ?? activeChatAgentId;
          resetAgentSession(aid);
          return;
        }
        case "agent-toggle-history": {
          const aid = (actionEl.dataset.agentId as "claude" | "codex" | undefined) ?? activeChatAgentId;
          agentHistory[aid].open = !agentHistory[aid].open;
          renderPreview();
          if (agentHistory[aid].open) void refreshAgentHistory(aid, false);
          return;
        }
        case "agent-hist-refresh": {
          const aid = (actionEl.dataset.agentId as "claude" | "codex" | undefined) ?? activeChatAgentId;
          void refreshAgentHistory(aid, true);
          return;
        }
        case "agent-hist-scope": {
          const aid = (actionEl.dataset.agentId as "claude" | "codex" | undefined) ?? activeChatAgentId;
          const sc = actionEl.dataset.scope === "cwd" ? "cwd" : "all";
          agentHistory[aid].scope = sc;
          renderPreview();
          return;
        }
        case "agent-load-history": {
          const aid = (actionEl.dataset.agentId as "claude" | "codex" | undefined) ?? activeChatAgentId;
          const sid = actionEl.dataset.sessionId;
          const fp = actionEl.dataset.filePath || undefined;
          if (sid) void loadAgentHistorySession(aid, sid, fp);
          return;
        }
        case "agent-open-tui": {
          const aid = (actionEl.dataset.agentId as "claude" | "codex" | undefined) ?? activeChatAgentId;
          void launchCodingAgentTerminal(aid);
          return;
        }
        case "agent-send": {
          const aid = (actionEl.dataset.agentId as "claude" | "codex" | undefined) ?? activeChatAgentId;
          void sendAgentChatPrompt(undefined, aid);
          return;
        }
        case "agent-stop": {
          const aid = (actionEl.dataset.agentId as "claude" | "codex" | undefined) ?? activeChatAgentId;
          void stopActiveAgentTurn(aid);
          return;
        }
        case "agent-starter": {
          const p = actionEl.dataset.prompt;
          if (p) void sendAgentChatPrompt(p);
          return;
        }
        case "agent-toggle-attach-menu": {
          const aid = (actionEl.dataset.agentId as "claude" | "codex" | undefined) ?? activeChatAgentId;
          agentAttachMenuFor = agentAttachMenuFor === aid ? null : aid;
          agentSlashMenuFor = null;
          agentModelPickerFor = null;
          renderPreview();
          return;
        }
        case "agent-toggle-slash-menu": {
          const aid = (actionEl.dataset.agentId as "claude" | "codex" | undefined) ?? activeChatAgentId;
          agentSlashMenuFor = agentSlashMenuFor === aid ? null : aid;
          agentAttachMenuFor = null;
          agentModelPickerFor = null;
          renderPreview();
          return;
        }
        case "agent-toggle-model-picker": {
          const aid = (actionEl.dataset.agentId as "claude" | "codex" | undefined) ?? activeChatAgentId;
          agentModelPickerFor = agentModelPickerFor === aid ? null : aid;
          agentModelFilter = "";
          agentAttachMenuFor = null;
          agentSlashMenuFor = null;
          renderPreview();
          return;
        }
        case "agent-pick-model": {
          const aid = (actionEl.dataset.agentId as "claude" | "codex" | undefined) ?? activeChatAgentId;
          const m = actionEl.dataset.model ?? "";
          agentSessions[aid].selectedModel = m;
          persistAgentPrefs(aid);
          if (m !== "__custom__") agentModelPickerFor = null;
          renderPreview();
          return;
        }
        case "agent-pick-effort": {
          const aid = (actionEl.dataset.agentId as "claude" | "codex" | undefined) ?? activeChatAgentId;
          const ef = actionEl.dataset.effort ?? "";
          agentSessions[aid].selectedEffort = ef;
          persistAgentPrefs(aid);
          renderPreview();
          return;
        }
        case "agent-cycle-mode": {
          const aid = (actionEl.dataset.agentId as "claude" | "codex" | undefined) ?? activeChatAgentId;
          cycleAgentPermissionMode(aid);
          return;
        }
        case "agent-slash-cmd": {
          const aid = (actionEl.dataset.agentId as "claude" | "codex" | undefined) ?? activeChatAgentId;
          const cmd = actionEl.dataset.cmd || "";
          agentSlashMenuFor = null;
          if (cmd === "clear") {
            resetAgentSession(aid);
          } else if (cmd === "plan") {
            agentSessions[aid].permissionMode = aid === "claude" ? "plan" : "read-only";
            persistAgentPrefs(aid);
            renderPreview();
          } else if (cmd === "accept") {
            agentSessions[aid].permissionMode = aid === "claude" ? "acceptEdits" : "workspace-write";
            persistAgentPrefs(aid);
            renderPreview();
          } else if (cmd === "review") {
            void sendAgentChatPrompt("Please review the current file for bugs, edge cases, and improvements.", aid);
          } else if (cmd === "explain") {
            void sendAgentChatPrompt("Please explain how the selected code works step by step.", aid);
          }
          return;
        }
        case "agent-upload-local": {
          const aid = (actionEl.dataset.agentId as "claude" | "codex" | undefined) ?? activeChatAgentId;
          pendingUploadTargetAgent = aid;
          agentAttachMenuFor = null;
          renderPreview();
          const inputEl = document.getElementById("ft-agent-file-input") as HTMLInputElement | null;
          if (inputEl) {
            inputEl.value = "";
            inputEl.click();
          }
          return;
        }
        case "agent-attach-file-path": {
          const aid = (actionEl.dataset.agentId as "claude" | "codex" | undefined) ?? activeChatAgentId;
          const p = actionEl.dataset.path;
          const n = actionEl.dataset.name;
          agentAttachMenuFor = null;
          if (p) attachFilePathToAgent(p, n, aid, false);
          return;
        }
        case "agent-attach-active-lines": {
          const aid = (actionEl.dataset.agentId as "claude" | "codex" | undefined) ?? activeChatAgentId;
          agentAttachMenuFor = null;
          if (activeCodeSelection) {
            void attachLineSelectionToAgent(activeCodeSelection, aid);
          } else {
            showToast("请先在代码或 Notebook 中选中若干行");
          }
          return;
        }
        case "agent-remove-attachment": {
          const aid = (actionEl.dataset.agentId as "claude" | "codex" | undefined) ?? activeChatAgentId;
          const idx = Number(actionEl.dataset.idx);
          const sess = agentSessions[aid];
          if (Number.isInteger(idx)) {
            sess.attachments.splice(idx, 1);
            renderPreview();
          }
          return;
        }
        case "attach-file-to-agent": {
          const p = actionEl.dataset.path;
          const n = actionEl.dataset.name;
          if (p) attachFilePathToAgent(p, n);
          return;
        }
        case "attach-line-selection": {
          if (activeCodeSelection) void attachLineSelectionToAgent(activeCodeSelection);
          return;
        }
        case "clear-line-selection": {
          activeCodeSelection = null;
          lineSelectAnchor = null;
          window.getSelection()?.removeAllRanges();
          updateCodeSelectionUI();
          return;
        }
        case "nb-attach-cell": {
          const idx = Number(actionEl.dataset.idx);
          const activeFile = getActiveFileTab();
          if (nbDoc && nbDoc.cells[idx] && activeFile?.fileData) {
            const cell = nbDoc.cells[idx];
            const ta = document.querySelector<HTMLTextAreaElement>(`textarea[data-nb-cell="${idx}"]`);
            if (ta && ta.selectionStart !== ta.selectionEnd) {
              const sLine = ta.value.slice(0, ta.selectionStart).split("\n").length;
              const eLine = ta.value.slice(0, ta.selectionEnd).split("\n").length;
              void attachLineSelectionToAgent({
                path: activeFile.fileData.path,
                name: activeFile.fileData.name,
                language: "python",
                startLine: sLine,
                endLine: eLine,
                cellIndex: idx + 1,
                snippet: ta.value.slice(ta.selectionStart, ta.selectionEnd),
              });
            } else {
              const totalLines = Math.max(1, cell.source.split("\n").length);
              void attachLineSelectionToAgent({
                path: activeFile.fileData.path,
                name: activeFile.fileData.name,
                language: cell.cell_type === "markdown" ? "markdown" : "python",
                startLine: 1,
                endLine: totalLines,
                cellIndex: idx + 1,
                snippet: cell.source,
              });
            }
          }
          return;
        }
        case "agent-copy-msg": {
          const idx = Number(actionEl.dataset.msgIdx);
          const msg = agentSessions[activeChatAgentId].messages[idx];
          const txt = (msg?.blocks || [])
            .filter((b) => b.type === "text" && b.text)
            .map((b) => b.text)
            .join("\n\n");
          if (txt) void copyText(txt, "已复制回复");
          return;
        }
        case "toggle-terminal":
          toggleTerminalDrawer();
          return;
        case "open-term-dir": {
          const p = actionEl.dataset.path;
          if (p) void openTerminalAt(p);
          return;
        }
        case "term-new-tab":
          void openTerminalAt(rootPath);
          return;
        case "term-activate": {
          const sid = actionEl.dataset.sid;
          if (sid) termManager.activateTab(sid);
          return;
        }
        case "term-close-tab": {
          const sid = actionEl.dataset.sid;
          if (sid) void termManager.closeTab(sid);
          return;
        }
        case "term-cd-root":
          cdActiveTerminalToCurrentRoot();
          return;
        case "term-ctrl-c":
          termManager.sendToActive("\x03");
          return;
        case "term-hide":
          termDrawerOpen = false;
          syncDrawerVisibility();
          renderTreeHeaderAndFooter();
          return;
        case "term-close-all":
          void termManager.closeAllTabs();
          return;
        case "refresh":
          if (mode === "remote" && !remoteConnected) return;
          void loadRoot(rootPath || "~", false);
          return;
        case "toggle-hidden":
          void persistPatch({ showHidden: !persisted.showHidden }).then(() => {
            if (mode === "local" || remoteConnected) return loadRoot(rootPath || "~", false);
            renderTreeHeaderAndFooter();
          });
          return;
        case "collapse-all":
          expandedSet.clear();
          renderTree();
          return;
        case "toggle-bookmark":
          void toggleBookmark();
          return;
        case "del-bookmark": {
          const id = actionEl.dataset.id;
          if (id) void removeBookmark(id);
          return;
        }
        case "open-bookmark": {
          const id = actionEl.dataset.id;
          const bm = persisted.bookmarks.find((b) => b.id === id);
          if (bm) void openBookmark(bm);
          return;
        }
        case "quick-root": {
          const p = actionEl.dataset.path;
          if (p) {
            activeTreePopover = "none";
            void loadRoot(p, true);
          }
          return;
        }
        case "go-up":
          if (parentPath) void loadRoot(parentPath, true);
          return;
        case "clear-search":
          filterText = "";
          searchResult = null;
          renderTreeHeaderAndFooter();
          renderTree();
          return;
        case "dismiss-banner":
          bannerError = null;
          bannerInfo = null;
          renderTreeHeaderAndFooter();
          return;
        case "test-ssh":
          void testDraftSsh();
          return;
        case "save-ssh-only":
          void saveDraftSsh(false);
          return;
        case "save-ssh-connect":
          void saveDraftSsh(true);
          return;
        case "delete-profile":
          void deleteSelectedCustomProfile();
          return;
        case "enter-dir": {
          const p = actionEl.dataset.path;
          if (p) void loadRoot(p, true);
          return;
        }
        case "retry-dir": {
          const p = actionEl.dataset.path;
          if (p) void toggleExpandDir(p, true);
          return;
        }
        case "open-tab": {
          const p = actionEl.dataset.path;
          if (p) void openInAntigravityTab(p);
          return;
        }
        case "attach-file": {
          const p = actionEl.dataset.path;
          const n = actionEl.dataset.name || "file";
          if (p) {
            const fromTree = Boolean(actionEl.closest(".tree-row"));
            const openAgent = isAgentVisibleInWorkbench(activeChatAgentId)
              ? activeChatAgentId
              : isAgentVisibleInWorkbench("claude")
              ? "claude"
              : isAgentVisibleInWorkbench("codex")
              ? "codex"
              : null;
            if (fromTree && openAgent) {
              attachFilePathToAgent(p, n, openAgent, false);
            } else if (canAttachContext) {
              void attachFileToChat(p, n);
            } else {
              attachFilePathToAgent(p, n);
            }
          }
          return;
        }
        case "copy-path": {
          const p = actionEl.dataset.path;
          if (p) void copyText(p, "路径已复制");
          return;
        }
        case "copy-content":
          if (previewData?.content !== undefined) {
            void copyText(previewData.content, "文件内容已复制");
          }
          return;
        case "toggle-md-mode":
          mdRenderMode = !mdRenderMode;
          renderPreview();
          return;
        case "toggle-dock-pad": {
          const kind = actionEl.dataset.dockKind === "term" ? "term" : "preview";
          openDockPad(kind, actionEl);
          return;
        }
        case "dock-preview": {
          const pos = actionEl.dataset.pos as DockPosition | undefined;
          closeDockPad();
          if (pos && ["top", "bottom", "left", "right"].includes(pos)) setPreviewDock(pos);
          return;
        }
        case "dock-term": {
          const pos = actionEl.dataset.pos as TermDockPosition | undefined;
          closeDockPad();
          if (pos && ["top", "bottom", "right"].includes(pos)) setTermDock(pos);
          return;
        }
        case "pdf-zoom-in":
          if (pdfHandle) {
            pdfScale = Math.min(2.4, +(pdfScale + 0.2).toFixed(2));
            const zEl = document.getElementById("ft-pdf-zoom");
            if (zEl) zEl.textContent = `${Math.round(pdfScale * 100)}%`;
            void pdfHandle.renderAll(pdfScale);
          }
          return;
        case "pdf-zoom-out":
          if (pdfHandle) {
            pdfScale = Math.max(0.6, +(pdfScale - 0.2).toFixed(2));
            const zEl = document.getElementById("ft-pdf-zoom");
            if (zEl) zEl.textContent = `${Math.round(pdfScale * 100)}%`;
            void pdfHandle.renderAll(pdfScale);
          }
          return;
        case "toggle-nb-kernel":
          nbKernelPopoverOpen = !nbKernelPopoverOpen;
          renderPreview();
          return;
        case "nb-engine-python":
          nbEngine = "python";
          renderPreview();
          return;
        case "nb-engine-jupyter":
          nbEngine = "jupyter";
          renderPreview();
          void discoverJupyterForCurrentHost();
          return;
        case "nb-refresh-jupyter":
          void discoverJupyterForCurrentHost(true);
          return;
        case "nb-open-jupyter-browser":
          void openJupyterInBrowser();
          return;
        case "nb-run-current":
          void runSingleNotebookCell(activeNbCellIdx);
          return;
        case "nb-run-from-here":
          if (nbDoc) void runCellRange(activeNbCellIdx, nbDoc.cells.length - 1);
          return;
        case "nb-run-above":
          if (nbDoc && activeNbCellIdx > 0) void runCellRange(0, activeNbCellIdx - 1);
          return;
        case "nb-run-all":
          if (nbDoc) void runCellRange(0, nbDoc.cells.length - 1);
          return;
        case "nb-run-cell": {
          const idx = Number(actionEl.dataset.idx);
          if (Number.isInteger(idx)) void runSingleNotebookCell(idx);
          return;
        }
        case "nb-run-from-idx": {
          const idx = Number(actionEl.dataset.idx);
          if (nbDoc && Number.isInteger(idx)) void runCellRange(idx, nbDoc.cells.length - 1);
          return;
        }
        case "nb-restart":
          void restartNotebookKernel();
          return;
        case "nb-save":
          void saveNotebookFile();
          return;
        case "copy-preview-img":
          if (previewData?.dataUrl) {
            void copyImageBase64(previewData.dataUrl, previewData.mimeType || "image/png");
          }
          return;
        case "nb-copy-img": {
          const key = actionEl.dataset.imgKey;
          const entry = key ? nbImageStore.get(key) : undefined;
          if (entry) void copyImageBase64(entry.base64, entry.mimeType);
          return;
        }
        case "nb-zoom-in": {
          const key = actionEl.dataset.imgKey;
          if (key) {
            const cur = nbImageZoomPct.get(key) ?? 100;
            updateInlineNbImageZoom(key, cur + 25);
          }
          return;
        }
        case "nb-zoom-out": {
          const key = actionEl.dataset.imgKey;
          if (key) {
            const cur = nbImageZoomPct.get(key) ?? 100;
            updateInlineNbImageZoom(key, cur - 25);
          }
          return;
        }
        case "nb-zoom-reset": {
          const key = actionEl.dataset.imgKey;
          if (key) updateInlineNbImageZoom(key, 100);
          return;
        }
        case "nb-img-lightbox": {
          const key = actionEl.dataset.imgKey;
          const entry = key ? nbImageStore.get(key) : undefined;
          if (key && entry) {
            imgLightboxState = {
              imgKey: key,
              base64: entry.base64,
              mimeType: entry.mimeType,
              zoomPct: 0,
              baseW: 0,
            };
            renderImgLightbox();
          }
          return;
        }
        case "lb-close":
          closeImgLightbox();
          return;
        case "lb-zoom-fit":
          applyLightboxZoomInPlace(0);
          return;
        case "lb-zoom-in":
          if (imgLightboxState) {
            const cur = imgLightboxState.zoomPct === 0 ? 100 : imgLightboxState.zoomPct;
            applyLightboxZoomInPlace(cur + 25);
          }
          return;
        case "lb-zoom-out":
          if (imgLightboxState) {
            const cur = imgLightboxState.zoomPct === 0 ? 100 : imgLightboxState.zoomPct;
            applyLightboxZoomInPlace(cur - 25);
          }
          return;
        case "lb-zoom-100":
          applyLightboxZoomInPlace(100);
          return;
        case "lb-zoom-150":
          applyLightboxZoomInPlace(150);
          return;
        case "lb-zoom-200":
          applyLightboxZoomInPlace(200);
          return;
        case "nb-toggle-md-edit": {
          const idx = Number(actionEl.dataset.idx);
          if (Number.isInteger(idx)) {
            if (nbEditingMdCells.has(idx)) nbEditingMdCells.delete(idx);
            else nbEditingMdCells.add(idx);
            activeNbCellIdx = idx;
            renderPreview();
          }
          return;
        }
        case "nb-convert-cell": {
          const idx = Number(actionEl.dataset.idx);
          if (nbDoc && nbDoc.cells[idx]) {
            const c = nbDoc.cells[idx];
            if (c.cell_type === "code") {
              c.cell_type = "markdown";
              c.outputs = [];
              c.execution_count = null;
              nbEditingMdCells.add(idx);
            } else {
              c.cell_type = "code";
              c.outputs = [];
              c.execution_count = null;
              nbEditingMdCells.delete(idx);
            }
            nbDirty = true;
            renderPreview();
          }
          return;
        }
        case "nb-move-up": {
          const idx = Number(actionEl.dataset.idx);
          if (nbDoc && idx > 0 && idx < nbDoc.cells.length) {
            const [item] = nbDoc.cells.splice(idx, 1);
            nbDoc.cells.splice(idx - 1, 0, item);
            activeNbCellIdx = idx - 1;
            nbDirty = true;
            renderPreview();
          }
          return;
        }
        case "nb-move-down": {
          const idx = Number(actionEl.dataset.idx);
          if (nbDoc && idx >= 0 && idx < nbDoc.cells.length - 1) {
            const [item] = nbDoc.cells.splice(idx, 1);
            nbDoc.cells.splice(idx + 1, 0, item);
            activeNbCellIdx = idx + 1;
            nbDirty = true;
            renderPreview();
          }
          return;
        }
        case "nb-insert-code-at":
        case "nb-insert-md-at":
          if (nbDoc) {
            const isMd = action === "nb-insert-md-at";
            const at = Math.max(0, Math.min(nbDoc.cells.length, Number(actionEl.dataset.at ?? 0)));
            nbDoc.cells.splice(at, 0, {
              cell_type: isMd ? "markdown" : "code",
              source: "",
              execution_count: null,
              outputs: [],
            });
            activeNbCellIdx = at;
            if (isMd) nbEditingMdCells.add(at);
            nbDirty = true;
            renderPreview();
            const sel = isMd
              ? `textarea[data-nb-md="${at}"]`
              : `textarea[data-nb-cell="${at}"]`;
            document.querySelector<HTMLTextAreaElement>(sel)?.focus();
          }
          return;
        case "nb-add-code":
        case "nb-add-md":
        case "nb-append-code":
        case "nb-append-md":
          if (nbDoc) {
            const isMd = action === "nb-add-md" || action === "nb-append-md";
            const isAppend = action === "nb-append-code" || action === "nb-append-md";
            const insertAt = isAppend
              ? nbDoc.cells.length
              : Math.min(nbDoc.cells.length, activeNbCellIdx + 1);
            nbDoc.cells.splice(insertAt, 0, {
              cell_type: isMd ? "markdown" : "code",
              source: "",
              execution_count: null,
              outputs: [],
            });
            activeNbCellIdx = insertAt;
            if (isMd) nbEditingMdCells.add(insertAt);
            nbDirty = true;
            renderPreview();
            const sel = isMd
              ? `textarea[data-nb-md="${insertAt}"]`
              : `textarea[data-nb-cell="${insertAt}"]`;
            document.querySelector<HTMLTextAreaElement>(sel)?.focus();
          }
          return;
        case "nb-clear-out": {
          const idx = Number(actionEl.dataset.idx);
          if (nbDoc && nbDoc.cells[idx]) {
            nbDoc.cells[idx].outputs = [];
            nbDirty = true;
            renderPreview();
          }
          return;
        }
        case "nb-del-cell": {
          const idx = Number(actionEl.dataset.idx);
          if (nbDoc && nbDoc.cells[idx]) {
            nbDoc.cells.splice(idx, 1);
            activeNbCellIdx = Math.max(0, Math.min(activeNbCellIdx, nbDoc.cells.length - 1));
            nbDirty = true;
            renderPreview();
          }
          return;
        }
        case "close-preview":
          clearPreviewState();
          syncWorkspaceLayout();
          renderPreview();
          return;
      }
    }

    const hitEl = target.closest<HTMLElement>("[data-hit-path]");
    if (hitEl) {
      const p = hitEl.dataset.hitPath!;
      const isDir = hitEl.dataset.hitIsdir === "1";
      if (isDir) void loadRoot(p, true);
      else void openPreview(p);
      return;
    }

    if (agentAttachMenuFor && !target.closest(".agent-attach-anchor")) {
      agentAttachMenuFor = null;
      renderPreview();
    }
    if (agentSlashMenuFor && !target.closest(".agent-attach-anchor")) {
      agentSlashMenuFor = null;
      renderPreview();
    }
    if (agentModelPickerFor && !target.closest(".cc-model-anchor")) {
      agentModelPickerFor = null;
      renderPreview();
    }

    const rowEl = target.closest<HTMLElement>("[data-row-path]");
    if (rowEl) {
      const p = rowEl.dataset.rowPath!;
      const isDir = rowEl.dataset.rowIsdir === "1";
      selectedPath = p;
      if (isDir) void toggleExpandDir(p);
      else void openPreview(p);
    }
  });

  rootEl.addEventListener("change", (ev) => {
    const target = ev.target as HTMLSelectElement;
    if (target.id === "ft-lang-select") {
      const nextLang = target.value as UiLang;
      if (["zh", "en", "ja", "ko"].includes(nextLang)) {
        uiLang = nextLang;
        void persistPatch({ lang: nextLang });
        renderAll(true);
      }
    } else if (target.id === "ft-remote-select") {
      void onProfileSelectChange(target.value);
    } else if (target.id === "ft-nb-python") {
      selectedPythonPath = target.value || "python3";
      void persistPatch({ pythonByHost: { [currentHostKey()]: selectedPythonPath } });
      showToast(`已切换 Python: ${selectedPythonPath}`);
      renderPreview();
    } else if (target.id === "ft-nb-jupyter-srv") {
      selectedJupyterUrl = target.value;
      renderPreview();
    } else if (target.id === "ft-nb-kernelspec") {
      selectedKernelName = target.value || "python3";
      showToast(`已切换 Jupyter 内核: ${selectedKernelName}`);
      renderPreview();
    } else if (target.id === "ft-agent-file-input") {
      const inp = target as unknown as HTMLInputElement;
      if (inp.files && inp.files.length > 0) {
        void uploadLocalFilesToAgent(pendingUploadTargetAgent, inp.files);
      }
    } else if (target.dataset.agentMode) {
      const aid = target.dataset.agentMode as "claude" | "codex";
      agentSessions[aid].permissionMode = target.value;
      persistAgentPrefs(aid);
    } else if (target.dataset.agentModel) {
      const aid = target.dataset.agentModel as "claude" | "codex";
      agentSessions[aid].selectedModel = target.value;
      persistAgentPrefs(aid);
      renderPreview();
    } else if (target.dataset.agentEffort) {
      const aid = target.dataset.agentEffort as "claude" | "codex";
      agentSessions[aid].selectedEffort = target.value;
      persistAgentPrefs(aid);
      renderPreview();
    } else if (target.dataset.agentCustomModel) {
      const aid = target.dataset.agentCustomModel as "claude" | "codex";
      agentSessions[aid].customModel = target.value;
      persistAgentPrefs(aid);
    }
  });

  rootEl.addEventListener("input", (ev) => {
    const target = ev.target as HTMLInputElement | HTMLTextAreaElement;
    if (target.id === "ft-search-input") {
      filterText = target.value;
      if (!filterText) searchResult = null;
      renderTreeHeaderAndFooter();
      renderTree();
    } else if (target.id === "ssh-host") sshDraft.host = target.value;
    else if (target.id === "ssh-user") sshDraft.user = target.value;
    else if (target.id === "ssh-port") sshDraft.port = target.value;
    else if (target.id === "ssh-label") sshDraft.label = target.value;
    else if (target.id === "ssh-path") sshDraft.defaultPath = target.value;
    else if (target.id === "ssh-key") sshDraft.identityFile = target.value;
    else if (target.id === "ft-nb-manual-url") manualJupyterUrl = target.value;
    else if (target.id === "ft-nb-manual-token") manualJupyterToken = target.value;
    else if (target.dataset.agentModelFilter) {
      const aid = target.dataset.agentModelFilter as "claude" | "codex";
      const pos = target.selectionStart ?? target.value.length;
      agentModelFilter = target.value;
      renderPreview();
      requestAnimationFrame(() => {
        const el = document.querySelector<HTMLInputElement>(`input[data-agent-model-filter="${aid}"]`);
        if (el) {
          el.focus();
          el.setSelectionRange(pos, pos);
        }
      });
    } else if (target.dataset.agentHistSearch) {
      const aid = target.dataset.agentHistSearch as "claude" | "codex";
      const pos = target.selectionStart ?? target.value.length;
      agentHistory[aid].query = target.value;
      renderPreview();
      requestAnimationFrame(() => {
        const el = document.querySelector<HTMLInputElement>(`input[data-agent-hist-search="${aid}"]`);
        if (el) {
          el.focus();
          el.setSelectionRange(pos, pos);
        }
      });
    } else if (target.dataset.agentInput) {
      const aid = target.dataset.agentInput as "claude" | "codex";
      agentSessions[aid].draft = target.value;
    } else if (target.dataset.agentCustomModel) {
      const aid = target.dataset.agentCustomModel as "claude" | "codex";
      agentSessions[aid].customModel = target.value;
      if (customModelSaveTimer !== null) window.clearTimeout(customModelSaveTimer);
      customModelSaveTimer = window.setTimeout(() => {
        customModelSaveTimer = null;
        persistAgentPrefs(aid);
      }, 400);
    }
    else if (target.dataset.nbCell !== undefined && nbDoc) {
      const idx = Number(target.dataset.nbCell);
      if (nbDoc.cells[idx]) {
        nbDoc.cells[idx].source = target.value;
        nbDirty = true;
        // Live syntax highlighting + gutter line numbers in-place (zero flicker!)
        const hlEl = document.querySelector<HTMLElement>(`[data-nb-hl="${idx}"]`);
        if (hlEl) hlEl.innerHTML = highlightCodeBlock(target.value, "python") + "\n";
        const gutEl = document.querySelector<HTMLElement>(`[data-nb-gutter="${idx}"]`);
        if (gutEl) gutEl.textContent = buildLineNumbers(target.value);
      }
    } else if (target.dataset.nbMd !== undefined && nbDoc) {
      const idx = Number(target.dataset.nbMd);
      if (nbDoc.cells[idx]) {
        nbDoc.cells[idx].source = target.value;
        nbDirty = true;
      }
    }
  });

  rootEl.addEventListener("dblclick", (ev) => {
    const target = ev.target as HTMLElement;
    const mdPrev = target.closest<HTMLElement>("[data-nb-md-dbl]");
    if (mdPrev) {
      const idx = Number(mdPrev.dataset.nbMdDbl);
      if (Number.isInteger(idx)) {
        activeNbCellIdx = idx;
        nbEditingMdCells.add(idx);
        renderPreview();
        document.querySelector<HTMLTextAreaElement>(`textarea[data-nb-md="${idx}"]`)?.focus();
      }
    }
  });

  rootEl.addEventListener("keydown", (ev) => {
    const target = ev.target as HTMLInputElement | HTMLTextAreaElement;
    // Tab inserts 4 spaces inside code cell editor
    if (target.dataset.nbCell !== undefined && ev.key === "Tab") {
      ev.preventDefault();
      const ta = target as HTMLTextAreaElement;
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      ta.value = ta.value.slice(0, start) + "    " + ta.value.slice(end);
      ta.selectionStart = ta.selectionEnd = start + 4;
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
    if (target.dataset.nbCell !== undefined && ev.key === "Enter" && ev.shiftKey) {
      ev.preventDefault();
      const idx = Number(target.dataset.nbCell);
      if (Number.isInteger(idx)) void runSingleNotebookCell(idx);
      return;
    }
    if (target.dataset.nbMd !== undefined && ev.key === "Enter" && ev.shiftKey) {
      ev.preventDefault();
      const idx = Number(target.dataset.nbMd);
      if (Number.isInteger(idx)) {
        nbEditingMdCells.delete(idx);
        renderPreview();
      }
      return;
    }
    if (target.dataset.agentInput && ev.key === "Tab" && ev.shiftKey) {
      ev.preventDefault();
      const aid = target.dataset.agentInput as "claude" | "codex";
      cycleAgentPermissionMode(aid);
      return;
    }
    if (target.dataset.agentInput && ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      const aid = target.dataset.agentInput as "claude" | "codex";
      void sendAgentChatPrompt(undefined, aid);
      return;
    }
    if (ev.key !== "Enter") return;
    if (target.id === "ft-path-input") {
      ev.preventDefault();
      void loadRoot(target.value.trim() || "~", true);
    } else if (target.id === "ft-search-input") {
      ev.preventDefault();
      void runDeepSearch();
    }
  });

  // Gutter line-number click / Shift+click / drag selection
  rootEl.addEventListener("mousedown", (ev) => {
    const target = ev.target as HTMLElement;
    const lnEl = target.closest<HTMLElement>("[data-ln-click]");
    if (!lnEl) return;
    const lineNum = Number(lnEl.dataset.lnClick);
    const filePath = lnEl.dataset.lnPath;
    if (!filePath || !Number.isInteger(lineNum)) return;
    ev.preventDefault();
    window.getSelection()?.removeAllRanges();

    if (ev.shiftKey && lineSelectAnchor && lineSelectAnchor.path === filePath) {
      selectCodeLinesByRange(filePath, lineSelectAnchor.line, lineNum);
    } else if (
      activeCodeSelection &&
      !activeCodeSelection.cellIndex &&
      activeCodeSelection.path === filePath &&
      activeCodeSelection.startLine === lineNum &&
      activeCodeSelection.endLine === lineNum
    ) {
      activeCodeSelection = null;
      lineSelectAnchor = null;
      updateCodeSelectionUI();
    } else {
      lineSelectAnchor = { path: filePath, line: lineNum };
      draggingLineSelectPath = filePath;
      selectCodeLinesByRange(filePath, lineNum, lineNum);
    }
  });

  rootEl.addEventListener("mousemove", (ev) => {
    if (!draggingLineSelectPath || !lineSelectAnchor) return;
    const target = ev.target as HTMLElement;
    const lineRow = target.closest<HTMLElement>("[data-code-line]");
    const cv = target.closest<HTMLElement>("[data-code-view-path]");
    if (!lineRow || !cv || cv.dataset.codeViewPath !== draggingLineSelectPath) return;
    const lineNum = Number(lineRow.dataset.codeLine);
    if (Number.isInteger(lineNum)) {
      selectCodeLinesByRange(draggingLineSelectPath, lineSelectAnchor.line, lineNum);
    }
  });

  // Mouse text selection in code viewer or Notebook cell textarea
  const captureTextLineSelection = (target: HTMLElement | null) => {
    if (draggingLineSelectPath) {
      draggingLineSelectPath = null;
      return;
    }
    if (target && target.matches("textarea[data-nb-cell]")) {
      const ta = target as HTMLTextAreaElement;
      const idx = Number(ta.dataset.nbCell);
      const activeFile = getActiveFileTab();
      if (ta.selectionStart !== ta.selectionEnd && activeFile?.fileData && Number.isInteger(idx)) {
        const sLine = ta.value.slice(0, ta.selectionStart).split("\n").length;
        const eLine = ta.value.slice(0, ta.selectionEnd).split("\n").length;
        activeCodeSelection = {
          path: activeFile.fileData.path,
          name: activeFile.fileData.name,
          language: "python",
          startLine: sLine,
          endLine: eLine,
          cellIndex: idx + 1,
          snippet: ta.value.slice(ta.selectionStart, ta.selectionEnd),
        };
        updateCodeSelectionUI();
      }
      return;
    }

    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.toString().trim()) return;
    const anchorEl =
      sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement;
    const focusEl =
      sel.focusNode instanceof Element ? sel.focusNode : sel.focusNode?.parentElement;
    const cv = anchorEl?.closest<HTMLElement>(".code-view[data-code-view-path]");
    const cv2 = focusEl?.closest<HTMLElement>(".code-view[data-code-view-path]");
    if (!cv || !cv2 || cv !== cv2) return;
    const filePath = cv.dataset.codeViewPath;
    if (!filePath) return;
    const aRow = anchorEl?.closest<HTMLElement>("[data-code-line]");
    const fRow = focusEl?.closest<HTMLElement>("[data-code-line]");
    if (!aRow || !fRow) return;
    const aLine = Number(aRow.dataset.codeLine);
    const fLine = Number(fRow.dataset.codeLine);
    if (!Number.isInteger(aLine) || !Number.isInteger(fLine)) return;

    const tab = openTabs.find((t) => t.kind === "file" && t.fileData?.path === filePath);
    if (!tab?.fileData || tab.fileData.content === undefined) return;
    const startLine = Math.min(aLine, fLine);
    const endLine = Math.max(aLine, fLine);
    const lines = tab.fileData.content.split(/\r?\n/);
    const snippet =
      startLine === endLine
        ? sel.toString()
        : lines.slice(startLine - 1, endLine).join("\n");
    activeCodeSelection = {
      path: tab.fileData.path,
      name: tab.fileData.name,
      language: tab.fileData.language,
      startLine,
      endLine,
      snippet,
    };
    lineSelectAnchor = { path: tab.fileData.path, line: startLine };
    updateCodeSelectionUI();
  };

  document.addEventListener("mouseup", (ev) => {
    captureTextLineSelection(ev.target as HTMLElement | null);
  });

  rootEl.addEventListener("keyup", (ev) => {
    const target = ev.target as HTMLElement;
    if (target.matches("textarea[data-nb-cell]")) {
      captureTextLineSelection(target);
    }
  });

  // Paste screenshots/files directly into Agent Chat textarea
  rootEl.addEventListener("paste", (ev) => {
    const target = ev.target as HTMLElement;
    if (!target.dataset?.agentInput) return;
    const aid = target.dataset.agentInput as "claude" | "codex";
    const items = ev.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (let i = 0; i < items.length; i++) {
      if (items[i].kind === "file") {
        const f = items[i].getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      if (!ev.clipboardData?.getData("text/plain")) ev.preventDefault();
      void uploadLocalFilesToAgent(aid, files);
    }
  });

  // VS Code-style Tab Drag-and-Drop (reorder, cross-group move, drag-to-split)
  const clearWbDragVisuals = () => {
    rootEl
      .querySelectorAll(".wb-tab.dragging, .wb-tab.drop-before, .wb-tab.drop-after, .wb-group-tabbar.drop-bar-active")
      .forEach((el) =>
        el.classList.remove("dragging", "drop-before", "drop-after", "drop-bar-active")
      );
    rootEl.querySelectorAll<HTMLElement>(".wb-drop-overlay").forEach((el) => {
      el.className = "wb-drop-overlay";
    });
  };

  rootEl.addEventListener("dragstart", (ev) => {
    const tabEl = (ev.target as HTMLElement)?.closest<HTMLElement>(".wb-tab[data-drag-tab-id]");
    if (!tabEl) return;
    draggingWbTabId = tabEl.dataset.dragTabId || null;
    if (!draggingWbTabId) return;
    tabEl.classList.add("dragging");
    if (ev.dataTransfer) {
      ev.dataTransfer.effectAllowed = "move";
      ev.dataTransfer.setData("text/x-ft-tab", draggingWbTabId);
    }
  });

  rootEl.addEventListener("dragend", () => {
    draggingWbTabId = null;
    clearWbDragVisuals();
  });

  // Drag & drop any files onto Agent Chat composer card OR drag workbench tabs to reorder/split
  rootEl.addEventListener("dragover", (ev) => {
    if (draggingWbTabId) {
      const target = ev.target as HTMLElement;
      const hoverTab = target.closest<HTMLElement>(".wb-tab[data-drag-tab-id]");
      const dropBar = target.closest<HTMLElement>("[data-wb-drop-bar]");
      const dropPane = target.closest<HTMLElement>("[data-wb-drop-pane]");
      if (hoverTab || dropBar || dropPane) {
        ev.preventDefault();
        if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
        clearWbDragVisuals();
        if (hoverTab && hoverTab.dataset.dragTabId !== draggingWbTabId) {
          const r = hoverTab.getBoundingClientRect();
          const after = ev.clientX > r.left + r.width / 2;
          hoverTab.classList.add(after ? "drop-after" : "drop-before");
        } else if (dropBar) {
          dropBar.closest(".wb-group-tabbar")?.classList.add("drop-bar-active");
        } else if (dropPane) {
          const grp = Number(dropPane.dataset.wbDropPane);
          const ov = dropPane.querySelector<HTMLElement>(".wb-drop-overlay");
          if (ov) {
            const r = dropPane.getBoundingClientRect();
            const relX = (ev.clientX - r.left) / Math.max(1, r.width);
            if (!hasRightGroup() && relX > 0.62) {
              ov.className = "wb-drop-overlay active zone-right";
            } else if (!hasRightGroup() && relX < 0.32 && getGroupTabs(0).length > 1) {
              ov.className = "wb-drop-overlay active zone-left";
            } else {
              ov.className = "wb-drop-overlay active zone-full";
            }
          }
          void grp;
        }
      }
      return;
    }

    const card = (ev.target as HTMLElement)?.closest<HTMLElement>("[data-agent-drop]");
    if (!card) return;
    ev.preventDefault();
    card.classList.add("drop-active");
  });

  rootEl.addEventListener("dragleave", (ev) => {
    const card = (ev.target as HTMLElement)?.closest<HTMLElement>("[data-agent-drop]");
    if (!card) return;
    if (!card.contains(ev.relatedTarget as Node | null)) {
      card.classList.remove("drop-active");
    }
  });

  rootEl.addEventListener("drop", (ev) => {
    if (draggingWbTabId) {
      const draggedId = draggingWbTabId;
      draggingWbTabId = null;
      const target = ev.target as HTMLElement;
      const hoverTab = target.closest<HTMLElement>(".wb-tab[data-drag-tab-id]");
      const dropBar = target.closest<HTMLElement>("[data-wb-drop-bar]");
      const dropPane = target.closest<HTMLElement>("[data-wb-drop-pane]");
      clearWbDragVisuals();

      if (hoverTab) {
        ev.preventDefault();
        const targetId = hoverTab.dataset.dragTabId!;
        const targetGrp: 0 | 1 = hoverTab.dataset.dragGrp === "1" ? 1 : 0;
        const r = hoverTab.getBoundingClientRect();
        const after = ev.clientX > r.left + r.width / 2;
        moveWorkbenchTab(draggedId, targetGrp, targetId, after);
        return;
      }
      if (dropBar) {
        ev.preventDefault();
        const targetGrp: 0 | 1 = dropBar.dataset.wbDropBar === "1" ? 1 : 0;
        moveWorkbenchTab(draggedId, targetGrp);
        return;
      }
      if (dropPane) {
        ev.preventDefault();
        const paneGrp: 0 | 1 = dropPane.dataset.wbDropPane === "1" ? 1 : 0;
        const r = dropPane.getBoundingClientRect();
        const relX = (ev.clientX - r.left) / Math.max(1, r.width);
        if (!hasRightGroup() && relX > 0.62) {
          moveWorkbenchTab(draggedId, 1);
        } else if (!hasRightGroup() && relX < 0.32 && getGroupTabs(0).length > 1) {
          // Put dragged tab on left, move other tabs to right
          for (const other of getGroupTabs(0)) {
            if (other.id !== draggedId) other.groupIdx = 1;
          }
          const dragged = getTab(draggedId);
          if (dragged) dragged.groupIdx = 0;
          primaryTabId = draggedId;
          secondaryTabId = getGroupTabs(1)[0]?.id || null;
          focusedSlot = "primary";
          normalizeWorkbenchGroups();
          syncLegacyFileAliases();
          renderPreview();
          scheduleSaveWorkspaceSnapshot();
        } else {
          moveWorkbenchTab(draggedId, paneGrp);
        }
        return;
      }
      return;
    }

    const card = (ev.target as HTMLElement)?.closest<HTMLElement>("[data-agent-drop]");
    if (!card) return;
    ev.preventDefault();
    card.classList.remove("drop-active");
    const aid = card.dataset.agentDrop as "claude" | "codex";
    const files = ev.dataTransfer?.files;
    if (files && files.length > 0) {
      void uploadLocalFilesToAgent(aid, files);
    }
  });

  rootEl.addEventListener("contextmenu", (ev) => {
    const target = ev.target as HTMLElement | null;
    if (!target) return;
    const row = target.closest<HTMLElement>("[data-row-path], [data-hit-path]");
    if (row) {
      const rowPath = row.dataset.rowPath || row.dataset.hitPath;
      if (rowPath) {
        ev.preventDefault();
        const isDir = (row.dataset.rowIsdir || row.dataset.hitIsdir) === "1";
        const name = rowPath.split("/").filter(Boolean).pop() || rowPath;
        openContextMenu({ x: ev.clientX, y: ev.clientY, path: rowPath, name, isDir });
        return;
      }
    }
    const wbTab = target.closest<HTMLElement>(".wb-tab[data-tab-id]");
    if (wbTab && wbTab.dataset.tabId) {
      const tab = getTab(wbTab.dataset.tabId);
      if (tab && tab.kind === "file" && tab.path) {
        ev.preventDefault();
        openContextMenu({
          x: ev.clientX,
          y: ev.clientY,
          path: tab.path,
          name: tab.title,
          isDir: false,
          tabId: tab.id,
        });
      }
    }
  });

  rootEl.addEventListener("dblclick", (ev) => {
    const imgEl = (ev.target as HTMLElement | null)?.closest<HTMLElement>("[data-nb-img-el]");
    if (!imgEl || !imgEl.dataset.nbImgEl) return;
    const key = imgEl.dataset.nbImgEl;
    const entry = nbImageStore.get(key);
    if (!entry) return;
    imgLightboxState = {
      imgKey: key,
      base64: entry.base64,
      mimeType: entry.mimeType,
      zoomPct: 0,
      baseW: 0,
    };
    renderImgLightbox();
  });

  rootEl.addEventListener(
    "wheel",
    (ev) => {
      const target = ev.target as HTMLElement | null;
      // 1. Mouse wheel zoom inside fullscreen image lightbox (Shift+wheel scrolls horizontally)
      if (imgLightboxState && target?.closest("#ft-lightbox-stage")) {
        if (ev.shiftKey) return;
        ev.preventDefault();
        const cur = imgLightboxState.zoomPct === 0 ? 100 : imgLightboxState.zoomPct;
        const step = ev.ctrlKey ? -ev.deltaY * 1.4 : ev.deltaY < 0 ? 18 : -18;
        applyLightboxZoomInPlace(cur + step, ev.clientX, ev.clientY);
        return;
      }

      // 2. Inline notebook image zoom on Ctrl/Cmd+wheel or trackpad pinch
      const nbCard = target?.closest<HTMLElement>("[data-nb-img-card]");
      if (nbCard && nbCard.dataset.nbImgCard && (ev.ctrlKey || ev.metaKey)) {
        ev.preventDefault();
        const key = nbCard.dataset.nbImgCard;
        const cur = nbImageZoomPct.get(key) ?? 100;
        const step = Math.abs(ev.deltaY) < 40 ? -ev.deltaY * 1.5 : ev.deltaY < 0 ? 20 : -20;
        updateInlineNbImageZoom(key, cur + step, ev.clientX, ev.clientY);
        return;
      }

      const strip = target?.closest<HTMLElement>(".wb-tabs-left, .ft-inst-tabs");
      if (!strip || strip.scrollWidth <= strip.clientWidth + 1) return;
      const delta = Math.abs(ev.deltaX) > Math.abs(ev.deltaY) ? ev.deltaX : ev.deltaY;
      if (delta !== 0) {
        strip.scrollLeft += delta;
        ev.preventDefault();
      }
    },
    { passive: false }
  );

  // Smooth click-and-drag panning on zoomed notebook images and fullscreen lightbox images
  let imgPanState: {
    container: HTMLElement;
    imgEl: HTMLElement;
    startX: number;
    startY: number;
    startLeft: number;
    startTop: number;
  } | null = null;

  document.addEventListener("mousedown", (ev) => {
    const target = ev.target as HTMLElement | null;
    if (ev.button === 0 && target) {
      if (target.id === "ft-lightbox-img") {
        const stage = document.getElementById("ft-lightbox-stage");
        if (stage && (stage.scrollWidth > stage.clientWidth + 2 || stage.scrollHeight > stage.clientHeight + 2)) {
          ev.preventDefault();
          target.classList.add("panning");
          imgPanState = {
            container: stage,
            imgEl: target,
            startX: ev.clientX,
            startY: ev.clientY,
            startLeft: stage.scrollLeft,
            startTop: stage.scrollTop,
          };
          return;
        }
      }
      if (target.classList.contains("nb-out-img")) {
        const card = target.closest<HTMLElement>(".nb-img-card.zoomed");
        const vp = card?.querySelector<HTMLElement>(".nb-img-viewport");
        if (vp && (vp.scrollWidth > vp.clientWidth + 2 || vp.scrollHeight > vp.clientHeight + 2)) {
          ev.preventDefault();
          target.classList.add("panning");
          imgPanState = {
            container: vp,
            imgEl: target,
            startX: ev.clientX,
            startY: ev.clientY,
            startLeft: vp.scrollLeft,
            startTop: vp.scrollTop,
          };
          return;
        }
      }
    }
    if (ctxMenuState && (!target || !target.closest("#ft-ctx-menu"))) {
      closeContextMenu();
    }
    if (
      dockPadState &&
      (!target || (!target.closest("#ft-dock-pad") && !target.closest('[data-action="toggle-dock-pad"]')))
    ) {
      closeDockPad();
    }
    if (fileInfoModalState && target && target.id === "ft-info-modal") {
      closeFileInfoModal();
    }
    if (renameModalState && !renameModalState.submitting && target && target.id === "ft-rename-modal") {
      closeRenameModal();
    }
    if (archiveModalState && !archiveModalState.submitting && target && target.id === "ft-archive-modal") {
      closeArchiveModal();
    }
    if (imgLightboxState && target && target.id === "ft-lightbox-stage") {
      // Ignore clicks on the horizontal or vertical scrollbar tracks!
      const rect = target.getBoundingClientRect();
      const clickedScrollbar =
        ev.clientX >= rect.left + target.clientWidth || ev.clientY >= rect.top + target.clientHeight;
      if (!clickedScrollbar) {
        closeImgLightbox();
      }
    }
    if (updateModalOpen && !updateApplying && target && target.id === "ft-update-modal") {
      closeUpdateModal();
    }
  });

  document.addEventListener("mousemove", (ev) => {
    if (!imgPanState) return;
    imgPanState.container.scrollLeft = imgPanState.startLeft - (ev.clientX - imgPanState.startX);
    imgPanState.container.scrollTop = imgPanState.startTop - (ev.clientY - imgPanState.startY);
  });

  document.addEventListener("mouseup", () => {
    if (!imgPanState) return;
    imgPanState.imgEl.classList.remove("panning");
    imgPanState = null;
  });

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      if (imgLightboxState) {
        closeImgLightbox();
        return;
      }
    }
    if (ev.key === "Enter" && renameModalState && !renameModalState.submitting) {
      const active = document.activeElement as HTMLElement | null;
      if (active && active.id === "ft-rename-input") {
        ev.preventDefault();
        void submitRenameModal();
        return;
      }
    }
    if (ev.key === "Enter" && archiveModalState && !archiveModalState.submitting) {
      const active = document.activeElement as HTMLElement | null;
      if (
        active &&
        (active.id === "ft-archive-out-name" ||
          active.id === "ft-archive-out-dir" ||
          active.id === "ft-archive-dest-dir")
      ) {
        ev.preventDefault();
        void submitArchiveModal();
        return;
      }
    }
    if (ev.key === "Escape") {
      if (ctxMenuState) closeContextMenu();
      if (dockPadState) closeDockPad();
      if (fileInfoModalState) closeFileInfoModal();
      if (renameModalState && !renameModalState.submitting) closeRenameModal();
      if (archiveModalState && !archiveModalState.submitting) closeArchiveModal();
      if (updateModalOpen && !updateApplying) closeUpdateModal();
    }
  });

  bindDragHandles();
}

// --- Lifecycle & Host Handshake ---
app.ontoolinput = () => {
  if (!initialized) {
    rootLoading = true;
    renderTree();
  }
};

app.ontoolresult = (result) => {
  rootLoading = false;
  if (result.structuredContent) {
    applyInitPayload(result.structuredContent as unknown as AppInitPayload);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    isDarkTheme = ctx.theme === "dark";
    termManager.setTheme(isDarkTheme);
  }
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function bootstrap(): Promise<void> {
  mountShell();
  bindEvents();
  renderAll(true);

  if (IS_STANDALONE && STANDALONE_CFG) {
    const theme = STANDALONE_CFG.theme === "light" ? "light" : "dark";
    applyDocumentTheme(theme);
    isDarkTheme = theme === "dark";
    termManager.setTheme(isDarkTheme);
    canAttachContext = false;
    canOpenLinks = true;

    window.addEventListener("beforeunload", () => {
      const snap = captureWorkspaceSnapshot();
      try {
        if (snap) {
          void fetch("/api/tool", {
            method: "POST",
            keepalive: true,
            headers: {
              "Content-Type": "application/json",
              "x-ft-token": STANDALONE_CFG.token,
            },
            body: JSON.stringify({
              name: "ft_save_state",
              args: { workspaceSnapshots: { [snap.key]: snap } },
            }),
          });
        }
        if (STANDALONE_CFG.windowId && !standaloneDockingBack) {
          void fetch("/api/tool", {
            method: "POST",
            keepalive: true,
            headers: {
              "Content-Type": "application/json",
              "x-ft-token": STANDALONE_CFG.token,
            },
            body: JSON.stringify({
              name: "ft_window_closed",
              args: { windowId: STANDALONE_CFG.windowId },
            }),
          });
        }
      } catch {
        // ignore
      }
    });

    const payload = await callTool<AppInitPayload>("ft_get_init", {});
    applyInitPayload(payload);
    if (STANDALONE_CFG.blank) {
      mode = "remote";
      remoteConnected = false;
      activeRemote = null;
      clearTreeState();
      clearPreviewState();
      rootPath = "";
      renderAll(true);
    } else if (STANDALONE_CFG.wsKey) {
      await openWorkspaceByKey(STANDALONE_CFG.wsKey);
    }
    updateWindowTitle();
    renderInstanceBar();
    startStandaloneHeartbeat();
    startFileAutoRefreshWatcher();
    window.addEventListener("focus", () => {
      void pollOpenFilesForChanges();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") void pollOpenFilesForChanges();
    });
    return;
  }

  window.addEventListener("focus", () => {
    void checkDockBackHandoff();
    void pollOpenFilesForChanges();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      void checkDockBackHandoff();
      void pollOpenFilesForChanges();
    }
  });
  startFileAutoRefreshWatcher();

  await app.connect();

  const ctx = app.getHostContext();
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
    isDarkTheme = ctx.theme === "dark";
    termManager.setTheme(isDarkTheme);
  }
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities();
  canAttachContext = Boolean(caps?.updateModelContext);
  canOpenLinks = Boolean(caps?.openLinks);
  renderPreview();

  window.setTimeout(async () => {
    if (!initialized) {
      try {
        const payload = await callTool<AppInitPayload>("ft_get_init", {});
        applyInitPayload(payload);
      } catch (err) {
        bannerError = err instanceof Error ? err.message : String(err);
        renderTreeHeaderAndFooter();
      }
    }
  }, 450);
}

bootstrap().catch((err) => {
  bannerError = `初始化 File Tree 失败：${err instanceof Error ? err.message : String(err)}`;
  renderTreeHeaderAndFooter();
});
