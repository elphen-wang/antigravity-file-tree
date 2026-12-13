import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { spawn } from "node:child_process";
import type { RemoteTarget, SourceMode } from "./types.js";

export interface DockBackSignal {
  id: string;
  windowId?: string;
  wsKey?: string;
  originIndex?: number;
  mode?: SourceMode;
  rootPath?: string;
  remote?: RemoteTarget;
  atMs: number;
}

export interface StandaloneWindowInfo {
  windowId: string;
  wsKey: string;
  label: string;
  originIndex?: number;
  openedAtMs: number;
  lastHeartbeatMs: number;
  recallRequested: boolean;
}

type ToolDispatcher = (name: string, args: Record<string, unknown>) => Promise<unknown>;

let bridgeServer: http.Server | null = null;
let bridgePort = 0;
const bridgeToken = crypto.randomBytes(24).toString("hex");
let pendingDockBack: DockBackSignal | null = null;
const activeWindows = new Map<string, StandaloneWindowInfo>();

const MAX_BODY_BYTES = 25 * 1024 * 1024;

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error("Request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function isLocalHostHeader(host: string | undefined): boolean {
  if (!host) return false;
  return (
    host.startsWith("127.0.0.1:") ||
    host.startsWith("localhost:") ||
    host === "127.0.0.1" ||
    host === "localhost"
  );
}

function pruneStaleWindows(): StandaloneWindowInfo[] {
  const now = Date.now();
  for (const [id, win] of activeWindows) {
    // Allow 12s startup grace before first heartbeat, then expire after 9s without heartbeat
    const startupGrace = now - win.openedAtMs < 12000;
    if (!startupGrace && now - win.lastHeartbeatMs > 9000) {
      activeWindows.delete(id);
    }
  }
  return Array.from(activeWindows.values());
}

export async function ensureStandaloneBridge(
  readAppHtml: () => Promise<string>,
  dispatchTool: ToolDispatcher
): Promise<{ port: number; token: string }> {
  if (bridgeServer && bridgePort > 0) {
    return { port: bridgePort, token: bridgeToken };
  }

  const srv = http.createServer(async (req, res) => {
    try {
      if (!isLocalHostHeader(req.headers.host)) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Forbidden host");
        return;
      }

      const parsedUrl = new URL(req.url || "/", `http://127.0.0.1:${bridgePort || 80}`);

      if (req.method === "GET" && parsedUrl.pathname === "/") {
        const tok = parsedUrl.searchParams.get("token") || "";
        if (tok !== bridgeToken) {
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Invalid session token");
          return;
        }

        const wsKey = parsedUrl.searchParams.get("ws") || "";
        const windowId = parsedUrl.searchParams.get("win") || `win-${Date.now()}`;
        const theme = parsedUrl.searchParams.get("theme") === "light" ? "light" : "dark";
        const blank = parsedUrl.searchParams.get("blank") === "1";

        const rawHtml = await readAppHtml();
        const cfgJson = JSON.stringify({
          token: bridgeToken,
          wsKey,
          windowId,
          theme,
          blank,
        }).replace(/<\//g, "<\\/");
        const inject = `<script>window.__FT_STANDALONE__=${cfgJson};</script>`;
        const html = rawHtml.includes("</head>")
          ? rawHtml.replace("</head>", `${inject}\n</head>`)
          : `${inject}\n${rawHtml}`;

        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(html);
        return;
      }

      if (req.method === "POST" && parsedUrl.pathname === "/api/tool") {
        const tok = String(req.headers["x-ft-token"] || "");
        if (tok !== bridgeToken) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ isError: true, error: "Invalid token" }));
          return;
        }
        const origin = req.headers.origin;
        if (
          origin &&
          !origin.startsWith(`http://127.0.0.1:${bridgePort}`) &&
          !origin.startsWith(`http://localhost:${bridgePort}`)
        ) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ isError: true, error: "Cross-origin rejected" }));
          return;
        }

        const bodyText = await readRequestBody(req);
        const payload = JSON.parse(bodyText || "{}") as {
          name?: string;
          args?: Record<string, unknown>;
        };
        if (!payload.name || typeof payload.name !== "string") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ isError: true, error: "Missing tool name" }));
          return;
        }

        const result = await dispatchTool(payload.name, payload.args || {});
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify(result));
        return;
      }

      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        })
      );
    }
  });

  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        bridgePort = addr.port;
        bridgeServer = srv;
        resolve();
      } else {
        reject(new Error("Failed to bind local standalone bridge"));
      }
    });
  });

  return { port: bridgePort, token: bridgeToken };
}

