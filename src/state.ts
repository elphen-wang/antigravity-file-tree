import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import type {
  AgentPreference,
  HostProjectConfig,
  PersistedState,
  SavedWorkbenchTab,
  WorkspaceSnapshot,
} from "./types.js";

const DEFAULT_STATE: PersistedState = {
  lastMode: "local",
  lastLocalPath: os.homedir(),
  showHidden: false,
  bookmarks: [],
  remoteProfiles: [],
  recentLocalPaths: [],
  hostProjects: {},
  pythonByHost: {},
  agentPrefs: {},
  workspaceSnapshots: {},
};

export function getStateFilePath(dataDir: string): string {
  return path.join(dataDir, "state.json");
}

function sanitizeHostProjects(raw: unknown): Record<string, HostProjectConfig> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, HostProjectConfig> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!val || typeof val !== "object") continue;
    const obj = val as Partial<HostProjectConfig>;
    out[key] = {
      defaultPath: typeof obj.defaultPath === "string" ? obj.defaultPath : undefined,
      pinned: Array.isArray(obj.pinned)
        ? obj.pinned
            .filter(
              (p): p is { label: string; path: string } =>
                Boolean(p && typeof p.label === "string" && typeof p.path === "string")
            )
            .slice(0, 30)
        : [],
    };
  }
  return out;
}

function sanitizeStringRecord(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" && v.trim()) out[k] = v.trim();
  }
  return out;
}

function sanitizeAgentPrefs(raw: unknown): Record<string, AgentPreference> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, AgentPreference> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k || !v || typeof v !== "object" || Array.isArray(v)) continue;
    const obj = v as Record<string, unknown>;
    const pref: AgentPreference = {};
    if (typeof obj.selectedModel === "string") pref.selectedModel = obj.selectedModel;
    if (typeof obj.customModel === "string") pref.customModel = obj.customModel;
    if (typeof obj.selectedEffort === "string") pref.selectedEffort = obj.selectedEffort;
    if (typeof obj.permissionMode === "string") pref.permissionMode = obj.permissionMode;
    out[k] = pref;
  }
  return out;
}

function mergeAgentPrefs(
  base: Record<string, AgentPreference> | undefined,
  patch: Record<string, AgentPreference> | undefined
): Record<string, AgentPreference> {
  const out: Record<string, AgentPreference> = { ...(base || {}) };
  if (!patch) return out;
  for (const [k, v] of Object.entries(sanitizeAgentPrefs(patch))) {
    out[k] = { ...(out[k] || {}), ...v };
  }
  return out;
}

function sanitizeWorkspaceSnapshots(raw: unknown): Record<string, WorkspaceSnapshot> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const entries: Array<[string, WorkspaceSnapshot]> = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k || !v || typeof v !== "object" || Array.isArray(v)) continue;
    const obj = v as Partial<WorkspaceSnapshot>;
    if (typeof obj.rootPath !== "string" || !obj.rootPath) continue;
    const tabs: SavedWorkbenchTab[] = Array.isArray(obj.openTabs)
      ? obj.openTabs
          .filter((t): t is SavedWorkbenchTab =>
            Boolean(t && (t.kind === "file" || t.kind === "agent") && typeof t.title === "string")
          )
          .slice(0, 20)
          .map((t) => ({
            kind: t.kind,
            title: t.title,
            ...(typeof t.path === "string" ? { path: t.path } : {}),
            ...(t.agentId === "claude" || t.agentId === "codex" ? { agentId: t.agentId } : {}),
            ...(typeof t.sessionId === "string" ? { sessionId: t.sessionId } : {}),
            ...(typeof t.sessionTitle === "string" ? { sessionTitle: t.sessionTitle } : {}),
            ...(t.groupIdx === 0 || t.groupIdx === 1 ? { groupIdx: t.groupIdx } : {}),
          }))
      : [];
    const expandedDirs = Array.isArray(obj.expandedDirs)
      ? obj.expandedDirs.filter((d): d is string => typeof d === "string" && d.length > 0).slice(0, 80)
      : [];
    entries.push([
      k,
      {
        key: typeof obj.key === "string" && obj.key ? obj.key : k,
        mode: obj.mode === "remote" ? "remote" : "local",
        rootPath: obj.rootPath,
        ...(obj.remote && typeof obj.remote.host === "string" ? { remote: obj.remote } : {}),
        expandedDirs,
        ...(typeof obj.selectedPath === "string" ? { selectedPath: obj.selectedPath } : {}),
        openTabs: tabs,
        ...(typeof obj.primaryTabId === "string" ? { primaryTabId: obj.primaryTabId } : {}),
        ...(typeof obj.secondaryTabId === "string" ? { secondaryTabId: obj.secondaryTabId } : {}),
        ...(typeof obj.wbSplitPct === "number" ? { wbSplitPct: obj.wbSplitPct } : {}),
        ...(typeof obj.treeCollapsed === "boolean" ? { treeCollapsed: obj.treeCollapsed } : {}),
        updatedAtMs: typeof obj.updatedAtMs === "number" ? obj.updatedAtMs : Date.now(),
      },
    ]);
  }
  entries.sort((a, b) => b[1].updatedAtMs - a[1].updatedAtMs);
  return Object.fromEntries(entries.slice(0, 40));
}

