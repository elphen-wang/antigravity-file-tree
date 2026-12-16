<div align="center">

<img src="assets/logo.svg" alt="File Tree Logo" width="64" height="64" />

# File Tree — Antigravity 사이드 패널 워크벤치 플러그인

[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · **한국어**

***Google Antigravity**를 위한 VS Code 스타일 파일 트리, 인터랙티브 Jupyter Notebook 러너, 멀티탭 PTY 터미널 및 네이티브 Claude Code / Codex 채팅 워크벤치입니다. **로컬 폴더**와 **원격 SSH 서버**를 모두 지원합니다.*

</div>

---

## 화면 미리보기

### 1. 로컬 / 원격 SSH 파일 트리 & 인터랙티브 Jupyter Notebook (`.ipynb`)
로컬 및 원격 SSH 디렉터리를 탐색하면서 고정 툴바가 있는 Jupyter Notebook을 실행할 수 있습니다. 각 셀 하단과 출력 사이에 **실행 시각 및 소요 시간 바**가 표시되며, 차트 **원클릭 복사 / 확대**를 지원합니다.

![워크벤치 및 Jupyter Notebook](assets/screenshots/workbench-notebook.png)

### 2. VS Code 스타일 분할 화면, 탭 드래그 앤 드롭 & 1:1 Claude Code UI
좌우 독립 에디터 그룹(`◫`) 분할, 탭 순서 변경·그룹 간 이동·가장자리 드롭 자동 분할을 지원하며, VS Code 확장을 그대로 구현한 **Claude Code** / **Codex** 채팅 UI(`Shift+Tab` 모드 전환, 플로팅 입력 카드, `[/]` 슬래시 명령, `Model · Effort` 선택기)를 제공합니다.

![VS Code 분할 화면 및 Claude Code 시작 화면](assets/screenshots/claude-split.png)

### 3. 다국어 UI 전환 (`中文` / `EN` / `日本語` / `한국어`) & 대화 기록 이어하기
상단 바(`🌐`)에서 언어를 즉시 전환할 수 있으며, Claude Code와 Codex의 이전 대화 기록을 검색해 사고 과정·도구 호출 타임라인과 함께 바로 이어서 대화할 수 있습니다.

![다국어 UI 및 Claude Code 타임라인 대화](assets/screenshots/claude-chat-en.png)

---

## 주요 기능

- **로컬 & 원격 SSH 파일 트리**
  - 명시적인 **연결 / 연결 해제** 수명 주기(백그라운드 자동 연결 없음, 연결 해제 시 OpenSSH `ControlMaster`·터미널·커널·터널 정리).
  - `~/.ssh/config`(`Include` 포함) 호스트 자동 인식, 프로젝트 루트 자동 탐지, **홈 즐겨찾기** 원클릭 접속 및 **이전 작업 상태(펼친 폴더·열린 탭·분할·채팅) 자동 복원**.
  - **파일 트리 및 열린 파일 / PDF 실시간 자동 새로고침**: 루트·펼친 폴더와 열려 있는 모든 파일 탭(PDF·코드·이미지·Markdown·Notebook)의 디스크 변경을 로컬/SSH에서 자동 감지해 폴더 펼침 상태와 스크롤 위치를 유지한 채 즉시 반영(저장되지 않은 `.ipynb` 편집은 보호).
  - **우클릭 메뉴 및 파일 기본 정보 창**: 파일 트리 항목·검색 결과·열린 탭에서 우클릭해 상세 메타데이터(전체 경로·크기·줄/항목 수·권한·소유자·수정/생성/접근 시각·심볼릭 링크 대상) 확인 및 경로 복사·다시 불러오기·터미널 열기 지원.
- **VS Code 스타일 에디터 그룹 & 탭 드래그 앤 드롭**
  - 좌우 독립 탭 바, 그룹 내 순서 변경, 그룹 간 이동, 좌우 가장자리 드롭 자동 분할, 빈 그룹 자동 닫힘.
  - 파일 트리 접기(`◧`) 및 상/하/좌/우 4방향 도킹 지원.
- **1:1 VS Code 스타일 Claude Code / Codex 채팅 GUI**
  - 로컬 및 원격 SSH의 `claude` / `codex` CLI와 IDE 확장 자동 감지.
  - 모델·추론 강도·권한 모드 자동 기억, 모든 파일 업로드(드래그 앤 드롭 / `⌘V` 스크린샷 붙여넣기, SSH 자동 동기화), 코드 줄 범위 인용(`train.py:L19-L24`), 대화 기록 조회 및 재개 지원.
- **다국어 인터페이스**
  - **简体中文**(기본값), **English**, **日本語**, **한국어** 즉시 전환 및 영구 저장.
- **인터랙티브 Jupyter Notebook (`.ipynb`) & 멀티탭 PTY 터미널**
  - 긴 셀 스크롤 시 셀 헤더 상단 고정(스티키 헤더), 셀별 실행 시각·소요 시간 바, 내장 상주 Python 커널(`.venv` / Conda / kernelspec)과 원격 Jupyter 서버(SSH `-L` 터널 자동 연결) 이중 엔진 지원.
  - `@xterm/xterm` 기반 멀티탭 PTY 터미널(현재 로컬/SSH 경로에서 바로 실행).
- **독립 데스크톱 창 팝아웃 & 복귀**
  - 작업 영역 탭을 독립 창으로 분리하고 원클릭으로 Antigravity 원래 위치로 복귀(`127.0.0.1` + 256-bit 랜덤 토큰 인증).
- **GitHub 업데이트 자동 확인 & 원클릭 업데이트**
  - 시작 시(4시간 주기) 또는 상단 `⬆` 버튼으로 GitHub 새 릴리스 및 최신 커밋을 확인해 **새 버전 주요 변경 사항**을 표시하며, **원클릭 다운로드 및 업데이트**(`git clone`/압축 파일 설치 모두 지원)와 **이번 업데이트 무시** 기능을 제공합니다.

---

## 간편 설치 (빌드 불필요)

`dist/server.mjs`와 `dist/app.html`이 미리 번들되어 있어 `npm install` 없이 바로 사용할 수 있습니다:

```bash
git clone https://github.com/<owner>/antigravity-file-tree.git ~/.gemini/config/plugins/file-tree
```

**Antigravity**의 **Customizations → Plugins**에서 **File Tree** 활성화 여부를 확인한 뒤, 사이드 패널의 **`+`** 버튼에서 실행하세요.

### 요구 사항
- **Node.js** `>= 20` / **Python 3** / **OpenSSH** (원격 SSH 서버 접속 시)

## 소스에서 빌드하기

```bash
npm install
npx tsc -p tsconfig.json && npm run build
```

## 개인정보 및 보안

- 모든 사용자 상태(즐겨찾기, SSH 프로필, 작업 영역 스냅샷, 환경설정, 업로드 파일)는 Antigravity 플러그인 전용 데이터 디렉터리(`${PLUGIN_DATA}`)에만 저장됩니다.
- `~/.claude/` 또는 `~/.codex/`의 API 키나 인증 토큰은 절대 읽거나 전송하지 않습니다.

## 라이선스

MIT
