import { execFile, spawn, type ChildProcess } from "node:child_process";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { buildSshBaseArgs, runSshScript } from "./ssh.js";
import type {
  JupyterDiscoverResult,
  JupyterServerInfo,
  NotebookOutput,
  NotebookRunResult,
  RemoteTarget,
  SourceMode,
} from "./types.js";

// Discovers running Jupyter servers (jupyter server/notebook list) AND registered kernelspecs
const DISCOVER_JUPYTER_SCRIPT = [
  'if ! command -v python3 >/dev/null 2>&1; then',
  '  echo \'{"servers":[],"kernelspecs":[]}\'',
  '  exit 0',
  'fi',
  'python3 - <<\'PYEOF\'',
  'import glob, json, os, re, shutil, subprocess',
  '',
  'servers = []',
  'seen_urls = set()',
  '',
  'def add_server(item):',
  '    url = (item.get("url") or "").rstrip("/")',
  '    if not url or url in seen_urls:',
  '        return',
  '    seen_urls.add(url)',
  '    servers.append({',
  '        "url": url,',
  '        "token": item.get("token") or "",',
  '        "port": int(item.get("port") or 0),',
  '        "rootDir": item.get("root_dir") or item.get("notebook_dir") or "",',
  '        "pid": int(item.get("pid") or 0),',
  '    })',
  '',
  '# 1. Read Jupyter runtime JSON files directly (fastest, works even if jupyter is only in a conda env!)',
  'runtime_dirs = [',
  '    os.path.expanduser("~/.local/share/jupyter/runtime"),',
  '    os.path.expanduser("~/Library/Jupyter/runtime"),',
  '    os.environ.get("JUPYTER_RUNTIME_DIR", ""),',
  ']',
  'for rdir in runtime_dirs:',
  '    if not rdir or not os.path.isdir(rdir):',
  '        continue',
  '    for pat in ("jpserver-*.json", "nbserver-*.json"):',
  '        for fp in glob.glob(os.path.join(rdir, pat)):',
  '            try:',
  '                with open(fp, "r", encoding="utf-8") as f:',
  '                    data = json.load(f)',
  '                pid = int(data.get("pid") or 0)',
  '                if pid > 0:',
  '                    try:',
  '                        os.kill(pid, 0)',
  '                    except OSError:',
  '                        continue',
  '                add_server(data)',
  '            except Exception:',
  '                pass',
  '',
  '# 2. Also probe `jupyter server list --json` if jupyter is in PATH',
  'jbin = shutil.which("jupyter")',
  'if jbin:',
  '    for sub in (["server", "list", "--json"], ["notebook", "list", "--json"]):',
  '        try:',
  '            out = subprocess.check_output([jbin] + sub, stderr=subprocess.DEVNULL, timeout=4).decode("utf-8", "replace")',
  '            for ln in out.splitlines():',
  '                ln = ln.strip()',
  '                if ln.startswith("{"):',
  '                    add_server(json.loads(ln))',
  '        except Exception:',
  '            pass',
  '',
  '# 3. Discover installed Jupyter kernelspecs',
  'kernelspecs = []',
  'seen_ks = set()',
  'ks_dirs = [',
  '    os.path.expanduser("~/.local/share/jupyter/kernels"),',
  '    os.path.expanduser("~/Library/Jupyter/kernels"),',
  '    "/usr/local/share/jupyter/kernels",',
  '    "/usr/share/jupyter/kernels",',
  ']',
  'home = os.path.expanduser("~")',
  'for cr in [os.path.join(home, "miniconda3"), os.path.join(home, "anaconda3"), os.path.join(home, "mambaforge"), os.path.join(home, "miniforge3"), "/opt/conda"]:',
  '    ks_dirs.append(os.path.join(cr, "share", "jupyter", "kernels"))',
  '    for kd in glob.glob(os.path.join(cr, "envs", "*", "share", "jupyter", "kernels")):',
  '        ks_dirs.append(kd)',
  '',
  'for kdir in ks_dirs:',
  '    if not os.path.isdir(kdir):',
  '        continue',
  '    for fp in glob.glob(os.path.join(kdir, "*", "kernel.json")):',
  '        try:',
  '            name = os.path.basename(os.path.dirname(fp))',
  '            with open(fp, "r", encoding="utf-8") as f:',
  '                kd = json.load(f)',
  '            argv = kd.get("argv") or []',
  '            exe = argv[0] if argv else ""',
  '            key = f"{name}:{exe}"',
  '            if key in seen_ks:',
  '                continue',
  '            seen_ks.add(key)',
  '            kernelspecs.append({',
  '                "name": name,',
  '                "displayName": kd.get("display_name") or name,',
  '                "language": kd.get("language") or "python",',
  '                "executable": exe,',
  '            })',
  '        except Exception:',
  '            pass',
  '',
  'print(json.dumps({"servers": servers, "kernelspecs": kernelspecs[:30]}))',
  'PYEOF',
].join("\n");