function launchDesktopWindowUrl(url: string, dataDir: string): "app-window" | "browser" {
  const profileDir = path.join(dataDir, "window-profile");
  try {
    fs.mkdirSync(profileDir, { recursive: true });
  } catch {
    // ignore
  }

  if (process.platform === "darwin") {
    const chromiumBins = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ];
    for (const binPath of chromiumBins) {
      if (fs.existsSync(binPath)) {
        const child = spawn(
          binPath,
          [
            `--app=${url}`,
            "--new-window",
            `--user-data-dir=${profileDir}`,
            "--window-size=1260,840",
            "--no-first-run",
            "--no-default-browser-check",
          ],
          {
            detached: true,
            stdio: "ignore",
          }
        );
        child.unref();
        return "app-window";
      }
    }
    const child = spawn("open", [url], { detached: true, stdio: "ignore" });
    child.unref();
    return "browser";
  }

  if (process.platform === "linux") {
    const linuxBins = ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"];
    for (const bin of linuxBins) {
      try {
        const child = spawn(
          bin,
          [
            `--app=${url}`,
            "--new-window",
            `--user-data-dir=${profileDir}`,
            "--window-size=1260,840",
            "--no-first-run",
          ],
          { detached: true, stdio: "ignore" }
        );
        child.unref();
        return "app-window";
      } catch {
        // try next
      }
    }
    const child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
    child.unref();
    return "browser";
  }

  const child = spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" });
  child.unref();
  return "browser";
}

export async function openStandaloneWindow(opts: {
  dataDir: string;
  readAppHtml: () => Promise<string>;
  dispatchTool: ToolDispatcher;
  wsKey?: string;
  label?: string;
  originIndex?: number;
  theme?: "dark" | "light";
  blank?: boolean;
}): Promise<{ ok: boolean; url: string; windowId: string; appMode: "app-window" | "browser" }> {
  const { port, token } = await ensureStandaloneBridge(opts.readAppHtml, opts.dispatchTool);
  const windowId = `win-${crypto.randomBytes(4).toString("hex")}`;
  const params = new URLSearchParams({
    token,
    win: windowId,
    theme: opts.theme === "light" ? "light" : "dark",
  });
  if (opts.wsKey) params.set("ws", opts.wsKey);
  if (opts.blank) params.set("blank", "1");

  const now = Date.now();
  activeWindows.set(windowId, {
    windowId,
    wsKey: opts.wsKey || "",
    label: opts.label || "File Tree",
    originIndex: opts.originIndex,
    openedAtMs: now,
    lastHeartbeatMs: now,
    recallRequested: false,
  });

  const url = `http://127.0.0.1:${port}/?${params.toString()}`;
  const appMode = launchDesktopWindowUrl(url, opts.dataDir);
  return { ok: true, url, windowId, appMode };
}

export function heartbeatStandaloneWindow(opts: {
  windowId: string;
  wsKey?: string;
  label?: string;
}): { ok: boolean; recallRequested: boolean } {
  const existing = activeWindows.get(opts.windowId);
  const now = Date.now();
  if (existing) {
    existing.lastHeartbeatMs = now;
    if (opts.wsKey !== undefined) existing.wsKey = opts.wsKey;
    if (opts.label) existing.label = opts.label;
    return { ok: true, recallRequested: existing.recallRequested };
  }
  activeWindows.set(opts.windowId, {
    windowId: opts.windowId,
    wsKey: opts.wsKey || "",
    label: opts.label || "File Tree",
    openedAtMs: now,
    lastHeartbeatMs: now,
    recallRequested: false,
  });
  return { ok: true, recallRequested: false };
}

export function markStandaloneWindowClosed(windowId: string): { ok: boolean } {
  activeWindows.delete(windowId);
  return { ok: true };
}

export function recallStandaloneWindow(windowId: string): {
  ok: boolean;
  immediate: boolean;
  wsKey?: string;
} {
  pruneStaleWindows();
  const win = activeWindows.get(windowId);
  if (!win) {
    return { ok: true, immediate: true };
  }
  win.recallRequested = true;
  return { ok: true, immediate: false, wsKey: win.wsKey };
}

export function signalDockBackToAntigravity(opts: {
  windowId?: string;
  wsKey?: string;
  originIndex?: number;
  mode?: SourceMode;
  rootPath?: string;
  remote?: RemoteTarget;
}): { ok: boolean; signal: DockBackSignal } {
  const existingWin = opts.windowId ? activeWindows.get(opts.windowId) : undefined;
  const resolvedOriginIdx =
    typeof opts.originIndex === "number" ? opts.originIndex : existingWin?.originIndex;
  if (opts.windowId) {
    activeWindows.delete(opts.windowId);
  }
  const signal: DockBackSignal = {
    id: `dock-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
    windowId: opts.windowId,
    wsKey: opts.wsKey,
    ...(typeof resolvedOriginIdx === "number" ? { originIndex: resolvedOriginIdx } : {}),
    mode: opts.mode,
    rootPath: opts.rootPath,
    remote: opts.remote,
    atMs: Date.now(),
  };
  pendingDockBack = signal;

  if (process.platform === "darwin") {
    const antigravityApps = [
      "/Applications/Antigravity.app",
      "/Applications/Google Antigravity.app",
    ];
    const targetApp = antigravityApps.find((p) => fs.existsSync(p)) || "Antigravity";
    try {
      const child = spawn("open", ["-a", targetApp], { detached: true, stdio: "ignore" });
      child.unref();
    } catch {
      // non-fatal
    }
  }

  return { ok: true, signal };
}

export function pollDockBackSignal(consume = false): {
  signal: DockBackSignal | null;
  activeWindows: StandaloneWindowInfo[];
} {
  const cur = pendingDockBack;
  if (consume && cur) pendingDockBack = null;
  return { signal: cur, activeWindows: pruneStaleWindows() };
}

process.on("exit", () => {
  try {
    bridgeServer?.close();
  } catch {
    // ignore
  }
});
