import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as crypto from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { expandLocalPath } from "./local.js";
import { buildSshBaseArgs } from "./ssh.js";
import type {
  RemoteTarget,
  SourceMode,
  TerminalCreateResult,
  TerminalPollResult,
} from "./types.js";

const MAX_BUFFER_CHARS = 256 * 1024;
const MAX_ACTIVE_SESSIONS = 12;

// Real POSIX PTY bridge using Python 3 stdlib (zero native C++ addon compilation!)
const PTY_BRIDGE_SCRIPT = [
  "import base64, errno, fcntl, json, os, pty, select, signal, struct, sys, termios",
  "",
  "cols = int(sys.argv[1])",
  "rows = int(sys.argv[2])",
  "cwd = sys.argv[3]",
  "cmd = sys.argv[4:]",
  "",
  "pid, master_fd = pty.fork()",
  "if pid == 0:",
  "    try:",
  "        if cwd and os.path.isdir(cwd):",
  "            os.chdir(cwd)",
  "    except Exception:",
  "        pass",
  '    os.environ["TERM"] = "xterm-256color"',
  '    os.environ["COLORTERM"] = "truecolor"',
  '    os.environ["LC_CTYPE"] = os.environ.get("LC_CTYPE", "UTF-8")',
  "    os.execvp(cmd[0], cmd)",
  "    os._exit(127)",
  "",
  "def set_winsize(fd, r, c):",
  "    try:",
  '        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", max(2, r), max(10, c), 0, 0))',
  "    except Exception:",
  "        pass",
  "",
  "set_winsize(master_fd, rows, cols)",
  "flags = fcntl.fcntl(master_fd, fcntl.F_GETFL)",
  "fcntl.fcntl(master_fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)",
  "",
  "stdin_fd = sys.stdin.fileno()",
  "stdin_buf = b''",
  "stdin_closed = False",
  "",
  "def emit(obj):",
  '    sys.stdout.write(json.dumps(obj) + "\\n")',
  "    sys.stdout.flush()",
  "",
  "exit_code = None",
  "while True:",
  "    rlist = [master_fd]",
  "    if not stdin_closed:",
  "        rlist.append(stdin_fd)",
  "    try:",
  "        ready, _, _ = select.select(rlist, [], [], 0.25)",
  "    except (InterruptedError, ValueError):",
  "        continue",
  "",
  "    if master_fd in ready:",
  "        try:",
  "            data = os.read(master_fd, 16384)",
  "            if not data:",
  "                break",
  '            emit({"t": "o", "d": base64.b64encode(data).decode("ascii")})',
  "        except OSError as e:",
  "            if e.errno == errno.EIO:",
  "                break",
  "            if e.errno not in (errno.EAGAIN, errno.EWOULDBLOCK):",
  "                break",
  "",
  "    if stdin_fd in ready:",
  "        try:",
  "            chunk = os.read(stdin_fd, 8192)",
  "        except OSError:",
  "            chunk = b''",
  "        if not chunk:",
  "            stdin_closed = True",
  "            try:",
  "                os.kill(pid, signal.SIGHUP)",
  "            except Exception:",
  "                pass",
  "            break",
  "        stdin_buf += chunk",
  '        while b"\\n" in stdin_buf:',
  '            line, stdin_buf = stdin_buf.split(b"\\n", 1)',
  "            if not line.strip():",
  "                continue",
  "            try:",
  "                msg = json.loads(line.decode('utf-8'))",
  '                t = msg.get("t")',
  '                if t == "i":',
  '                    raw = base64.b64decode(msg.get("d", ""))',
  "                    if raw:",
  "                        os.write(master_fd, raw)",
  '                elif t == "r":',
  '                    set_winsize(master_fd, int(msg.get("r", 24)), int(msg.get("c", 80)))',
  '                elif t == "k":',
  "                    try:",
  "                        os.kill(pid, signal.SIGHUP)",
  "                    except Exception:",
  "                        pass",
  "                    stdin_closed = True",
  "            except Exception:",
  "                pass",
  "",
  "    wpid, status = os.waitpid(pid, os.WNOHANG)",
  "    if wpid == pid:",
  "        exit_code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else -1",
  "        # Drain remaining output",
  "        while True:",
  "            try:",
  "                rem = os.read(master_fd, 16384)",
  "                if not rem:",
  "                    break",
  '                emit({"t": "o", "d": base64.b64encode(rem).decode("ascii")})',
  "            except OSError:",
  "                break",
  "        break",
  "",
  "if exit_code is None:",
  "    try:",
  "        os.kill(pid, signal.SIGTERM)",
  "    except Exception:",
  "        pass",
  "    try:",
  "        _, status = os.waitpid(pid, 0)",
  "        exit_code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else -1",
  "    except Exception:",
  "        exit_code = 0",
  "",
  "try:",
  "    os.close(master_fd)",
  "except Exception:",
  "    pass",
  'emit({"t": "x", "code": exit_code})',
].join("\n");

