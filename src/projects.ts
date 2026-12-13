import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { runSshScript } from "./ssh.js";
import type {
  CodingAgentInfo,
  ProjectCandidate,
  PythonEnvInfo,
  RemoteTarget,
  SourceMode,
} from "./types.js";

const PROJECT_MARKERS = [
  ".git",
  "pyproject.toml",
  "package.json",
  "Cargo.toml",
  "go.mod",
  "Makefile",
  "CMakeLists.txt",
  "pom.xml",
  "setup.py",
  "requirements.txt",
  "environment.yml",
];

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".cache",
  ".npm",
  ".conda",
  ".local",
  ".Trash",
  "Library",
  "Applications",
  "Movies",
  "Music",
  "Pictures",
  "Public",
  "miniconda3",
  "anaconda3",
  "mambaforge",
  "miniforge3",
  ".venv",
  "venv",
  "__pycache__",
  "dist",
  "build",
  "target",
]);

async function detectMarkersInDir(dir: string): Promise<string[]> {
  try {
    const names = await fs.readdir(dir);
    const nameSet = new Set(names);
    const found: string[] = [];
    for (const m of PROJECT_MARKERS) {
      if (nameSet.has(m)) found.push(m);
    }
    if (names.some((n) => n.endsWith(".ipynb"))) {
      found.push("*.ipynb");
    }
    return found.slice(0, 4);
  } catch {
    return [];
  }
}

export async function discoverLocalProjects(): Promise<{
  home: string;
  projects: ProjectCandidate[];
}> {
  const home = os.homedir();
  const scanRoots = [
    home,
    path.join(home, "Projects"),
    path.join(home, "projects"),
    path.join(home, "Workspace"),
    path.join(home, "workspace"),
    path.join(home, "code"),
    path.join(home, "Code"),
    path.join(home, "repos"),
    path.join(home, "work"),
    path.join(home, "Documents"),
    path.join(home, "Desktop"),
    path.join(home, ".gemini", "antigravity", "scratch"),
  ];

  const seen = new Set<string>();
  const projects: ProjectCandidate[] = [];

  for (const root of scanRoots) {
    let entries;
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }

    // Check root itself if not $HOME
    if (root !== home && !seen.has(root)) {
      const m = await detectMarkersInDir(root);
      if (m.length > 0) {
        seen.add(root);
        projects.push({ name: path.basename(root), path: root, markers: m });
      }
    }

    for (const d of entries) {
      if (!d.isDirectory()) continue;
      if (d.name.startsWith(".") || SKIP_DIRS.has(d.name)) continue;
      const full = path.join(root, d.name);
      if (seen.has(full)) continue;
      const markers = await detectMarkersInDir(full);
      if (markers.length > 0) {
        seen.add(full);
        projects.push({ name: d.name, path: full, markers });
        if (projects.length >= 40) break;
      }
    }
    if (projects.length >= 40) break;
  }

  projects.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  return { home, projects };
}

const REMOTE_DISCOVER_PROJECTS_SCRIPT = [
  'if command -v python3 >/dev/null 2>&1; then',
  '  python3 - <<\'PYEOF\'',
  'import json, os',
  '',
  'home = os.path.expanduser("~")',
  'markers_list = [',
  '    ".git", "pyproject.toml", "package.json", "Cargo.toml", "go.mod",',
  '    "Makefile", "CMakeLists.txt", "pom.xml", "setup.py", "requirements.txt", "environment.yml"',
  ']',
  'skip = {',
  '    ".git", "node_modules", ".cache", ".npm", ".conda", ".local",',
  '    "miniconda3", "anaconda3", "mambaforge", "miniforge3", ".venv", "venv",',
  '    "__pycache__", "dist", "build", "target", "snap", "lost+found"',
  '}',
  'bases = [',
  '    home,',
  '    os.path.join(home, "projects"),',
  '    os.path.join(home, "Projects"),',
  '    os.path.join(home, "workspace"),',
  '    os.path.join(home, "Workspace"),',
  '    os.path.join(home, "code"),',
  '    os.path.join(home, "repos"),',
  '    os.path.join(home, "src"),',
  '    os.path.join(home, "work"),',
  '    "/workspace",',
  '    "/srv",',
  '    "/var/www",',
  ']',
  '',
  'def check_markers(d):',
  '    try:',
  '        names = os.listdir(d)',
  '    except OSError:',
  '        return []',
  '    s = set(names)',
  '    found = [m for m in markers_list if m in s]',
  '    if any(n.endswith(".ipynb") for n in names):',
  '        found.append("*.ipynb")',
  '    return found[:4]',
  '',
  'seen = set()',
  'projects = []',
  '',
  'for base in bases:',
  '    if not os.path.isdir(base):',
  '        continue',
  '    if base != home and base not in seen:',
  '        m = check_markers(base)',
  '        if m:',
  '            seen.add(base)',
  '            projects.append({"name": os.path.basename(base) or base, "path": base, "markers": m})',
  '    try:',
  '        items = sorted(os.listdir(base))',
  '    except OSError:',
  '        continue',
  '    for name in items:',
  '        if name.startswith(".") or name in skip:',
  '            continue',
  '        full = os.path.join(base, name)',
  '        if full in seen or not os.path.isdir(full):',
  '            continue',
  '        m = check_markers(full)',
  '        if m:',
  '            seen.add(full)',
  '            projects.append({"name": name, "path": full, "markers": m})',
  '            if len(projects) >= 40:',
  '                break',
  '    if len(projects) >= 40:',
  '        break',
  '',
  'projects.sort(key=lambda x: x["name"].lower())',
  'print(json.dumps({"home": home, "projects": projects}))',
  'PYEOF',
  '  exit $?',
  'fi',
  'printf \'{"home":"%s","projects":[]}\\n\' "$HOME"',
].join("\n");

