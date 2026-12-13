# File Tree — Antigravity Side-Pane Workbench Plugin

An all-in-one visual workbench plugin for **Google Antigravity** that lives in the **side pane (`aux_pane`)** alongside your conversation—and can also **pop out into a standalone desktop window** and dock seamlessly back into Antigravity. Supports both **local workspaces** and **remote SSH servers**.

## Features

- **Local & Remote SSH File Tree**
  - Explicit **Connect / Disconnect** lifecycle (never auto-connects in the background; cleanly closes OpenSSH `ControlMaster` sockets, remote terminals, kernels, and SSH tunnels on disconnect).
  - Auto-discovers hosts from `~/.ssh/config` (including `Include` directives) and supports custom SSH profiles.
  - Project root auto-discovery, per-host default root, and **Home Page Favorites** for one-click connect + jump.
  - **Workspace Snapshot Auto-Restore**: automatically saves and restores expanded folders, open file tabs, split-screen layout, and active Claude Code / Codex sessions whenever you revisit a favorite or workspace.
  - Real-time tree filtering and recursive deep filename search.
- **Multi-Workspace Tabs & Standalone Desktop Window**
  - Open multiple independent File Tree workspace tabs side by side in the top instance bar (`+`), each with its own local/SSH target, expanded tree, open files, and chat state.
  - **Pop Out & Dock Back (`↗ 独立窗口` / `↙ 放回 Antigravity`)**: detach any workspace tab into a dedicated frameless desktop window (backed by an authenticated `127.0.0.1` loopback bridge) with no duplicate left behind, and seamlessly recall/dock it back into Antigravity with live bidirectional sync.
- **Multi-Tab & Split-Screen Workbench**
  - Side-by-side tabs and resizable **left/right split-screen** (`◫`) for inspecting files/notebooks alongside Claude Code or Codex.
  - Collapsible file tree (`◧`) and 4-way drag-to-dock layout (`top` / `bottom` / `left` / `right`).
- **Rich File Viewer & Line Selection**
  - Syntax-highlighted code viewer with clickable / Shift+click / drag line numbers and mouse text selection — attach exact line ranges (`file.py:L12-28`) straight to chat.
  - Markdown preview with tables, task lists, code highlighting, and CSP-safe LaTeX math.
  - Pure-Canvas multi-page **PDF viewer** (`pdfjs-dist`, zoom toolbar, up to 10 MiB).
  - Image preview with one-click copy to clipboard.
- **Interactive Jupyter Notebook (`.ipynb`) Runner**
  - Sticky run toolbar (`Run Current`, `Run From Here`, `Run All`, `Run Above`, `+ Code`, `+ MD`, `Restart`, `Save`), hover-to-insert cell dividers, live syntax-highlighted code cells, and hover-floating plot copy/zoom buttons.
  - Per-cell **Run Time & Duration bar** directly between code and output (live ticking timer while running, persisted to standard `cell.metadata.execution`).
  - Dual execution engines: **Built-in persistent Python kernel** (auto-discovers `.venv`, Conda, and Jupyter kernelspecs) and **Live Server Jupyter** (REST + WebSocket + 1-click SSH `-L` tunnel).
- **Multi-Tab Interactive PTY Terminal**
  - Real local login shells and remote `ssh -tt` sessions rendered with `@xterm/xterm`, landing directly in the active folder.
- **Claude Code & Codex Non-Terminal Chat GUI**
  - Auto-detects installed `claude` / `codex` CLIs and IDE extension binaries locally and over SSH.
  - Remembers your last chosen **Model**, **Reasoning Effort**, and **Permission Mode**.
  - Supports **arbitrary file uploads** (images, PDFs, CSV, docs, code — via `+` menu, drag-and-drop, or `⌘V` screenshot paste, automatically synced over SSH in remote mode) and **line-range quoting**.
  - Built-in **Conversation History (`🕒 历史`)** reader & session resume for both Claude Code (`~/.claude/projects/*/*.jsonl`) and Codex (`~/.codex/state_*.sqlite` / `thread_history_*.sqlite` / `sessions/**/*.jsonl`).

## Seamless Installation (Zero-Build)

Because `dist/server.mjs` and `dist/app.html` are pre-bundled self-contained artifacts, other Antigravity users can install and run this plugin immediately without running `npm install`:

```bash
git clone https://github.com/<your-username>/antigravity-file-tree.git ~/.gemini/config/plugins/file-tree
```

Then in **Antigravity**:
1. Open **Customizations → Plugins** (or reload plugins) and verify **File Tree** is enabled.
2. Click the **`+`** button in the conversation side pane and select **File Tree** (or ask Antigravity to open File Tree).

### Prerequisites
- **Node.js** `>= 20` (used by Antigravity to launch `dist/server.mjs`)
- **Python 3** (used for local/remote directory & project discovery, PTY terminal bridge, Notebook runner, and Agent history reader)
- **OpenSSH (`ssh`)** (only needed for remote SSH servers)

## Development & Building from Source

```bash
npm install
npm run build
```

- `npm run build:server` — bundles `src/server.ts` → `dist/server.mjs`
- `npm run build:app` — bundles `src/app.ts` + `src/app.css` + `@xterm/xterm` → single-file `dist/app.html`

## Privacy & Security

- All runtime user state (bookmarks, SSH profiles, workspace snapshots, preferences, uploaded files) is stored strictly inside Antigravity's per-plugin data directory (`${PLUGIN_DATA}`), never inside the plugin repository.
- API keys and auth tokens in `~/.claude/` or `~/.codex/` are never read or transmitted by the plugin.
- The standalone window bridge binds exclusively to `127.0.0.1` on an ephemeral port with a per-process 256-bit random session token and strict same-origin validation.

## License

MIT
