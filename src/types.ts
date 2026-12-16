export type SourceMode = "local" | "remote";
export type DockPosition = "right" | "bottom" | "top" | "left";
export type TermDockPosition = "bottom" | "top" | "right";
export type UiLang = "zh" | "en" | "ja" | "ko";

export interface RemoteTarget {
  host: string;
  user?: string;
  port?: number;
  identityFile?: string;
}

export interface RemoteProfile extends RemoteTarget {
  id: string;
  label: string;
  defaultPath: string;
  fromSshConfig?: boolean;
}

export interface Bookmark {
  id: string;
  label: string;
  mode: SourceMode;
  path: string;
  remote?: RemoteTarget;
}

export interface ProjectCandidate {
  name: string;
  path: string;
  markers: string[];
  pinned?: boolean;
  isDefault?: boolean;
}

export interface HostProjectConfig {
  defaultPath?: string;
  pinned: Array<{ label: string; path: string }>;
}

export interface TreeEntry {
  name: string;
  path: string;
  type: "dir" | "file" | "symlink";
  isDir: boolean;
  size: number;
  mtimeMs: number;
  symlinkTarget?: string;
}

export interface ListDirResult {
  mode: SourceMode;
  path: string;
  parentPath: string | null;
  entries: TreeEntry[];
  truncated: boolean;
  totalCount: number;
  host?: string;
}

export interface FilePreviewResult {
  mode: SourceMode;
  path: string;
  name: string;
  size: number;
  mtimeMs?: number;
  isBinary: boolean;
  isImage: boolean;
  isPdf?: boolean;
  isNotebook?: boolean;
  mimeType?: string;
  dataUrl?: string;
  pdfBase64?: string;
  content?: string;
  truncated: boolean;
  lineCount?: number;
  language?: string;
  host?: string;
}

export interface FileStatEntry {
  exists: boolean;
  isDir?: boolean;
  size: number;
  mtimeMs: number;
}

export interface StatFilesResult {
  mode: SourceMode;
  stats: Record<string, FileStatEntry>;
}

export interface FileInfoResult {
  mode: SourceMode;
  path: string;
  name: string;
  parentDir: string;
  type: "file" | "dir" | "symlink";
  symlinkTarget?: string;
  size: number;
  mtimeMs: number;
  atimeMs: number;
  ctimeMs: number;
  birthtimeMs?: number;
  permissions: string;
  modeOctal: string;
  owner?: string;
  group?: string;
  extension?: string;
  lineCount?: number;
  childCount?: number;
  host?: string;
}

export interface SearchHit {
  name: string;
  path: string;
  relativePath: string;
  isDir: boolean;
}

export interface SearchTreeResult {
  mode: SourceMode;
  rootPath: string;
  query: string;
  hits: SearchHit[];
  truncated: boolean;
}

export interface NotebookOutput {
  output_type: "stream" | "execute_result" | "display_data" | "error";
  name?: "stdout" | "stderr";
  text?: string | string[];
  data?: Record<string, string | string[]>;
  execution_count?: number | null;
  ename?: string;
  evalue?: string;
  traceback?: string[];
}

export interface NotebookRunResult {
  executionCount: number;
  outputs: NotebookOutput[];
  durationMs: number;
  pythonPath: string;
}

export interface PythonEnvInfo {
  label: string;
  path: string;
  version?: string;
}

export interface AgentModelOption {
  id: string;
  label: string;
  description?: string;
}

export interface CodingAgentInfo {
  id: "claude" | "codex";
  name: string;
  installed: boolean;
  command: string;
  version?: string;
  source?: "cli" | "extension";
  defaultModel?: string;
  defaultEffort?: string;
  models?: AgentModelOption[];
}

export interface AgentChatBlock {
  type: "text" | "thinking" | "tool" | "error";
  text?: string;
  toolId?: string;
  toolName?: string;
  toolInput?: string;
  toolOutput?: string;
  toolStatus?: "running" | "done" | "error";
}

export interface AgentTurnPollResult {
  runId: string;
  status: "running" | "done" | "error" | "stopped";
  sessionId?: string;
  model?: string;
  blocks: AgentChatBlock[];
  costUsd?: number;
  durationMs?: number;
  error?: string;
}

