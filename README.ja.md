<div align="center">

<img src="assets/logo.svg" alt="File Tree Logo" width="64" height="64" />

# File Tree — Antigravity サイドペイン・ワークベンチプラグイン

[English](README.md) · [简体中文](README.zh-CN.md) · **日本語** · [한국어](README.ko.md)

***Google Antigravity** 向けの VS Code 風ファイルツリー、インタラクティブ Jupyter Notebook ランナー、マルチタブ PTY ターミナル、およびネイティブ Claude Code / Codex チャットワークベンチ。**ローカルフォルダ** と **リモート SSH サーバー** の両方に対応しています。*

</div>

---

## スクリーンショット

### 1. ローカル / SSH ファイルツリー & インタラクティブ Jupyter Notebook（`.ipynb`）
ローカルまたはリモート SSH ディレクトリを閲覧しながら、固定ツールバー付き Notebook でコードを実行できます。セルと出力の間に **実行時刻・所要時間バー** を表示し、プロット画像の **ワンクリックコピー / 拡大表示** にも対応します。

![ワークベンチと Jupyter Notebook](assets/screenshots/workbench-notebook.png)

### 2. VS Code 風エディタ分割・タブドラッグ＆ドロップ & 1:1 Claude Code UI
左右の独立エディタグループ（`◫`）分割、タブのドラッグ並び替え・グループ間移動・エッジドロップ自動分割に対応。VS Code 拡張を忠実に再現した **Claude Code** / **Codex** チャット画面（`Shift+Tab` モード切替、フローティング入力カード、`[/]` スラッシュコマンド、`Model · Effort` ピッカー）を備えています。

![VS Code 分割画面と Claude Code ウェルカム画面](assets/screenshots/claude-split.png)

### 3. 多言語UI切替（中文 / EN / 日本語 / 한국어）& 会話履歴レジューム
上部バー（`🌐`）から表示言語を即座に切り替え可能。Claude Code / Codex の過去の会話を検索し、思考プロセスやツール実行タイムライン付きでそのまま再開できます。

![多言語UIと Claude Code 会話タイムライン](assets/screenshots/claude-chat-en.png)

---

## 主な機能

- **ローカル & リモート SSH ファイルツリー**
  - 明示的な **接続 / 切断** ライフサイクル（バックグラウンド常時接続なし。切断時に OpenSSH `ControlMaster`・リモート端末・カーネル・トンネルを安全に解放）。
  - `~/.ssh/config`（`Include` 含む）からのホスト自動検出、プロジェクトルート自動認識、**ホームお気に入り** からのワンクリック接続＆前回状態（展開フォルダ・タブ・分割・チャット）の自動復元。
  - **ファイルツリー＆開いているファイル / PDF の自動リフレッシュ**：ルート・展開フォルダおよび開いているタブ（PDF・コード・画像・Markdown・Notebook）の変更をローカル/SSH ともに自動検出し、展開状態やスクロール位置を保ったまま即時更新（未保存の `.ipynb` 編集は保護）。
  - **右クリックメニュー＆ファイル基本情報モーダル**：ツリー項目・検索結果・タブの右クリックから詳細メタデータ（パス・サイズ・行数/項目数・権限・所有者・各種タイムスタンプ・リンク先）を表示し、パスコピーや再読み込み、ターミナル起動を即実行。
- **VS Code 風エディタグループ & タブドラッグ＆ドロップ**
  - 左右独立タブバー、タブの並び替え・クロスグループ移動・画面端ドロップによる自動分割、空グループの自動クローズ。
  - ファイルツリー折りたたみ（`◧`）と上下左右 4 方向ドッキングに対応。
- **1:1 VS Code スタイル Claude Code / Codex チャット GUI**
  - ローカル・SSH 先の `claude` / `codex` CLI および IDE 拡張を自動検出。
  - モデル・推論強度・権限モードの記憶、任意ファイルアップロード（D&D / `⌘V` スクショ貼付、SSH 自動同期）、行範囲引用（`train.py:L19-L24`）、および会話履歴の読み込み・再開に対応。
- **多言語インターフェース**
  - **简体中文**（デフォルト）・**English**・**日本語**・**한국어** をワンクリックで切替・永続化。
- **インタラクティブ Jupyter Notebook（`.ipynb`）& マルチタブ PTY ターミナル**
  - スクロール中にセルヘッダーを固定表示（スティッキーヘッダー）、セルごとの実行時刻・所要時間バー、内蔵常駐 Python カーネル（`.venv` / Conda / kernelspec）とリモート Jupyter サーバー（SSH `-L` トンネル自動接続）の 2 エンジンに対応。
  - `@xterm/xterm` による本格マルチタブ PTY ターミナル（現在のローカル/SSH フォルダで直接起動）。
- **独立デスクトップウィンドウへのポップアウト & ドックバック**
  - ワークスペースタブを独立ウィンドウとして分離し、ワンクリックで Antigravity 内の元の位置へ戻せます（`127.0.0.1` + 256-bit トークン認証）。
- **GitHub 更新チェック & ワンクリック自動アップデート**
  - 起動時（4 時間間隔）または上部 `⬆` ボタンで GitHub の新リリース・最新コミットを確認し、**新バージョンの特徴**を表示。**ワンクリック更新**（`git clone` / アーカイブ両対応）および **この更新を無視** をサポートします。

---

## インストール（ビルド不要）

`dist/server.mjs` と `dist/app.html` が同梱されているため、`npm install` なしですぐに利用できます：

```bash
git clone https://github.com/<owner>/antigravity-file-tree.git ~/.gemini/config/plugins/file-tree
```

**Antigravity** で **Customizations → Plugins** から **File Tree** が有効になっていることを確認し、サイドペインの **`+`** から起動してください。

### 動作要件
- **Node.js** `>= 20` / **Python 3** / **OpenSSH**（リモート SSH 利用時）

## ソースからのビルド

```bash
npm install
npx tsc -p tsconfig.json && npm run build
```

## プライバシーとセキュリティ

- ユーザー設定・お気に入り・SSH プロファイル・アップロードファイルはすべて Antigravity のプラグイン専用データ領域（`${PLUGIN_DATA}`）にのみ保存されます。
- `~/.claude/` や `~/.codex/` の API キーや認証トークンは一切読み取り・送信しません。

## ライセンス

MIT