// Pure Python stdlib client that talks to a running Jupyter Server (REST API + RFC 6455 WebSocket)
// Runs on the target host (local or over SSH) so it accesses localhost:<port> directly with ZERO external packages!
export const JUPYTER_EXEC_SCRIPT = [
  "import base64, hashlib, json, os, socket, ssl, struct, sys, time, urllib.parse, urllib.request, uuid",
  "",
  "req = json.loads(sys.stdin.read())",
  'action = req.get("action", "execute")',
  'base_url = (req.get("serverUrl") or "").strip().rstrip("/")',
  'token = (req.get("token") or "").strip()',
  'nb_path = (req.get("notebookPath") or "").strip()',
  'root_dir = (req.get("rootDir") or "").strip()',
  'kernel_name = (req.get("kernelName") or "python3").strip()',
  'code = req.get("code", "")',
  'timeout_sec = float(req.get("timeoutSec", 120))',
  "",
  "# Extract token from URL query if user pasted full URL like http://localhost:8888/?token=xxx",
  "parsed = urllib.parse.urlparse(base_url)",
  "qs = urllib.parse.parse_qs(parsed.query)",
  'if not token and "token" in qs and qs["token"]:',
  '    token = qs["token"][0]',
  "clean_path = parsed.path.rstrip('/')",
  "if clean_path.endswith('/lab') or clean_path.endswith('/tree'):",
  "    clean_path = clean_path.rsplit('/', 1)[0]",
  'api_base = f"{parsed.scheme}://{parsed.netloc}{clean_path}"',
  "",
  "# Compute path relative to Jupyter server root_dir",
  "rel_path = os.path.basename(nb_path)",
  "if nb_path and root_dir:",
  "    try:",
  "        ap = os.path.abspath(os.path.expanduser(nb_path))",
  "        ar = os.path.abspath(os.path.expanduser(root_dir))",
  "        if ap.startswith(ar.rstrip(os.sep) + os.sep) or ap == ar:",
  "            rel_path = os.path.relpath(ap, ar).replace(os.sep, '/')",
  "    except Exception:",
  "        pass",
  "",
  "def api_req(method, endpoint, body=None):",
  '    url = f"{api_base}{endpoint}"',
  '    headers = {"Accept": "application/json"}',
  "    if token:",
  '        headers["Authorization"] = f"token {token}"',
  "    data = None",
  "    if body is not None:",
  '        headers["Content-Type"] = "application/json"',
  '        data = json.dumps(body).encode("utf-8")',
  "    r = urllib.request.Request(url, data=data, headers=headers, method=method)",
  "    with urllib.request.urlopen(r, timeout=15) as resp:",
  "        raw = resp.read().decode('utf-8')",
  "        return json.loads(raw) if raw.strip() else {}",
  "",
  "def find_or_create_session():",
  '    sessions = api_req("GET", "/api/sessions")',
  "    if isinstance(sessions, list):",
  "        for s in sessions:",
  '            sp = (s.get("path") or "").lstrip("/")',
  '            if sp == rel_path.lstrip("/") or os.path.basename(sp) == os.path.basename(rel_path):',
  "                return s",
  '    return api_req("POST", "/api/sessions", {',
  '        "path": rel_path,',
  '        "name": os.path.basename(rel_path) or "notebook.ipynb",',
  '        "type": "notebook",',
  '        "kernel": {"name": kernel_name},',
  "    })",
  "",
  "if action == 'restart':",
  "    sess = find_or_create_session()",
  '    kid = sess["kernel"]["id"]',
  '    api_req("POST", f"/api/kernels/{kid}/restart", {})',
  '    print(json.dumps({"ok": True, "kernelId": kid}))',
  "    sys.exit(0)",
  "",
  "# Execute cell over RFC 6455 WebSocket to /api/kernels/<id>/channels",
  "t0 = time.time()",
  "sess = find_or_create_session()",
  'kid = sess["kernel"]["id"]',
  'kname = sess["kernel"].get("name", kernel_name)',
  "",
  'ws_host = parsed.hostname or "127.0.0.1"',
  'ws_port = parsed.port or (443 if parsed.scheme == "https" else 80)',
  'ws_path = f"{clean_path}/api/kernels/{kid}/channels"',
  "if token:",
  '    ws_path += f"?token={urllib.parse.quote(token)}"',
  "",
  "raw_sock = socket.create_connection((ws_host, ws_port), timeout=15)",
  'if parsed.scheme == "https":',
  "    ctx = ssl.create_default_context()",
  "    sock = ctx.wrap_socket(raw_sock, server_hostname=ws_host)",
  "else:",
  "    sock = raw_sock",
  "",
  "ws_key = base64.b64encode(os.urandom(16)).decode('ascii')",
  "handshake = (",
  '    f"GET {ws_path} HTTP/1.1\\r\\n"',
  '    f"Host: {parsed.netloc}\\r\\n"',
  '    "Upgrade: websocket\\r\\n"',
  '    "Connection: Upgrade\\r\\n"',
  '    f"Sec-WebSocket-Key: {ws_key}\\r\\n"',
  '    "Sec-WebSocket-Version: 13\\r\\n\\r\\n"',
  ").encode('ascii')",
  "sock.sendall(handshake)",
  "",
  "resp_buf = b''",
  'while b"\\r\\n\\r\\n" not in resp_buf:',
  "    chunk = sock.recv(4096)",
  "    if not chunk:",
  '        raise RuntimeError("WebSocket handshake closed by Jupyter server")',
  "    resp_buf += chunk",
  'header_bytes, leftover = resp_buf.split(b"\\r\\n\\r\\n", 1)',
  'status_line = header_bytes.split(b"\\r\\n", 1)[0].decode("latin1")',
  'if " 101 " not in status_line:',
  '    raise RuntimeError("Jupyter WebSocket upgrade failed: " + status_line)',
  "",
  "rx_buf = bytearray(leftover)",
  "def recv_exact(n):",
  "    while len(rx_buf) < n:",
  "        chunk = sock.recv(max(4096, n - len(rx_buf)))",
  "        if not chunk:",
  '            raise RuntimeError("Jupyter WebSocket connection closed")',
  "        rx_buf.extend(chunk)",
  "    out = bytes(rx_buf[:n])",
  "    del rx_buf[:n]",
  "    return out",
  "",
  "def ws_send_text(text):",
  '    payload = text.encode("utf-8")',
  "    mask_key = os.urandom(4)",
  "    header = bytearray([0x81])",
  "    n = len(payload)",
  "    if n < 126:",
  "        header.append(0x80 | n)",
  "    elif n < 65536:",
  "        header.append(0x80 | 126)",
  '        header.extend(struct.pack("!H", n))',
  "    else:",
  "        header.append(0x80 | 127)",
  '        header.extend(struct.pack("!Q", n))',
  "    header.extend(mask_key)",
  "    masked = bytes(payload[i] ^ mask_key[i & 3] for i in range(n))",
  "    sock.sendall(bytes(header) + masked)",
  "",
  "def ws_send_pong(payload):",
  "    mask_key = os.urandom(4)",
  "    header = bytearray([0x8A, 0x80 | len(payload)])",
  "    header.extend(mask_key)",
  "    masked = bytes(payload[i] ^ mask_key[i & 3] for i in range(len(payload)))",
  "    sock.sendall(bytes(header) + masked)",
  "",
  "def ws_recv_msg():",
  "    fragments = []",
  "    while True:",
  "        b1, b2 = recv_exact(2)",
  "        fin = (b1 & 0x80) != 0",
  "        opcode = b1 & 0x0F",
  "        masked = (b2 & 0x80) != 0",
  "        length = b2 & 0x7F",
  "        if length == 126:",
  '            length = struct.unpack("!H", recv_exact(2))[0]',
  "        elif length == 127:",
  '            length = struct.unpack("!Q", recv_exact(8))[0]',
  "        mkey = recv_exact(4) if masked else None",
  "        data = recv_exact(length) if length else b''",
  "        if masked and mkey:",
  "            data = bytes(data[i] ^ mkey[i & 3] for i in range(len(data)))",
  "        if opcode == 0x9:",
  "            ws_send_pong(data)",
  "            continue",
  "        if opcode == 0x8:",
  "            return None",
  "        if opcode in (0x1, 0x2, 0x0):",
  "            fragments.append(data)",
  "            if fin:",
  '                return b"".join(fragments).decode("utf-8", errors="replace")',
  "",
  "msg_id = uuid.uuid4().hex",
  "session_uid = uuid.uuid4().hex",
  "exec_msg = {",
  '    "header": {',
  '        "msg_id": msg_id,',
  '        "username": "antigravity",',
  '        "session": session_uid,',
  '        "msg_type": "execute_request",',
  '        "version": "5.3",',
  "    },",
  '    "parent_header": {},',
  '    "metadata": {},',
  '    "content": {',
  '        "code": code,',
  '        "silent": False,',
  '        "store_history": True,',
  '        "user_expressions": {},',
  '        "allow_stdin": False,',
  '        "stop_on_error": True,',
  "    },",
  '    "channel": "shell",',
  "}",
  "sock.settimeout(timeout_sec)",
  "ws_send_text(json.dumps(exec_msg))",
  "",
  "outputs = []",
  "exec_count = None",
  "got_reply = False",
  "got_idle = False",
  "deadline = time.time() + timeout_sec",
  "",
  "while time.time() < deadline:",
  "    raw_msg = ws_recv_msg()",
  "    if raw_msg is None:",
  "        break",
  "    try:",
  "        m = json.loads(raw_msg)",
  "    except Exception:",
  "        continue",
  '    parent_id = (m.get("parent_header") or {}).get("msg_id")',
  "    if parent_id != msg_id:",
  "        continue",
  '    mtype = m.get("msg_type") or (m.get("header") or {}).get("msg_type")',
  '    content = m.get("content") or {}',
  '    if mtype == "stream":',
  "        outputs.append({",
  '            "output_type": "stream",',
  '            "name": content.get("name", "stdout"),',
  '            "text": content.get("text", ""),',
  "        })",
  '    elif mtype == "execute_result":',
  '        exec_count = content.get("execution_count", exec_count)',
  "        outputs.append({",
  '            "output_type": "execute_result",',
  '            "execution_count": exec_count,',
  '            "data": content.get("data") or {},',
  "        })",
  '    elif mtype == "display_data":',
  "        outputs.append({",
  '            "output_type": "display_data",',
  '            "data": content.get("data") or {},',
  "        })",
  '    elif mtype == "error":',
  "        outputs.append({",
  '            "output_type": "error",',
  '            "ename": content.get("ename", "Error"),',
  '            "evalue": content.get("evalue", ""),',
  '            "traceback": content.get("traceback") or [],',
  "        })",
  '    elif mtype == "execute_reply":',
  '        got_reply = True',
  '        if content.get("execution_count") is not None:',
  '            exec_count = content.get("execution_count")',
  '    elif mtype == "status" and content.get("execution_state") == "idle":',
  "        got_idle = True",
  "    if got_reply and got_idle:",
  "        break",
  "",
  "try:",
  "    sock.close()",
  "except Exception:",
  "    pass",
  "",
  "print(json.dumps({",
  '    "executionCount": exec_count or 1,',
  '    "outputs": outputs,',
  '    "durationMs": int((time.time() - t0) * 1000),',
  '    "pythonPath": f"jupyter:{kname} ({kid[:8]})",',
  "}, ensure_ascii=False))",
].join("\n");

