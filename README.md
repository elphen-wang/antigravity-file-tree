<div align="center">

<img src="assets/logo.svg" alt="File Tree Logo" width="64" height="64" />

# File Tree — Antigravity Side-Pane Workbench Plugin

**English** · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

*A VS Code-style visual file tree, interactive Jupyter Notebook runner, multi-tab PTY terminal, and native Claude Code / Codex chat workbench for **Google Antigravity** — supporting both **local folders** and **remote SSH servers**.*

</div>

---

## Visual Showcase

### 1. Local / SSH File Tree & Interactive Jupyter Notebook (`.ipynb`)
Browse local or remote SSH folders alongside a sticky-toolbar Jupyter Notebook runner with per-cell **run timestamp & duration bar**, syntax highlighting, and hover-floating plot **Copy / Zoom** buttons.

![Workbench & Interactive Jupyter Notebook](assets/screenshots/workbench-notebook.png)

### 2. VS Code-Style Editor Groups, Tab Drag-and-Drop & 1:1 Claude Code UI
Split editors left/right (`◫`), drag tabs to reorder within a group or drop across groups/edges to split, and work side by side with a 1:1 VS Code-style **Claude Code** & **Codex** interface (with `Shift+Tab` mode cycling, floating composer, slash commands, and `Model · Effort` picker).

![VS Code Split-Screen & Claude Code Welcome UI](assets/screenshots/claude-split.png)

### 3. Multi-Language UI (`中文` / `EN` / `日本語` / `한국어`) & Conversation History Resume
Switch interface languages instantly from the top bar (`🌐`), browse past Claude Code & Codex conversations, and resume sessions with full timeline tool calls, thinking blocks, and syntax-highlighted replies.

![English UI & Active Claude Code Timeline Conversation](assets/screenshots/claude-chat-en.png)

---

## Key Features

- **Local & Remote SSH File Tree**
  - Explicit **Connect / Disconnect** lifecycle (never auto-connects silently; cleanly tears down OpenSSH `ControlMaster` sockets, remote terminals, kernels, and SSH tunnels on disconnect).
  - Auto-discovers hosts from `~/.ssh/config` (including `Include` directives) plus custom SSH profiles.
  - Project root auto-discovery, per-host default root, and **Home Favorites** for 1-click connect & jump.
  - **Workspace Snapshot Auto-Restore**: automatically saves and restores expanded folders, open editor groups/tabs, and active Claude Code / Codex sessions when revisiting a favorite.
  - **Live Auto-Refresh (File Tree & Open Files/PDFs)**: automatically watches the root & expanded folders plus all open file tabs (local every 2s, remote SSH every 3.5s, plus on focus and after AI turns) — newly created/deleted/renamed files appear in the tree without collapsing folders, and updated PDFs, code, images, Markdown, and Notebooks reload automatically while preserving scroll position and protecting unsaved `.ipynb` edits.
  - **Right-Click Context Menu & File Info Modal**: right-click any tree item, search result, or open file tab to inspect full metadata (`ℹ File Info`: path, exact bytes, line/item count, Unix permissions, owner/group, timestamps, symlink target), copy path, reload, open terminal, or attach to chat.
  - Real-time tree filtering and recursive deep filename search (`Enter`).
- **VS Code-Style Editor Groups & Full Tab Drag-and-Drop**
  - Independent Left / Right Editor Groups (`◫`) with dedicated tab bars — splitting splits your active editor cleanly without hijacking your workflow.
  - Drag tabs to reorder inside a group, drag across groups, or drop onto left/right editor edges to auto-split; empty groups auto-collapse cleanly.
  - Collapsible file tree (`◧`) and 4-way drag-to-dock layout (`top` / `bottom` / `left` / `right`).
- **1:1 VS Code Claude Code & Codex Chat GUI**
  - Auto-detects local and remote SSH `claude` / `codex` CLIs and IDE extension binaries.
  - Authentic VS Code Claude Code layout: 12-ray starburst branding, pixel Clawd mascot, `Shift+Tab` mode switching, borderless timeline rail (thinking blocks, tool steps, prose), floating composer card, `[/]` slash commands, and clickable `Model · Effort` popover.
  - Remembers your last **Model**, **Reasoning Effort**, and **Permission Mode**.
  - **Arbitrary File Uploads & Line Quoting**: attach images, PDFs, CSVs, or code via `+`, drag-and-drop, or `⌘V` screenshot paste (auto-synced over SSH in remote mode), and click/Shift-click line numbers to quote exact ranges (`train.py:L19-L24`).
  - **Conversation History (`🕒`) & Resume**: browse and resume Claude Code (`~/.claude/projects/*/*.jsonl`) and Codex (`~/.codex/state_*.sqlite`, `thread_history_*.sqlite`, `sessions/**/*.jsonl`) sessions.
