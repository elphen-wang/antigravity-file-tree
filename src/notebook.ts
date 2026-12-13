import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import { expandLocalPath } from "./local.js";
import { buildSshBaseArgs } from "./ssh.js";
import type {
  NotebookOutput,
  NotebookRunResult,
  RemoteTarget,
  SourceMode,
} from "./types.js";

// Persistent Python kernel runner (works locally & over SSH with zero Jupyter dependency)
const KERNEL_RUNNER_SCRIPT = [
  "import ast, base64, io, json, os, subprocess, sys, time, traceback",
  "",
  'os.environ["MPLBACKEND"] = "Agg"',
  "try:",
  "    import matplotlib",
  '    matplotlib.use("Agg", force=True)',
  "except Exception:",
  "    pass",
  "",
  "ns = {'__name__': '__main__', '__builtins__': __builtins__}",
  "exec_count = 0",
  "real_stdout = sys.stdout",
  "real_stderr = sys.stderr",
  "",
  "def emit(obj):",
  '    real_stdout.write("__AGY_NB_RES__:" + json.dumps(obj, ensure_ascii=False) + "\\n")',
  "    real_stdout.flush()",
  "",
  "def capture_mpl_figures(outputs):",
  '    if "matplotlib.pyplot" not in sys.modules:',
  "        return",
  "    try:",
  "        import matplotlib.pyplot as plt",
  "        fignums = list(plt.get_fignums())",
  "        for num in fignums:",
  "            fig = plt.figure(num)",
  "            buf = io.BytesIO()",
  '            fig.savefig(buf, format="png", bbox_inches="tight", dpi=110)',
  "            b64 = base64.b64encode(buf.getvalue()).decode('ascii')",
  "            outputs.append({",
  '                "output_type": "display_data",',
  '                "data": {"image/png": b64, "text/plain": "<Figure>"},',
  "            })",
  "        if fignums:",
  '            plt.close("all")',
  "    except Exception:",
  "        pass",
  "",
  "def format_rich_result(val, count):",
  "    data = {}",
  "    try:",
  "        if hasattr(val, '_repr_png_'):",
  "            png = val._repr_png_()",
  "            if isinstance(png, (bytes, bytearray)):",
  '                data["image/png"] = base64.b64encode(png).decode("ascii")',
  "            elif isinstance(png, str):",
  '                data["image/png"] = png',
  "    except Exception:",
  "        pass",
  "    try:",
  "        if hasattr(val, '_repr_svg_'):",
  "            svg = val._repr_svg_()",
  "            if isinstance(svg, str):",
  '                data["image/svg+xml"] = svg',
  "    except Exception:",
  "        pass",
  "    try:",
  "        if hasattr(val, '_repr_html_'):",
  "            h = val._repr_html_()",
  "            if isinstance(h, str):",
  '                data["text/html"] = h',
  "    except Exception:",
  "        pass",
  "    try:",
  '        data["text/plain"] = repr(val)',
  "    except Exception:",
  '        data["text/plain"] = str(val)',
  "    return {",
  '        "output_type": "execute_result",',
  '        "execution_count": count,',
  '        "data": data,',
  "    }",
  "",
  "def preprocess_cell(src, outputs):",
  "    lines = src.splitlines()",
  "    py_lines = []",
  "    for ln in lines:",
  "        stripped = ln.strip()",
  '        if stripped.startswith("!") and not stripped.startswith("!="):',
  "            cmd = stripped[1:].strip()",
  "            if cmd:",
  "                proc = subprocess.run(cmd, shell=True, capture_output=True, text=True)",
  "                if proc.stdout:",
  '                    outputs.append({"output_type": "stream", "name": "stdout", "text": proc.stdout})',
  "                if proc.stderr:",
  '                    outputs.append({"output_type": "stream", "name": "stderr", "text": proc.stderr})',
  "            py_lines.append('pass')",
  '        elif stripped.startswith("%cd "):',
  "            target = os.path.expanduser(stripped[4:].strip())",
  "            os.chdir(target)",
  '            outputs.append({"output_type": "stream", "name": "stdout", "text": os.getcwd() + "\\n"})',
  "            py_lines.append('pass')",
  '        elif stripped.startswith("%"):',
  "            # Ignore IPython display magics like %matplotlib inline",
  "            py_lines.append('pass')",
  "        else:",
  "            py_lines.append(ln)",
  '    return "\\n".join(py_lines)',
  "",
  'real_stdout.write("__AGY_NB_READY__:" + sys.executable + "\\n")',
  "real_stdout.flush()",
  "",
  "for raw_line in sys.stdin:",
  "    raw_line = raw_line.strip()",
  "    if not raw_line:",
  "        continue",
  "    req = json.loads(raw_line)",
  '    req_id = req.get("id")',
  '    code = req.get("code", "")',
  "    exec_count += 1",
  "    outputs = []",
  "    t0 = time.time()",
  "    out_buf = io.StringIO()",
  "    err_buf = io.StringIO()",
  "    try:",
  "        cleaned = preprocess_cell(code, outputs)",
  "        sys.stdout = out_buf",
  "        sys.stderr = err_buf",
  "        # Hook plt.show to avoid blocking GUI windows",
  '        if "matplotlib.pyplot" in sys.modules:',
  "            try:",
  "                sys.modules['matplotlib.pyplot'].show = lambda *a, **kw: None",
  "            except Exception:",
  "                pass",
  "        tree = ast.parse(cleaned, mode='exec')",
  "        last_expr = None",
  "        if tree.body and isinstance(tree.body[-1], ast.Expr):",
  "            last_expr = ast.Expression(body=tree.body.pop().value)",
  "            ast.fix_missing_locations(last_expr)",
  "        if tree.body:",
  "            exec(compile(tree, '<notebook>', 'exec'), ns, ns)",
  "        val = None",
  "        has_val = False",
  "        if last_expr is not None:",
  "            val = eval(compile(last_expr, '<notebook>', 'eval'), ns, ns)",
  "            has_val = val is not None",
  "        s_out = out_buf.getvalue()",
  "        s_err = err_buf.getvalue()",
  "        if s_out:",
  '            outputs.append({"output_type": "stream", "name": "stdout", "text": s_out})',
  "        if s_err:",
  '            outputs.append({"output_type": "stream", "name": "stderr", "text": s_err})',
  "        capture_mpl_figures(outputs)",
  "        if has_val:",
  "            outputs.append(format_rich_result(val, exec_count))",
  "    except Exception as exc:",
  "        s_out = out_buf.getvalue()",
  "        s_err = err_buf.getvalue()",
  "        if s_out:",
  '            outputs.append({"output_type": "stream", "name": "stdout", "text": s_out})',
  "        if s_err:",
  '            outputs.append({"output_type": "stream", "name": "stderr", "text": s_err})',
  "        tb = traceback.format_exc().splitlines()",
  "        outputs.append({",
  '            "output_type": "error",',
  '            "ename": type(exc).__name__,',
  '            "evalue": str(exc),',
  '            "traceback": tb,',
  "        })",
  "    finally:",
  "        sys.stdout = real_stdout",
  "        sys.stderr = real_stderr",
  "    emit({",
  '        "id": req_id,',
  '        "executionCount": exec_count,',
  '        "outputs": outputs,',
  '        "durationMs": int((time.time() - t0) * 1000),',
  '        "pythonPath": sys.executable,',
  "    })",
].join("\n");

