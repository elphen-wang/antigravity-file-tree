import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import type {
  RemoteTarget,
  SourceMode,
  TerminalCreateResult,
  TerminalPollResult,
} from "./types.js";

export interface TerminalTab {
  sessionId: string;
  title: string;
  cwd: string;
  mode: SourceMode;
  host?: string;
  term: Terminal;
  fit: FitAddon;
  el: HTMLDivElement;
  cursor: number;
  alive: boolean;
  exitCode: number | null;
  pendingInput: string;
  flushTimer: number | null;
}

type ToolCaller = <T>(name: string, args: Record<string, unknown>) => Promise<T>;

export class TerminalDrawerManager {
  private tabs: TerminalTab[] = [];
  private activeId: string | null = null;
  private stageEl: HTMLElement | null = null;
  private pollTimer: number | null = null;
  private pollingInFlight = false;
  private lastOutputAt = 0;
  private resizeObserver: ResizeObserver | null = null;
  private isDark = true;
  private callTool: ToolCaller;
  private onTabsChanged: () => void;

  constructor(callTool: ToolCaller, onTabsChanged: () => void) {
    this.callTool = callTool;
    this.onTabsChanged = onTabsChanged;
  }

  public mountStage(stageEl: HTMLElement): void {
    this.stageEl = stageEl;
    if (this.resizeObserver) this.resizeObserver.disconnect();
    this.resizeObserver = new ResizeObserver(() => {
      this.fitActive();
    });
    this.resizeObserver.observe(stageEl);
  }

  public setTheme(dark: boolean): void {
    this.isDark = dark;
    const theme = this.getXtermTheme();
    for (const tab of this.tabs) {
      tab.term.options.theme = theme;
    }
  }

  private getXtermTheme() {
    if (this.isDark) {
      return {
        background: "#111318",
        foreground: "#e5e7eb",
        cursor: "#60a5fa",
        selectionBackground: "rgba(96,165,250,0.32)",
        black: "#181b22",
        red: "#f87171",
        green: "#4ade80",
        yellow: "#facc15",
        blue: "#60a5fa",
        magenta: "#c084fc",
        cyan: "#22d3ee",
        white: "#e5e7eb",
      };
    }
    return {
      background: "#f8f9fb",
      foreground: "#18181b",
      cursor: "#2563eb",
      selectionBackground: "rgba(37,99,235,0.22)",
      black: "#18181b",
      red: "#dc2626",
      green: "#16a34a",
      yellow: "#ca8a04",
      blue: "#2563eb",
      magenta: "#9333ea",
      cyan: "#0891b2",
      white: "#f4f4f5",
    };
  }

  public getTabs(): ReadonlyArray<TerminalTab> {
    return this.tabs;
  }

  public getActiveTab(): TerminalTab | undefined {
    return this.tabs.find((t) => t.sessionId === this.activeId);
  }

  public async openNewTab(opts: {
    mode: SourceMode;
    cwd: string;
    remote?: RemoteTarget;
    initialCommand?: string;
    titlePrefix?: string;
  }): Promise<TerminalTab> {
    if (!this.stageEl) throw new Error("Terminal stage not mounted");

    const el = document.createElement("div");
    el.className = "xterm-slot";
    this.stageEl.appendChild(el);

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12,
      lineHeight: 1.3,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
      theme: this.getXtermTheme(),
      scrollback: 3000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    try {
      fit.fit();
    } catch {
      // fallback dimensions
    }

    const cols = Math.max(40, term.cols || 90);
    const rows = Math.max(8, term.rows || 14);

    let created: TerminalCreateResult;
    try {
      created = await this.callTool<TerminalCreateResult>("ft_term_create", {
        mode: opts.mode,
        cwd: opts.cwd,
        ...(opts.mode === "remote" && opts.remote ? { remote: opts.remote } : {}),
        ...(opts.initialCommand ? { initialCommand: opts.initialCommand } : {}),
        ...(opts.titlePrefix ? { titlePrefix: opts.titlePrefix } : {}),
        cols,
        rows,
      });
    } catch (err) {
      term.dispose();
      el.remove();
      throw err;
    }

    const tab: TerminalTab = {
      sessionId: created.sessionId,
      title: created.title,
      cwd: created.cwd,
      mode: created.mode,
      host: created.host,
      term,
      fit,
      el,
      cursor: 0,
      alive: true,
      exitCode: null,
      pendingInput: "",
      flushTimer: null,
    };

    term.onData((data) => {
      if (!tab.alive) return;
      tab.pendingInput += data;
      this.lastOutputAt = Date.now();
      if (tab.flushTimer === null) {
        tab.flushTimer = window.setTimeout(() => {
          tab.flushTimer = null;
          const payload = tab.pendingInput;
          tab.pendingInput = "";
          if (payload) {
            void this.callTool("ft_term_write", {
              sessionId: tab.sessionId,
              data: payload,
            }).catch(() => {});
          }
        }, 20);
      }
    });

    this.tabs.push(tab);
    this.activateTab(tab.sessionId);
    this.startPolling();
    this.onTabsChanged();
    return tab;
  }