export async function discoverRemoteProjects(
  target: RemoteTarget
): Promise<{ home: string; projects: ProjectCandidate[] }> {
  const { stdout } = await runSshScript(target, REMOTE_DISCOVER_PROJECTS_SCRIPT, [], 12000);
  const parsed = JSON.parse(stdout.trim()) as { home: string; projects: ProjectCandidate[] };
  return {
    home: parsed.home || "~",
    projects: Array.isArray(parsed.projects) ? parsed.projects : [],
  };
}

const DISCOVER_PYTHON_SCRIPT = [
  'CWD="$1"',
  'if command -v python3 >/dev/null 2>&1; then',
  '  python3 - "$CWD" <<\'PYEOF\'',
  'import glob, json, os, shutil, subprocess, sys',
  '',
  'cwd = os.path.expanduser(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1] else os.path.expanduser("~")',
  'home = os.path.expanduser("~")',
  'candidates = []',
  'seen = set()',
  '',
  'def add(label, p):',
  '    if not p:',
  '        return',
  '    rp = os.path.abspath(os.path.expanduser(p))',
  '    if rp in seen or not os.path.isfile(rp) or not os.access(rp, os.X_OK):',
  '        return',
  '    seen.add(rp)',
  '    ver = ""',
  '    try:',
  '        out = subprocess.check_output([rp, "--version"], stderr=subprocess.STDOUT, timeout=2).decode("utf-8", "replace").strip()',
  '        ver = out.replace("Python ", "")',
  '    except Exception:',
  '        pass',
  '    candidates.append({"label": label, "path": rp, "version": ver})',
  '',
  '# Local project virtualenvs first',
  'for vdir in [".venv", "venv", "env"]:',
  '    add(f"Project ({vdir})", os.path.join(cwd, vdir, "bin", "python"))',
  '',
  '# System / PATH python3',
  'p3 = shutil.which("python3")',
  'if p3:',
  '    add("python3 (PATH)", p3)',
  '',
  '# Conda / Mamba environments',
  'conda_roots = [',
  '    os.path.join(home, "miniconda3"),',
  '    os.path.join(home, "anaconda3"),',
  '    os.path.join(home, "mambaforge"),',
  '    os.path.join(home, "miniforge3"),',
  '    "/opt/conda",',
  '    "/opt/homebrew/Caskroom/miniconda/base",',
  ']',
  'for cr in conda_roots:',
  '    add("conda: base", os.path.join(cr, "bin", "python"))',
  '    for env_py in sorted(glob.glob(os.path.join(cr, "envs", "*", "bin", "python"))):',
  '        env_name = os.path.basename(os.path.dirname(os.path.dirname(env_py)))',
  '        add(f"conda: {env_name}", env_py)',
  '',
  'print(json.dumps({"envs": candidates[:25]}))',
  'PYEOF',
  '  exit $?',
  'fi',
  'echo \'{"envs":[]}\'',
].join("\n");

export async function discoverPythonEnvs(
  mode: SourceMode,
  cwd: string,
  remote?: RemoteTarget
): Promise<PythonEnvInfo[]> {
  try {
    if (mode === "remote") {
      if (!remote?.host) return [];
      const { stdout } = await runSshScript(remote, DISCOVER_PYTHON_SCRIPT, [cwd || "~"], 10000);
      const parsed = JSON.parse(stdout.trim()) as { envs: PythonEnvInfo[] };
      return parsed.envs || [];
    }

    const stdout = await new Promise<string>((resolve, reject) => {
      const child = execFile(
        "sh",
        ["-s", "--", cwd || os.homedir()],
        { timeout: 10000, encoding: "utf8" },
        (err, out) => {
          if (err) reject(err);
          else resolve(out);
        }
      );
      child.stdin?.end(DISCOVER_PYTHON_SCRIPT, "utf8");
    });
    const parsed = JSON.parse(stdout.trim()) as { envs: PythonEnvInfo[] };
    return parsed.envs || [];
  } catch {
    return [];
  }
}