interface TerminalSession {
  id: string;
  mode: SourceMode;
  host?: string;
  cwd: string;
  title: string;
  proc: ChildProcessWithoutNullStreams;
  buffer: string;
  baseOffset: number;
  alive: boolean;
  exitCode: number | null;
  stdoutRem: string;
  lastActivity: number;
}

const sessions = new Map<string, TerminalSession>();

function shellSingleQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export function createTerminalSession(opts: {
  mode: SourceMode;
  cwd: string;
  remote?: RemoteTarget;
  cols?: number;
  rows?: number;
  initialCommand?: string;
  titlePrefix?: string;
}): TerminalCreateResult {
  // Evict dead sessions if we hit cap
  if (sessions.size >= MAX_ACTIVE_SESSIONS) {
    for (const [id, s] of sessions) {
      if (!s.alive) sessions.delete(id);
    }
  }
  if (sessions.size >= MAX_ACTIVE_SESSIONS) {
    throw new Error(`最多同时打开 ${MAX_ACTIVE_SESSIONS} 个终端会话，请先关闭不用的终端标签。`);
  }

  const cols = Math.max(20, Math.min(300, opts.cols ?? 90));
  const rows = Math.max(6, Math.min(100, opts.rows ?? 18));
  const id = `term-${crypto.randomBytes(6).toString("hex")}`;

  let spawnCwd = os.homedir();
  let childCmd: string[];
  let displayCwd: string;
  let title: string;

  if (opts.mode === "remote") {
    if (!opts.remote?.host) {
      throw new Error("打开远程终端需要先连接 SSH 主机。");
    }
    const { sshArgs, destination } = buildSshBaseArgs(opts.remote, true);
    const targetPath = (opts.cwd || "~").trim();
    const cdExpr =
      targetPath === "~" || targetPath === ""
        ? 'cd "$HOME"'
        : targetPath.startsWith("~/")
        ? `cd "$HOME/"${shellSingleQuote(targetPath.slice(2))}`
        : `cd ${shellSingleQuote(targetPath)}`;
    const runPart = opts.initialCommand
      ? `${opts.initialCommand}; exec "\${SHELL:-/bin/bash}" -l`
      : `exec "\${SHELL:-/bin/bash}" -l`;
    const remoteShellCmd = `${cdExpr} 2>/dev/null; ${runPart}`;
    childCmd = ["ssh", ...sshArgs, "--", destination, remoteShellCmd];
    displayCwd = targetPath;
    const base = targetPath.split("/").filter(Boolean).pop() || "~";
    title = opts.titlePrefix
      ? `${opts.titlePrefix}@${opts.remote.host}`
      : `${opts.remote.host}:${base}`;
  } else {
    const resolved = expandLocalPath(opts.cwd || os.homedir());
    spawnCwd = resolved;
    displayCwd = resolved;
    const userShell = process.env.SHELL || "/bin/zsh";
    if (opts.initialCommand) {
      childCmd = [userShell, "-lic", `${opts.initialCommand}; exec ${shellSingleQuote(userShell)} -l`];
    } else {
      childCmd = [userShell, "-l"];
    }
    const base = path.basename(resolved) || resolved;
    title = opts.titlePrefix ? `${opts.titlePrefix}:${base}` : `本地:${base}`;
  }

  const proc = spawn(
    "python3",
    ["-u", "-c", PTY_BRIDGE_SCRIPT, String(cols), String(rows), spawnCwd, ...childCmd],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor" },
    }
  );

  const session: TerminalSession = {
    id,
    mode: opts.mode,
    host: opts.remote?.host,
    cwd: displayCwd,
    title,
    proc,
    buffer: "",
    baseOffset: 0,
    alive: true,
    exitCode: null,
    stdoutRem: "",
    lastActivity: Date.now(),
  };

  proc.stdout.on("data", (chunk: Buffer) => {
    session.stdoutRem += chunk.toString("utf8");
    let idx: number;
    while ((idx = session.stdoutRem.indexOf("\n")) !== -1) {
      const line = session.stdoutRem.slice(0, idx).trim();
      session.stdoutRem = session.stdoutRem.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as { t: string; d?: string; code?: number };
        if (msg.t === "o" && typeof msg.d === "string") {
          const text = Buffer.from(msg.d, "base64").toString("utf8");
          session.buffer += text;
          session.lastActivity = Date.now();
          if (session.buffer.length > MAX_BUFFER_CHARS) {
            const cut = session.buffer.length - MAX_BUFFER_CHARS;
            session.buffer = session.buffer.slice(cut);
            session.baseOffset += cut;
          }
        } else if (msg.t === "x") {
          session.alive = false;
          session.exitCode = typeof msg.code === "number" ? msg.code : 0;
        }
      } catch {
        // ignore malformed bridge lines
      }
    }
  });

  proc.stderr.on("data", (chunk: Buffer) => {
    const errText = chunk.toString("utf8");
    session.buffer += errText;
    if (session.buffer.length > MAX_BUFFER_CHARS) {
      const cut = session.buffer.length - MAX_BUFFER_CHARS;
      session.buffer = session.buffer.slice(cut);
      session.baseOffset += cut;
    }
  });

  proc.on("exit", (code) => {
    session.alive = false;
    if (session.exitCode === null) session.exitCode = code ?? 0;
  });

  sessions.set(id, session);
  return {
    sessionId: id,
    title,
    cwd: displayCwd,
    mode: opts.mode,
    host: opts.remote?.host,
  };
}