export async function discoverJupyter(
  mode: SourceMode,
  remote?: RemoteTarget
): Promise<JupyterDiscoverResult> {
  if (mode === "remote") {
    if (!remote?.host) return { servers: [], kernelspecs: [] };
    const { stdout } = await runSshScript(remote, DISCOVER_JUPYTER_SCRIPT, [], 12000);
    return JSON.parse(stdout.trim()) as JupyterDiscoverResult;
  }

  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile("sh", ["-s"], { timeout: 12000, encoding: "utf8" }, (err, out) => {
      if (err) reject(err);
      else resolve(out);
    });
    child.stdin?.end(DISCOVER_JUPYTER_SCRIPT, "utf8");
  });
  return JSON.parse(stdout.trim()) as JupyterDiscoverResult;
}

async function runJupyterBridge(
  mode: SourceMode,
  payload: Record<string, unknown>,
  remote?: RemoteTarget
): Promise<string> {
  const inputJson = JSON.stringify(payload);
  if (mode === "remote") {
    if (!remote?.host) throw new Error("连接远程 Jupyter Server 需要先连接 SSH 主机。");
    const { sshArgs, destination } = buildSshBaseArgs(remote, false);
    const scriptB64 = Buffer.from(JUPYTER_EXEC_SCRIPT, "utf8").toString("base64");
    const remoteCmd = `python3 -c "import base64; exec(base64.b64decode('${scriptB64}').decode('utf-8'))"`;
    return new Promise<string>((resolve, reject) => {
      const child = execFile(
        "ssh",
        [...sshArgs, "--", destination, remoteCmd],
        { timeout: 140000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
        (err, stdout, stderr) => {
          if (err) {
            reject(new Error((stderr || err.message || "Jupyter Server 执行失败").trim()));
            return;
          }
          resolve(stdout);
        }
      );
      child.stdin?.end(inputJson, "utf8");
    });
  }

  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      "python3",
      ["-c", JUPYTER_EXEC_SCRIPT],
      { timeout: 140000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error((stderr || err.message || "Jupyter Server 执行失败").trim()));
          return;
        }
        resolve(stdout);
      }
    );
    child.stdin?.end(inputJson, "utf8");
  });
}