  public activateTab(sessionId: string): void {
    this.activeId = sessionId;
    for (const tab of this.tabs) {
      tab.el.style.display = tab.sessionId === sessionId ? "block" : "none";
    }
    this.onTabsChanged();
    requestAnimationFrame(() => {
      this.fitActive();
      this.getActiveTab()?.term.focus();
    });
  }

  public fitActive(): void {
    const active = this.getActiveTab();
    if (!active || active.el.style.display === "none") return;
    if (active.el.clientWidth < 40 || active.el.clientHeight < 30) return;
    try {
      active.fit.fit();
      if (active.alive) {
        void this.callTool("ft_term_resize", {
          sessionId: active.sessionId,
          cols: active.term.cols,
          rows: active.term.rows,
        }).catch(() => {});
      }
    } catch {
      // ignore hidden layout fit error
    }
  }

  public sendToActive(data: string): void {
    const active = this.getActiveTab();
    if (!active || !active.alive) return;
    this.lastOutputAt = Date.now();
    void this.callTool("ft_term_write", {
      sessionId: active.sessionId,
      data,
    }).catch(() => {});
    active.term.focus();
  }

  public async closeTab(sessionId: string): Promise<void> {
    const idx = this.tabs.findIndex((t) => t.sessionId === sessionId);
    if (idx === -1) return;
    const [tab] = this.tabs.splice(idx, 1);
    if (tab.flushTimer !== null) window.clearTimeout(tab.flushTimer);
    tab.term.dispose();
    tab.el.remove();
    void this.callTool("ft_term_close", { sessionId }).catch(() => {});

    if (this.activeId === sessionId) {
      const next = this.tabs[Math.min(idx, this.tabs.length - 1)] || null;
      this.activeId = next ? next.sessionId : null;
      if (next) this.activateTab(next.sessionId);
    }
    if (this.tabs.length === 0) {
      this.stopPolling();
    }
    this.onTabsChanged();
  }

  public async closeAllTabs(): Promise<void> {
    const ids = this.tabs.map((t) => t.sessionId);
    for (const id of ids) {
      await this.closeTab(id);
    }
  }

  public async closeTabsForHost(host: string): Promise<void> {
    const ids = this.tabs
      .filter((t) => t.mode === "remote" && t.host === host)
      .map((t) => t.sessionId);
    for (const id of ids) {
      await this.closeTab(id);
    }
  }

  private startPolling(): void {
    if (this.pollTimer !== null) return;
    this.lastOutputAt = Date.now();
    const tick = async () => {
      this.pollTimer = null;
      if (this.tabs.length === 0) return;

      const active = this.getActiveTab();
      if (active && active.alive && !this.pollingInFlight) {
        this.pollingInFlight = true;
        try {
          const res = await this.callTool<TerminalPollResult>("ft_term_poll", {
            sessionId: active.sessionId,
            cursor: active.cursor,
          });
          if (res.output) {
            active.term.write(res.output);
            active.cursor = res.nextCursor;
            this.lastOutputAt = Date.now();
          }
          if (!res.alive && active.alive) {
            active.alive = false;
            active.exitCode = res.exitCode;
            active.term.writeln(`\r\n\x1b[90m[进程已退出，exit code: ${res.exitCode ?? 0}]\x1b[0m`);
            this.onTabsChanged();
          }
        } catch {
          // ignore transient poll errors
        } finally {
          this.pollingInFlight = false;
        }
      }

      if (this.tabs.length > 0) {
        const idleMs = Date.now() - this.lastOutputAt;
        const nextDelay = idleMs < 2500 ? 110 : idleMs < 10000 ? 280 : 500;
        this.pollTimer = window.setTimeout(tick, nextDelay);
      }
    };
    this.pollTimer = window.setTimeout(tick, 90);
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }
}