export function writeTerminalSession(sessionId: string, data: string): { ok: boolean } {
  const s = sessions.get(sessionId);
  if (!s || !s.alive) {
    throw new Error("终端会话已结束或不存在");
  }
  const b64 = Buffer.from(data, "utf8").toString("base64");
  s.proc.stdin.write(JSON.stringify({ t: "i", d: b64 }) + "\n");
  s.lastActivity = Date.now();
  return { ok: true };
}

export function resizeTerminalSession(
  sessionId: string,
  cols: number,
  rows: number
): { ok: boolean } {
  const s = sessions.get(sessionId);
  if (!s || !s.alive) return { ok: false };
  s.proc.stdin.write(
    JSON.stringify({
      t: "r",
      c: Math.max(20, Math.min(300, Math.round(cols))),
      r: Math.max(4, Math.min(120, Math.round(rows))),
    }) + "\n"
  );
  return { ok: true };
}

export function pollTerminalSession(
  sessionId: string,
  cursor: number
): TerminalPollResult {
  const s = sessions.get(sessionId);
  if (!s) {
    return {
      sessionId,
      output: "",
      nextCursor: cursor,
      alive: false,
      exitCode: -1,
    };
  }
  const totalEnd = s.baseOffset + s.buffer.length;
  const effectiveCursor = Math.max(cursor, s.baseOffset);
  const startIdx = Math.max(0, effectiveCursor - s.baseOffset);
  const output = s.buffer.slice(startIdx);
  return {
    sessionId,
    output,
    nextCursor: totalEnd,
    alive: s.alive,
    exitCode: s.exitCode,
  };
}

export function closeTerminalSession(sessionId: string): { ok: boolean } {
  const s = sessions.get(sessionId);
  if (!s) return { ok: true };
  try {
    if (s.alive) {
      s.proc.stdin.write(JSON.stringify({ t: "k" }) + "\n");
      s.proc.stdin.end();
    }
  } catch {
    // ignore
  }
  setTimeout(() => {
    try {
      if (!s.proc.killed) s.proc.kill("SIGKILL");
    } catch {
      // ignore
    }
  }, 500);
  sessions.delete(sessionId);
  return { ok: true };
}

export function closeTerminalsForHost(host: string): void {
  for (const [id, s] of sessions) {
    if (s.mode === "remote" && s.host === host) {
      closeTerminalSession(id);
    }
  }
}

export function closeAllTerminals(): void {
  for (const id of Array.from(sessions.keys())) {
    closeTerminalSession(id);
  }
}

process.on("exit", () => closeAllTerminals());