export async function loadState(dataDir: string): Promise<PersistedState> {
  try {
    const raw = await fs.readFile(getStateFilePath(dataDir), "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedState>;
    return {
      lastMode: parsed.lastMode === "remote" ? "remote" : "local",
      lastLocalPath:
        typeof parsed.lastLocalPath === "string" && parsed.lastLocalPath.length > 0
          ? parsed.lastLocalPath
          : os.homedir(),
      lastRemoteProfileId:
        typeof parsed.lastRemoteProfileId === "string" ? parsed.lastRemoteProfileId : undefined,
      lastRemotePath:
        typeof parsed.lastRemotePath === "string" ? parsed.lastRemotePath : undefined,
      showHidden: Boolean(parsed.showHidden),
      bookmarks: Array.isArray(parsed.bookmarks) ? parsed.bookmarks.slice(0, 50) : [],
      remoteProfiles: Array.isArray(parsed.remoteProfiles)
        ? parsed.remoteProfiles.slice(0, 50)
        : [],
      recentLocalPaths: Array.isArray(parsed.recentLocalPaths)
        ? parsed.recentLocalPaths.filter((p): p is string => typeof p === "string").slice(0, 12)
        : [],
      hostProjects: sanitizeHostProjects(parsed.hostProjects),
      pythonByHost: sanitizeStringRecord(parsed.pythonByHost),
      agentPrefs: sanitizeAgentPrefs(parsed.agentPrefs),
      workspaceSnapshots: sanitizeWorkspaceSnapshots(parsed.workspaceSnapshots),
      lang:
        parsed.lang && ["zh", "en", "ja", "ko"].includes(parsed.lang)
          ? parsed.lang
          : "zh",
      previewDock:
        parsed.previewDock && ["right", "bottom", "top", "left"].includes(parsed.previewDock)
          ? parsed.previewDock
          : undefined,
      termDock:
        parsed.termDock && ["bottom", "top", "right"].includes(parsed.termDock)
          ? parsed.termDock
          : undefined,
      ignoredUpdateId:
        typeof parsed.ignoredUpdateId === "string" && parsed.ignoredUpdateId.trim()
          ? parsed.ignoredUpdateId.trim()
          : undefined,
      lastUpdateCheckMs:
        typeof parsed.lastUpdateCheckMs === "number" && Number.isFinite(parsed.lastUpdateCheckMs)
          ? parsed.lastUpdateCheckMs
          : undefined,
    };
  } catch {
    return { ...DEFAULT_STATE };
  }
}

export async function saveState(
  dataDir: string,
  patch: Partial<PersistedState>
): Promise<PersistedState> {
  const current = await loadState(dataDir);
  const next: PersistedState = {
    ...current,
    ...patch,
    bookmarks: Array.isArray(patch.bookmarks)
      ? patch.bookmarks.slice(0, 50)
      : current.bookmarks,
    remoteProfiles: Array.isArray(patch.remoteProfiles)
      ? patch.remoteProfiles.slice(0, 50)
      : current.remoteProfiles,
    recentLocalPaths: Array.isArray(patch.recentLocalPaths)
      ? patch.recentLocalPaths.slice(0, 12)
      : current.recentLocalPaths,
    hostProjects:
      patch.hostProjects !== undefined
        ? sanitizeHostProjects({ ...current.hostProjects, ...patch.hostProjects })
        : current.hostProjects,
    pythonByHost:
      patch.pythonByHost !== undefined
        ? sanitizeStringRecord({ ...current.pythonByHost, ...patch.pythonByHost })
        : current.pythonByHost,
    agentPrefs:
      patch.agentPrefs !== undefined
        ? mergeAgentPrefs(current.agentPrefs, patch.agentPrefs)
        : current.agentPrefs || {},
    workspaceSnapshots:
      patch.workspaceSnapshots !== undefined
        ? sanitizeWorkspaceSnapshots({
            ...(current.workspaceSnapshots || {}),
            ...patch.workspaceSnapshots,
          })
        : current.workspaceSnapshots || {},
  };
  await fs.mkdir(dataDir, { recursive: true });
  const target = getStateFilePath(dataDir);
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmp, JSON.stringify(next, null, 2), "utf8");
  await fs.rename(tmp, target);
  return next;
}