const DISCOVER_AGENTS_SCRIPT = [
  'if ! command -v python3 >/dev/null 2>&1; then',
  '  echo \'{"agents":[]}\'',
  '  exit 0',
  'fi',
  'python3 - <<\'PYEOF\'',
  'import glob, json, os, shutil, subprocess',
  '',
  'home = os.path.expanduser("~")',
  '',
  'def is_exec(p):',
  '    return bool(p) and os.path.isfile(p) and os.access(p, os.X_OK)',
  '',
  'def get_version(cmd):',
  '    try:',
  '        out = subprocess.check_output([cmd, "--version"], stderr=subprocess.STDOUT, timeout=3).decode("utf-8", "replace").strip()',
  '        return out.splitlines()[0][:64] if out else ""',
  '    except Exception:',
  '        return ""',
  '',
  'def find_agent(agent_id, display_name, bin_name, cli_globs, ext_globs):',
  '    # 1. Check PATH first',
  '    found = shutil.which(bin_name)',
  '    if is_exec(found):',
  '        return {"id": agent_id, "name": display_name, "installed": True, "command": os.path.abspath(found), "version": get_version(found), "source": "cli"}',
  '    # 2. Check common CLI install paths (homebrew, npm-global, nvm, local/bin)',
  '    for pat in cli_globs:',
  '        matches = sorted(glob.glob(os.path.expanduser(pat)), reverse=True)',
  '        for m in matches:',
  '            if is_exec(m):',
  '                return {"id": agent_id, "name": display_name, "installed": True, "command": os.path.abspath(m), "version": get_version(m), "source": "cli"}',
  '    # 3. Check IDE extension bundled binaries (Antigravity / VS Code / VS Code Server / Cursor)',
  '    for pat in ext_globs:',
  '        matches = sorted(glob.glob(os.path.expanduser(pat)), reverse=True)',
  '        for m in matches:',
  '            if is_exec(m):',
  '                return {"id": agent_id, "name": display_name, "installed": True, "command": os.path.abspath(m), "version": get_version(m), "source": "extension"}',
  '    return {"id": agent_id, "name": display_name, "installed": False, "command": ""}',
  '',
  'claude = find_agent(',
  '    "claude", "Claude Code", "claude",',
  '    ["/opt/homebrew/bin/claude", "/usr/local/bin/claude", "~/.local/bin/claude", "~/.npm-global/bin/claude", "~/.claude/local/claude", "~/.nvm/versions/node/*/bin/claude", "~/.bun/bin/claude"],',
  '    [',
  '        "~/.antigravity/extensions/anthropic.claude-code-*/resources/native-binary/claude",',
  '        "~/.vscode/extensions/anthropic.claude-code-*/resources/native-binary/claude",',
  '        "~/.vscode-server/extensions/anthropic.claude-code-*/resources/native-binary/claude",',
  '        "~/.cursor/extensions/anthropic.claude-code-*/resources/native-binary/claude",',
  '    ],',
  ')',
  '',
  '# Read non-secret model picker / defaults from ~/.claude/settings.json',
  'c_models = []',
  'c_seen = set()',
  'def add_cm(mid, label="", desc=""):',
  '    mid = (mid or "").strip()',
  '    if not mid or mid in c_seen:',
  '        return',
  '    c_seen.add(mid)',
  '    c_models.append({"id": mid, "label": label or mid, "description": desc})',
  'try:',
  '    sp = os.path.join(home, ".claude", "settings.json")',
  '    if os.path.isfile(sp):',
  '        with open(sp, "r", encoding="utf-8") as f:',
  '            sd = json.load(f)',
  '        if isinstance(sd.get("model"), str) and sd["model"].strip():',
  '            claude["defaultModel"] = sd["model"].strip()',
  '            add_cm(sd["model"].strip(), sd["model"].strip(), "default")',
  '        mp = sd.get("modelPicker")',
  '        if isinstance(mp, dict) and isinstance(mp.get("options"), list):',
  '            for opt in mp["options"]:',
  '                if isinstance(opt, dict) and isinstance(opt.get("model"), str):',
  '                    add_cm(opt["model"], str(opt.get("label") or opt["model"]), str(opt.get("description") or ""))',
  '        env = sd.get("env")',
  '        if isinstance(env, dict):',
  '            caps = env.get("CLAUDE_CODE_MODEL_CAPABILITIES")',
  '            if isinstance(caps, str):',
  '                for seg in caps.split(";"):',
  '                    seg = seg.strip()',
  '                    if "=" in seg:',
  '                        mname = seg.split("=", 1)[0].strip()',
  '                        add_cm(mname, mname)',
  '            for ek in ("ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL"):',
  '                if isinstance(env.get(ek), str):',
  '                    add_cm(env[ek], env[ek])',
  'except Exception:',
  '    pass',
  'for fallback_m, fallback_lbl in [("sonnet", "Claude Sonnet"), ("opus", "Claude Opus"), ("haiku", "Claude Haiku")]:',
  '    add_cm(fallback_m, fallback_lbl)',
  'claude["models"] = c_models[:40]',
  '',
  'codex = find_agent(',
  '    "codex", "Codex", "codex",',
  '    ["/opt/homebrew/bin/codex", "/usr/local/bin/codex", "~/.local/bin/codex", "~/.npm-global/bin/codex", "~/.nvm/versions/node/*/bin/codex", "~/.bun/bin/codex"],',
  '    [',
  '        "~/.antigravity/extensions/openai.chatgpt-*/bin/*/codex",',
  '        "~/.vscode/extensions/openai.chatgpt-*/bin/*/codex",',
  '        "~/.vscode-server/extensions/openai.chatgpt-*/bin/*/codex",',
  '        "~/.cursor/extensions/openai.chatgpt-*/bin/*/codex",',
  '    ],',
  ')',
  '',
  '# Read non-secret model list / default from ~/.codex/config.toml & models_cache.json',
  'x_models = []',
  'x_seen = set()',
  'def add_xm(mid, label="", desc=""):',
  '    mid = (mid or "").strip()',
  '    if not mid or mid in x_seen:',
  '        return',
  '    x_seen.add(mid)',
  '    x_models.append({"id": mid, "label": label or mid, "description": desc})',
  'try:',
  '    cp = os.path.join(home, ".codex", "config.toml")',
  '    if os.path.isfile(cp):',
  '        with open(cp, "r", encoding="utf-8") as f:',
  '            for ln in f:',
  '                s = ln.strip()',
  '                if s.startswith("model =") or s.startswith("model="):',
  '                    val = s.split("=", 1)[1].strip().strip("\\"\'")',
  '                    if val:',
  '                        codex["defaultModel"] = val',
  '                        add_xm(val, val, "default")',
  '                elif s.startswith("model_reasoning_effort"):',
  '                    val = s.split("=", 1)[1].strip().strip("\\"\'")',
  '                    if val:',
  '                        codex["defaultEffort"] = val',
  'except Exception:',
  '    pass',
  'try:',
  '    mc = os.path.join(home, ".codex", "models_cache.json")',
  '    if os.path.isfile(mc):',
  '        with open(mc, "r", encoding="utf-8") as f:',
  '            md = json.load(f)',
  '        mlist = md.get("models") if isinstance(md, dict) else md',
  '        if isinstance(mlist, list):',
  '            for item in mlist:',
  '                if isinstance(item, dict):',
  '                    slug = item.get("slug") or item.get("id") or item.get("model")',
  '                    if isinstance(slug, str) and slug.strip():',
  '                        lbl = item.get("display_name") or slug',
  '                        add_xm(slug, str(lbl))',
  'except Exception:',
  '    pass',
  'codex["models"] = x_models[:40]',
  '',
  'print(json.dumps({"agents": [claude, codex]}))',
  'PYEOF',
].join("\n");

export async function discoverCodingAgents(
  mode: SourceMode,
  remote?: RemoteTarget
): Promise<CodingAgentInfo[]> {
  try {
    if (mode === "remote") {
      if (!remote?.host) return [];
      const { stdout } = await runSshScript(remote, DISCOVER_AGENTS_SCRIPT, [], 10000);
      const parsed = JSON.parse(stdout.trim()) as { agents: CodingAgentInfo[] };
      return parsed.agents || [];
    }

    const stdout = await new Promise<string>((resolve, reject) => {
      const child = execFile("sh", ["-s"], { timeout: 10000, encoding: "utf8" }, (err, out) => {
        if (err) reject(err);
        else resolve(out);
      });
      child.stdin?.end(DISCOVER_AGENTS_SCRIPT, "utf8");
    });
    const parsed = JSON.parse(stdout.trim()) as { agents: CodingAgentInfo[] };
    return parsed.agents || [];
  } catch {
    return [];
  }
}