export async function executeOnJupyterServer(opts: {
  mode: SourceMode;
  serverUrl: string;
  token?: string;
  rootDir?: string;
  notebookPath: string;
  kernelName?: string;
  code: string;
  remote?: RemoteTarget;
}): Promise<NotebookRunResult> {
  const out = await runJupyterBridge(
    opts.mode,
    {
      action: "execute",
      serverUrl: opts.serverUrl,
      token: opts.token || "",
      rootDir: opts.rootDir || "",
      notebookPath: opts.notebookPath,
      kernelName: opts.kernelName || "python3",
      code: opts.code,
    },
    opts.remote
  );
  return JSON.parse(out.trim()) as NotebookRunResult & { outputs: NotebookOutput[] };
}

export async function restartOnJupyterServer(opts: {
  mode: SourceMode;
  serverUrl: string;
  token?: string;
  rootDir?: string;
  notebookPath: string;
  kernelName?: string;
  remote?: RemoteTarget;
}): Promise<{ ok: boolean; kernelId?: string }> {
  const out = await runJupyterBridge(
    opts.mode,
    {
      action: "restart",
      serverUrl: opts.serverUrl,
      token: opts.token || "",
      rootDir: opts.rootDir || "",
      notebookPath: opts.notebookPath,
      kernelName: opts.kernelName || "python3",
    },
    opts.remote
  );
  return JSON.parse(out.trim()) as { ok: boolean; kernelId?: string };
}

