<div align="center">

<img src="assets/logo.svg" alt="File Tree Logo" width="64" height="64" />

# File Tree — Antigravity 侧边栏一体化工作台插件

[English](README.md) · **简体中文** · [日本語](README.ja.md) · [한국어](README.ko.md)

*专为 **Google Antigravity** 打造的 VS Code 风格可视化文件树、交互式 Jupyter Notebook 运行器、多标签 PTY 终端与原生 Claude Code / Codex 对话工作台 —— 同时支持 **本地目录** 与 **远程 SSH 服务器**。*

</div>

---

## 界面一览

### 1. 本地 / 远程 SSH 文件树与交互式 Jupyter Notebook（`.ipynb`）
在侧边栏浏览本地或远程 SSH 目录，内置顶部吸顶运行栏的 Jupyter Notebook：每个代码单元底部与输出之间实时显示 **运行时间与耗时**，支持代码语法高亮以及图表悬停 **一键复制 / 放大预览**。

![工作台与交互式 Jupyter Notebook](assets/screenshots/workbench-notebook.png)

### 2. VS Code 风格分屏、标签拖拽排序与 1:1 Claude Code 界面
支持左右独立编辑组（`◫`）、标签页拖拽排序 / 跨组移动 / 拖至边缘自动分屏；内置 1:1 复刻 VS Code 插件视觉风格的 **Claude Code** 与 **Codex** 非终端对话界面（支持 `Shift+Tab` 切换模式、悬浮输入卡、`[/]` 斜杠命令、底部 `模型 · 推理强度` 选择器）。

![VS Code 分屏与 Claude Code 欢迎界面](assets/screenshots/claude-split.png)

### 3. 多语言国际切换（中文 / EN / 日本語 / 한국어）与历史对话恢复
顶部栏一键切换界面语言（默认简体中文），内置 Claude Code 与 Codex 历史对话检索与一键续聊，完整还原思考过程、工具调用时间线与高亮回复。

![英文界面与 Claude Code 历史对话时间线](assets/screenshots/claude-chat-en.png)

---

## 核心特性

- **本地与远程 SSH 文件树**
  - 明确的 **主动连接 / 断开** 生命周期（绝不后台静默常连；断开时自动清理 OpenSSH `ControlMaster` 套接字、远程终端、内核与 SSH 隧道）。
  - 自动读取 `~/.ssh/config`（含 `Include`）并支持自定义 SSH 主机配置。
  - 自动识别远程项目目录、按主机记忆默认根目录，并支持 **首页收藏一键直达**。
  - **工作区状态自动快照与恢复**：点击收藏或切换目录时，自动还原上次展开的文件夹、打开的文件标签、分屏布局及 Claude Code / Codex 会话。
  - **文件树与已打开文件 / PDF 实时自动刷新**：后台轻量监测根目录、所有已展开文件夹及已打开标签页（本地每 2 秒、远程 SSH 每 3.5 秒，窗口重新聚焦及 Claude Code / Codex 每轮回复后也会立即检测）—— AI 新增/删除/重命名文件时文件树无感刷新且不折叠目录，更新后的 PDF、代码、Markdown、图片与 Notebook 自动重载并保持原有阅读滚动位置（`.ipynb` 有未保存修改时安全保留不覆盖）。
  - **右键菜单与「查看基本信息」弹窗**：在文件树条目、搜索结果或已打开文件标签上点击右键，即可查看完整元数据（完整路径、可读大小与精确字节数、文本行数/目录项数、Unix 权限、所有者、修改/创建/访问时间、符号链接目标），并支持一键复制路径、重新加载、打开终端或附加到对话。
  - 支持目录实时筛选与 `Enter` 递归深搜。
- **VS Code 风格多编辑组与完整标签拖拽**
  - 独立的左侧 / 右侧编辑组（`◫`），拆分按钮仅拆分当前编辑器，绝不强行打开其他面板；空编辑组自动收起。
  - 支持组内拖拽切换标签顺序、跨组拖拽以及拖到编辑器左右边缘自动分屏。
  - 支持一键折叠文件树全宽阅读（`◧`）以及四向拖动停靠（上 / 下 / 左 / 右）。