- **Multi-Language Internationalization**
  - Instant switching between **简体中文** (default), **English**, **日本語**, and **한국어**, persisted across sessions.
- **Interactive Jupyter Notebook (`.ipynb`) Runner**
  - Sticky toolbar (`Run Cell`, `Run Below`, `Run All`, `Run Above`, `+ Code`, `+ MD`, `Restart`, `Save`), **sticky cell headers** while scrolling long cells, hover-to-insert cell dividers, and hover-floating plot **Copy / Zoom**.
  - Per-cell **Run Time & Duration bar** directly between code and output (live ticking timer while running, persisted to `cell.metadata.execution`).
  - Dual execution engines: **Built-in persistent Python kernel** (`.venv`, Conda, Jupyter kernelspecs) and **Live Server Jupyter** (REST + WebSocket + 1-click SSH `-L` tunnel).
- **Rich File Preview & Multi-Tab PTY Terminal**
  - Syntax-highlighted code viewer, Markdown + CSP-safe LaTeX preview, pure-Canvas multi-page **PDF viewer** (`pdfjs-dist`), and image viewer.
  - Multi-tab interactive PTY terminal (`@xterm/xterm`) landing directly in the active local or SSH folder.
- **Multi-Workspace Bar & Standalone Desktop Window**
  - Open multiple independent File Tree workspaces (`+`) in the top bar.
  - **Pop Out & Dock Back**: detach any workspace tab into a dedicated frameless desktop window (backed by a token-authenticated `127.0.0.1` bridge) with no duplicate left behind, and seamlessly dock it back into Antigravity.
- **Built-in GitHub Update Checker & 1-Click Updater**
  - Automatically checks GitHub Releases and `main` branch updates on startup (throttled every 4 hours, or manually via the top-bar `⬆` button).
  - Displays **What's New** feature highlights / release notes, supports **One-Click Download & Update** (both `git clone` fast-forward pull and ZIP/tarball installs), and lets users **Ignore This Update** (automatically notifying again on the next newer release).

---

## Seamless Installation (Zero-Build)

`dist/server.mjs` and `dist/app.html` are pre-bundled self-contained artifacts — install and run immediately without `npm install`:

```bash
git clone https://github.com/<owner>/antigravity-file-tree.git ~/.gemini/config/plugins/file-tree
```

Then in **Antigravity**:
1. Open **Customizations → Plugins** (or reload plugins) and verify **File Tree** is enabled.
2. Click **`+`** in the conversation side pane and choose **File Tree** (or ask Antigravity to open File Tree).

### Prerequisites
- **Node.js** `>= 20` (launches `dist/server.mjs`)
- **Python 3** (directory/project discovery, PTY terminal bridge, Notebook runner, and Agent history reader)
- **OpenSSH (`ssh`)** (only required for remote SSH servers)

---

## Development & Building from Source

```bash
npm install
npx tsc -p tsconfig.json && npm run build
```

- `npm run build:server` — bundles `src/server.ts` → `dist/server.mjs`
- `npm run build:app` — bundles `src/app.ts` + `src/app.css` + `@xterm/xterm` → single-file `dist/app.html`

---

## Privacy & Security

- All runtime user state (bookmarks, SSH profiles, workspace snapshots, preferences, language, uploaded files) is stored strictly inside Antigravity's per-plugin data directory (`${PLUGIN_DATA}`), never inside this repository.
- API keys and auth tokens in `~/.claude/` or `~/.codex/` are never read or transmitted by the plugin.
- The standalone window bridge binds exclusively to `127.0.0.1` on an ephemeral port with a per-process 256-bit random token and strict same-origin validation.
- All documentation screenshots are captured from an isolated synthetic demo project (`vision-lab`).

## License

MIT