export interface AgentHistorySummary {
  sessionId: string;
  title: string;
  cwd: string;
  model?: string;
  updatedAtMs: number;
  filePath?: string;
  matchesCwd?: boolean;
}

export interface AgentHistoryMessage {
  role: "user" | "assistant";
  text?: string;
  blocks?: AgentChatBlock[];
  model?: string;
}

export interface AgentHistoryDetail {
  sessionId: string;
  title: string;
  cwd: string;
  model?: string;
  messages: AgentHistoryMessage[];
  truncated?: boolean;
}

export interface JupyterServerInfo {
  url: string;
  token: string;
  port: number;
  rootDir: string;
  pid?: number;
}

export interface JupyterKernelSpec {
  name: string;
  displayName: string;
  language: string;
  executable: string;
}

export interface JupyterDiscoverResult {
  servers: JupyterServerInfo[];
  kernelspecs: JupyterKernelSpec[];
}

export interface TerminalCreateResult {
  sessionId: string;
  title: string;
  cwd: string;
  mode: SourceMode;
  host?: string;
}

export interface TerminalPollResult {
  sessionId: string;
  output: string;
  nextCursor: number;
  alive: boolean;
  exitCode: number | null;
}

export interface AgentPreference {
  selectedModel?: string;
  customModel?: string;
  selectedEffort?: string;
  permissionMode?: string;
}

export interface SavedWorkbenchTab {
  kind: "file" | "agent";
  title: string;
  path?: string;
  agentId?: "claude" | "codex";
  sessionId?: string;
  sessionTitle?: string;
  groupIdx?: 0 | 1;
}

export interface WorkspaceSnapshot {
  key: string;
  mode: SourceMode;
  rootPath: string;
  remote?: RemoteTarget;
  expandedDirs: string[];
  selectedPath?: string;
  openTabs: SavedWorkbenchTab[];
  primaryTabId?: string;
  secondaryTabId?: string;
  wbSplitPct?: number;
  treeCollapsed?: boolean;
  updatedAtMs: number;
}

export interface StagedUploadResult {
  path: string;
  name: string;
  bytes: number;
  mimeType: string;
  isImage: boolean;
}

export interface PersistedState {
  lastMode: SourceMode;
  lastLocalPath: string;
  lastRemoteProfileId?: string;
  lastRemotePath?: string;
  showHidden: boolean;
  bookmarks: Bookmark[];
  remoteProfiles: RemoteProfile[];
  recentLocalPaths: string[];
  hostProjects: Record<string, HostProjectConfig>;
  pythonByHost: Record<string, string>;
  agentPrefs?: Record<string, AgentPreference>;
  workspaceSnapshots?: Record<string, WorkspaceSnapshot>;
  lang?: UiLang;
  previewDock?: DockPosition;
  termDock?: TermDockPosition;
  ignoredUpdateId?: string;
  lastUpdateCheckMs?: number;
}

export interface UpdateCheckResult {
  ok: boolean;
  repo: string;
  repoUrl: string;
  hasUpdate: boolean;
  source?: "release" | "commit";
  updateId?: string;
  currentVersion: string;
  currentCommit?: string;
  latestVersion?: string;
  latestCommit?: string;
  aheadBy?: number;
  publishedAt?: string;
  releaseTitle?: string;
  releaseNotes?: string;
  highlights: string[];
  releaseUrl?: string;
  canAutoUpdate: boolean;
  installMethod: "git" | "archive";
  error?: string;
}

export interface UpdateApplyResult {
  ok: boolean;
  method: "git" | "archive";
  newVersion?: string;
  newCommit?: string;
  needsReload?: boolean;
  error?: string;
}

export interface QuickRoot {
  label: string;
  path: string;
}

export interface AppInitPayload {
  state: PersistedState;
  sshConfigHosts: RemoteProfile[];
  quickRoots: QuickRoot[];
  initialListing?: ListDirResult;
  initialError?: string;
  startHome?: boolean;
  overrideTarget?: {
    mode: SourceMode;
    path?: string;
    remote?: RemoteTarget;
  };
}