interface PendingCell {
  resolve: (res: NotebookRunResult) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface KernelSession {
  key: string;
  mode: SourceMode;
  host?: string;
  pythonPath: string;
  cwd: string;
  proc: ChildProcessWithoutNullStreams;
  ready: Promise<string>;
  stdoutRem: string;
  stderrBuf: string;
  pending: Map<string, PendingCell>;
  nextReqId: number;
  alive: boolean;
}

const kernels = new Map<string, KernelSession>();

function makeKernelKey(mode: SourceMode, notebookPath: string, host?: string): string {
  return `${mode}:${host || "local"}:${notebookPath}`;
}

function shellSingleQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function startKernel(opts: {
  mode: SourceMode;
  notebookPath: string;
  pythonPath?: string;
  remote?: RemoteTarget;
}): KernelSession {
  const key = makeKernelKey(opts.mode, opts.notebookPath, opts.remote?.host);
  const pyBin = (opts.pythonPath || "python3").trim() || "python3";

  let proc: ChildProcessWithoutNullStreams;
  let cwd: string;

  if (opts.mode === "remote") {
    if (!opts.remote?.host) {
      throw new Error("运行远程 Notebook 需要先连接 SSH 主机。");
    }
    cwd = path.posix.dirname(opts.notebookPath) || "~";
    const { sshArgs, destination } = buildSshBaseArgs(opts.remote, false);
    const runnerB64 = Buffer.from(KERNEL_RUNNER_SCRIPT, "utf8").toString("base64");
    const remoteCmd = [
      `cd ${shellSingleQuote(cwd)} 2>/dev/null || true;`,
      `exec ${shellSingleQuote(pyBin)} -u -c "import base64; exec(base64.b64decode('${runnerB64}').decode('utf-8'))"`,
    ].join(" ");
    proc = spawn("ssh", [...sshArgs, "--", destination, remoteCmd], {
      stdio: ["pipe", "pipe", "pipe"],
    });
  } else {
    const absNb = expandLocalPath(opts.notebookPath);
    cwd = path.dirname(absNb) || os.homedir();
    proc = spawn(pyBin, ["-u", "-c", KERNEL_RUNNER_SCRIPT], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  let resolveReady!: (p: string) => void;
  let rejectReady!: (err: Error) => void;
  const ready = new Promise<string>((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });

  const readyTimer = setTimeout(() => {
    rejectReady(new Error(`Python 内核启动超时 (${pyBin})`));
  }, 15000);

  const session: KernelSession = {
    key,
    mode: opts.mode,
    host: opts.remote?.host,
    pythonPath: pyBin,
    cwd,
    proc,
    ready,
    stdoutRem: "",
    stderrBuf: "",
    pending: new Map(),
    nextReqId: 1,
    alive: true,
  };

  let readySettled = false;

  proc.stdout.on("data", (chunk: Buffer) => {
    session.stdoutRem += chunk.toString("utf8");
    let idx: number;
    while ((idx = session.stdoutRem.indexOf("\n")) !== -1) {
      const line = session.stdoutRem.slice(0, idx);
      session.stdoutRem = session.stdoutRem.slice(idx + 1);
      if (line.startsWith("__AGY_NB_READY__:")) {
        const pyExe = line.slice("__AGY_NB_READY__:".length).trim();
        session.pythonPath = pyExe || pyBin;
        if (!readySettled) {
          readySettled = true;
          clearTimeout(readyTimer);
          resolveReady(session.pythonPath);
        }
      } else if (line.startsWith("__AGY_NB_RES__:")) {
        const jsonPart = line.slice("__AGY_NB_RES__:".length);
        try {
          const parsed = JSON.parse(jsonPart) as NotebookRunResult & { id: string };
          const wait = session.pending.get(String(parsed.id));
          if (wait) {
            clearTimeout(wait.timer);
            session.pending.delete(String(parsed.id));
            wait.resolve({
              executionCount: parsed.executionCount,
              outputs: parsed.outputs as NotebookOutput[],
              durationMs: parsed.durationMs,
              pythonPath: parsed.pythonPath,
            });
          }
        } catch {
          // ignore
        }
      }
    }
  });

  proc.stderr.on("data", (chunk: Buffer) => {
    session.stderrBuf += chunk.toString("utf8");
    if (session.stderrBuf.length > 8192) {
      session.stderrBuf = session.stderrBuf.slice(-8192);
    }
  });

  proc.on("error", (err) => {
    session.alive = false;
    if (!readySettled) {
      readySettled = true;
      clearTimeout(readyTimer);
      rejectReady(err);
    }
  });

  proc.on("exit", (code) => {
    session.alive = false;
    kernels.delete(key);
    const errMsg = session.stderrBuf.trim() || `Python 内核已退出 (code ${code ?? -1})`;
    if (!readySettled) {
      readySettled = true;
      clearTimeout(readyTimer);
      rejectReady(new Error(errMsg));
    }
    for (const [, wait] of session.pending) {
      clearTimeout(wait.timer);
      wait.reject(new Error(errMsg));
    }
    session.pending.clear();
  });

  kernels.set(key, session);
  return session;
}

export async function runNotebookCell(opts: {
  mode: SourceMode;
  notebookPath: string;
  code: string;
  pythonPath?: string;
  remote?: RemoteTarget;
  timeoutMs?: number;
}): Promise<NotebookRunResult> {
  const key = makeKernelKey(opts.mode, opts.notebookPath, opts.remote?.host);
  let session = kernels.get(key);

  // If requested python interpreter changed, restart kernel cleanly
  if (
    session &&
    opts.pythonPath &&
    opts.pythonPath.trim() &&
    session.pythonPath !== opts.pythonPath.trim() &&
    !session.pythonPath.endsWith(opts.pythonPath.trim())
  ) {
    closeNotebookKernel(opts.mode, opts.notebookPath, opts.remote?.host);
    session = undefined;
  }

  if (!session || !session.alive) {
    session = startKernel(opts);
  }

  await session.ready;

  const reqId = String(session.nextReqId++);
  const timeoutMs = Math.max(5000, Math.min(300000, opts.timeoutMs ?? 120000));

  return new Promise<NotebookRunResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      session!.pending.delete(reqId);
      reject(new Error(`单元格执行超过 ${Math.round(timeoutMs / 1000)} 秒超时（可点击重启内核中断）。`));
    }, timeoutMs);

    session!.pending.set(reqId, { resolve, reject, timer });
    session!.proc.stdin.write(JSON.stringify({ id: reqId, code: opts.code }) + "\n");
  });
}

export function closeNotebookKernel(
  mode: SourceMode,
  notebookPath: string,
  host?: string
): { ok: boolean } {
  const key = makeKernelKey(mode, notebookPath, host);
  const s = kernels.get(key);
  if (!s) return { ok: true };
  kernels.delete(key);
  try {
    s.proc.kill("SIGTERM");
  } catch {
    // ignore
  }
  setTimeout(() => {
    try {
      if (!s.proc.killed) s.proc.kill("SIGKILL");
    } catch {
      // ignore
    }
  }, 400);
  return { ok: true };
}

export function closeKernelsForHost(host: string): void {
  for (const [, s] of kernels) {
    if (s.mode === "remote" && s.host === host) {
      closeNotebookKernel(s.mode, s.key.split(":").slice(2).join(":"), host);
    }
  }
}

export function closeAllKernels(): void {
  for (const [, s] of kernels) {
    try {
      s.proc.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
  kernels.clear();
}

process.on("exit", () => closeAllKernels());