- **1:1 复刻 VS Code 的 Claude Code & Codex 对话界面**
  - 自动检测本地及远程 SSH 环境中的 `claude` / `codex` CLI 与 IDE 扩展。
  - 还原星芒图标、像素 Clawd 吉祥物、`Shift+Tab` 快捷键切模式、无边框时间线消息流（思考块 / 工具调用 / Markdown 回复）、悬浮输入卡与 `模型 · 推理强度` 弹出面板。
  - 自动记忆上次选择的 **模型**、**推理思考强度** 与 **权限/自动编辑模式**。
  - **任意文件上传与行号精准引用**：支持通过 `+` 菜单、拖拽或 `⌘V` 粘贴截图上传图片/PDF/表格/代码（远程 SSH 自动同步），支持点击 / `Shift+点击` 代码或 Notebook 行号精准附加（如 `train.py:L19-L24`）。
  - **历史对话（`🕒`）与一键续聊**：读取 Claude Code（`~/.claude/projects/*/*.jsonl`）与 Codex（`~/.codex/state_*.sqlite`、`thread_history_*.sqlite`、`sessions/**/*.jsonl`）历史记录。
- **主流国际语言切换**
  - 内置 **简体中文（默认）**、**English**、**日本語**、**한국어**，切换即刻生效并持久化保存。
- **交互式 Jupyter Notebook（`.ipynb`）运行器**
  - 顶部固定工具栏（`▶ 当前`、`▶↓ 自此`、`▶▶ 全部`、`↑▶ 以上`、`+ 代码`、`+ MD`、`↻ 重启`、`💾 保存`），**长单元格滚动时 Cell 操作栏自动吸顶**，单元间悬停插入按钮，图表悬停一键复制/放大。
  - 代码框底部与输出区之间展示 **运行时间与耗时条**（运行中实时计时，完成后写入标准 `cell.metadata.execution`）。
  - 双引擎运行：**内置常驻 Python 内核**（自动发现 `.venv`、Conda、Jupyter kernelspec）与 **服务器在线 Jupyter**（REST + WebSocket + 一键 SSH `-L` 端口转发）。
- **丰富文件预览与多标签交互终端**
  - 语法高亮代码预览、Markdown + CSP 安全 LaTeX 数学公式渲染、纯 Canvas 多页 **PDF 阅读器**（`pdfjs-dist`）与图片预览。
  - 底部多 Tab 交互式 PTY 终端（`@xterm/xterm`），点击即直达当前本地或远程 SSH 目录。
- **多实例工作区与独立桌面窗口弹出 / 放回**
  - 顶部栏可 `+` 同时打开多个相互独立的 File Tree 工作区标签。
  - **独立窗口弹出与放回（`↗ 独立窗口` / `↙ 放回 Antigravity`）**：基于本地 `127.0.0.1` Token 鉴权桥接，弹出后原地不留重复副本，一键即可双向收回放回原位。
- **GitHub 新版本自动提醒与一键更新**
  - 启动时自动后台检测 GitHub Release 与 `main` 分支新版本（每 4 小时节流一次，也可随时点击顶部 `⬆` 手动检查）。
  - 弹窗直观展示 **新版本特征 / 更新日志**，提供 **⬇ 一键下载更新**（同时兼容 `git clone` 与压缩包安装方式）与 **忽略这次更新**（忽略当前版本后，下次推送更新版本时仍会自动提醒）。

---

## 开箱即用安装（免构建）

仓库已预构建单文件产物 `dist/server.mjs` 与 `dist/app.html`，无需执行 `npm install` 即可直接使用：

```bash
git clone https://github.com/<owner>/antigravity-file-tree.git ~/.gemini/config/plugins/file-tree
```

随后在 **Antigravity** 中：
1. 打开 **Customizations → Plugins**（或重载插件）确认 **File Tree** 已启用。
2. 点击对话侧边栏的 **`+`** 选择 **File Tree**（或直接让 Antigravity 打开 File Tree）。

### 运行依赖
- **Node.js** `>= 20`（用于运行 `dist/server.mjs`）
- **Python 3**（用于目录浏览、PTY 终端桥接、Notebook 运行器与历史对话读取）
- **OpenSSH (`ssh`)**（仅连接远程 SSH 服务器时需要）

---

## 本地开发与源码构建

```bash
npm install
npx tsc -p tsconfig.json && npm run build
```

- `npm run build:server` — 打包 `src/server.ts` → `dist/server.mjs`
- `npm run build:app` — 打包 `src/app.ts` + `src/app.css` + `@xterm/xterm` → 单文件 `dist/app.html`

---

## 隐私与安全说明

- 所有运行期用户数据（收藏夹、SSH 配置、工作区快照、语言/模型偏好、上传文件）均仅保存在 Antigravity 分配的插件私有数据目录（`${PLUGIN_DATA}`），绝不写入插件代码仓库。
- 插件绝不读取或上传 `~/.claude/` 或 `~/.codex/` 中的 API 密钥与登录凭据。
- 独立窗口本地桥接仅监听 `127.0.0.1` 随机端口，采用每进程 256-bit 随机 Token 与严格同源校验。
- 本文档中的所有截图均在完全隔离的合成示例项目（`vision-lab`）中采集，不含任何真实环境信息。

## 开源协议

MIT