// --- SSH Local Port Forwarding for opening remote JupyterLab/Notebook in browser ---
interface TunnelEntry {
  key: string;
  host: string;
  remotePort: number;
  localPort: number;
  proc: ChildProcess;
}

const tunnels = new Map<string, TunnelEntry>();

function findFreeLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function computeRelativeNotebookUrlPath(notebookPath?: string, rootDir?: string): string {
  if (!notebookPath) return "";
  if (rootDir) {
    const cleanRoot = rootDir.replace(/\/+$/, "");
    if (notebookPath.startsWith(cleanRoot + "/")) {
      return notebookPath.slice(cleanRoot.length + 1);
    }
  }
  return path.posix.basename(notebookPath);
}

export async function openJupyterTunnel(opts: {
  mode: SourceMode;
  server: JupyterServerInfo;
  notebookPath?: string;
  remote?: RemoteTarget;
}): Promise<{ url: string; localPort: number; tunneled: boolean }> {
  const parsed = new URL(opts.server.url);
  const remotePort = opts.server.port || Number(parsed.port) || 8888;
  const token = opts.server.token || parsed.searchParams.get("token") || "";
  const relNb = computeRelativeNotebookUrlPath(opts.notebookPath, opts.server.rootDir);
  const suffix = relNb
    ? `/lab/tree/${relNb.split("/").map(encodeURIComponent).join("/")}`
    : "/lab";
  const tokenQuery = token ? `?token=${encodeURIComponent(token)}` : "";

  if (opts.mode === "local") {
    return {
      url: `http://127.0.0.1:${remotePort}${suffix}${tokenQuery}`,
      localPort: remotePort,
      tunneled: false,
    };
  }

  if (!opts.remote?.host) {
    throw new Error("需要已连接的远程 SSH 主机才能建立 Jupyter 端口转发。");
  }

  const key = `${opts.remote.host}:${remotePort}`;
  let existing = tunnels.get(key);
  if (existing && !existing.proc.killed && existing.proc.exitCode === null) {
    return {
      url: `http://127.0.0.1:${existing.localPort}${suffix}${tokenQuery}`,
      localPort: existing.localPort,
      tunneled: true,
    };
  }

  const localPort = await findFreeLocalPort();
  const { sshArgs, destination } = buildSshBaseArgs(opts.remote, false);
  const proc = spawn(
    "ssh",
    [
      ...sshArgs,
      "-N",
      "-o",
      "ExitOnForwardFailure=yes",
      "-L",
      `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
      "--",
      destination,
    ],
    { stdio: ["ignore", "ignore", "pipe"] }
  );

  // Wait briefly to confirm local port is listening
  await new Promise<void>((resolve, reject) => {
    let errBuf = "";
    proc.stderr?.on("data", (d: Buffer) => {
      errBuf += d.toString("utf8");
    });
    const onExit = (code: number | null) => {
      reject(new Error(errBuf.trim() || `SSH 隧道建立失败 (exit ${code ?? -1})`));
    };
    proc.once("exit", onExit);

    const started = Date.now();
    const check = () => {
      const sock = net.createConnection({ host: "127.0.0.1", port: localPort });
      sock.once("connect", () => {
        sock.destroy();
        proc.removeListener("exit", onExit);
        resolve();
      });
      sock.once("error", () => {
        sock.destroy();
        if (Date.now() - started > 7000) {
          proc.removeListener("exit", onExit);
          try {
            proc.kill("SIGTERM");
          } catch {
            // ignore
          }
          reject(new Error(errBuf.trim() || "SSH 端口转发超时"));
        } else {
          setTimeout(check, 150);
        }
      });
    };
    setTimeout(check, 150);
  });

  const entry: TunnelEntry = { key, host: opts.remote.host, remotePort, localPort, proc };
  tunnels.set(key, entry);
  proc.on("exit", () => {
    if (tunnels.get(key) === entry) tunnels.delete(key);
  });

  void os;
  return {
    url: `http://127.0.0.1:${localPort}${suffix}${tokenQuery}`,
    localPort,
    tunneled: true,
  };
}

export function closeTunnelsForHost(host: string): void {
  for (const [key, t] of tunnels) {
    if (t.host === host) {
      try {
        t.proc.kill("SIGTERM");
      } catch {
        // ignore
      }
      tunnels.delete(key);
    }
  }
}

export function closeAllTunnels(): void {
  for (const [, t] of tunnels) {
    try {
      t.proc.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
  tunnels.clear();
}

process.on("exit", () => closeAllTunnels());
