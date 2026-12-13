import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as crypto from "node:crypto";
import * as os from "node:os";
import { expandLocalPath } from "./local.js";
import { buildSshBaseArgs } from "./ssh.js";
import type {
  AgentChatBlock,
  AgentTurnPollResult,
  RemoteTarget,
  SourceMode,
} from "./types.js";

interface AgentRun {
  runId: string;
  agentId: "claude" | "codex";
  mode: SourceMode;
  host?: string;
  proc: ChildProcessWithoutNullStreams;
  status: "running" | "done" | "error" | "stopped";
  sessionId?: string;
  model?: string;
  blocks: AgentChatBlock[];
  costUsd?: number;
  startedAt: number;
  durationMs?: number;
  error?: string;
  stdoutRem: string;
  stderrBuf: string;
  // Track partial streaming state for Claude stream_event deltas
  activeTextBlockIdx: number | null;
  activeThinkBlockIdx: number | null;
  sawStreamDeltas: boolean;
}

const runs = new Map<string, AgentRun>();

function shellSingleQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function summarizeToolInput(input: unknown): string {
  if (input === null || input === undefined) return "";
  if (typeof input === "string") return input.slice(0, 220);
  if (typeof input === "object") {
    const obj = input as Record<string, unknown>;
    const priority = ["command", "file_path", "path", "pattern", "query", "url", "description"];
    for (const key of priority) {
      if (typeof obj[key] === "string" && obj[key]) {
        return String(obj[key]).slice(0, 220);
      }
    }
    try {
      return JSON.stringify(obj).slice(0, 220);
    } catch {
      return "";
    }
  }
  return String(input).slice(0, 220);
}

function upsertToolBlock(
  run: AgentRun,
  toolId: string,
  patch: Partial<AgentChatBlock>
): void {
  const existing = run.blocks.find((b) => b.type === "tool" && b.toolId === toolId);
  if (existing) {
    Object.assign(existing, patch);
  } else {
    run.blocks.push({
      type: "tool",
      toolId,
      toolName: patch.toolName || "Tool",
      toolInput: patch.toolInput || "",
      toolOutput: patch.toolOutput,
      toolStatus: patch.toolStatus || "running",
    });
  }
}

function appendTextDelta(run: AgentRun, delta: string): void {
  if (!delta) return;
  if (
    run.activeTextBlockIdx !== null &&
    run.blocks[run.activeTextBlockIdx]?.type === "text"
  ) {
    run.blocks[run.activeTextBlockIdx].text =
      (run.blocks[run.activeTextBlockIdx].text || "") + delta;
  } else {
    run.blocks.push({ type: "text", text: delta });
    run.activeTextBlockIdx = run.blocks.length - 1;
  }
}

function appendThinkDelta(run: AgentRun, delta: string): void {
  if (!delta) return;
  if (
    run.activeThinkBlockIdx !== null &&
    run.blocks[run.activeThinkBlockIdx]?.type === "thinking"
  ) {
    run.blocks[run.activeThinkBlockIdx].text =
      (run.blocks[run.activeThinkBlockIdx].text || "") + delta;
  } else {
    run.blocks.push({ type: "thinking", text: delta });
    run.activeThinkBlockIdx = run.blocks.length - 1;
  }
}

function handleClaudeEvent(run: AgentRun, ev: Record<string, unknown>): void {
  const type = String(ev.type || "");
  if (typeof ev.session_id === "string" && ev.session_id) {
    run.sessionId = ev.session_id;
  }

  if (type === "system") {
    if (typeof ev.model === "string" && ev.model) run.model = ev.model;
    return;
  }

  if (type === "stream_event" && ev.event && typeof ev.event === "object") {
    const inner = ev.event as Record<string, unknown>;
    const et = String(inner.type || "");
    if (et === "content_block_start") {
      const cb = inner.content_block as Record<string, unknown> | undefined;
      if (cb?.type === "text") {
        run.activeTextBlockIdx = null;
      } else if (cb?.type === "thinking") {
        run.activeThinkBlockIdx = null;
      } else if (cb?.type === "tool_use") {
        run.activeTextBlockIdx = null;
        run.activeThinkBlockIdx = null;
        upsertToolBlock(run, String(cb.id || `tool-${run.blocks.length}`), {
          toolName: String(cb.name || "Tool"),
          toolStatus: "running",
        });
      }
    } else if (et === "content_block_delta") {
      const delta = inner.delta as Record<string, unknown> | undefined;
      if (delta?.type === "text_delta" && typeof delta.text === "string") {
        run.sawStreamDeltas = true;
        appendTextDelta(run, delta.text);
      } else if (delta?.type === "thinking_delta" && typeof delta.thinking === "string") {
        run.sawStreamDeltas = true;
        appendThinkDelta(run, delta.thinking);
      }
    } else if (et === "content_block_stop") {
      run.activeTextBlockIdx = null;
      run.activeThinkBlockIdx = null;
    }
    return;
  }

  if (type === "assistant" && ev.message && typeof ev.message === "object") {
    const msg = ev.message as Record<string, unknown>;
    if (typeof msg.model === "string" && msg.model) run.model = msg.model;
    const content = Array.isArray(msg.content) ? msg.content : [];
    for (const item of content) {
      if (!item || typeof item !== "object") continue;
      const b = item as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") {
        if (!run.sawStreamDeltas) {
          run.blocks.push({ type: "text", text: b.text });
        }
      } else if (b.type === "thinking" && typeof b.thinking === "string") {
        if (!run.sawStreamDeltas) {
          run.blocks.push({ type: "thinking", text: b.thinking });
        }
      } else if (b.type === "tool_use") {
        upsertToolBlock(run, String(b.id || `tool-${run.blocks.length}`), {
          toolName: String(b.name || "Tool"),
          toolInput: summarizeToolInput(b.input),
          toolStatus: "running",
        });
      }
    }
    run.sawStreamDeltas = false;
    run.activeTextBlockIdx = null;
    run.activeThinkBlockIdx = null;
    return;
  }

  if (type === "user" && ev.message && typeof ev.message === "object") {
    const msg = ev.message as Record<string, unknown>;
    const content = Array.isArray(msg.content) ? msg.content : [];
    for (const item of content) {
      if (!item || typeof item !== "object") continue;
      const b = item as Record<string, unknown>;
      if (b.type === "tool_result") {
        const tid = String(b.tool_use_id || "");
        let outText = "";
        if (typeof b.content === "string") {
          outText = b.content;
        } else if (Array.isArray(b.content)) {
          outText = b.content
            .map((c) => (c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : ""))
            .join("\n");
        }
        upsertToolBlock(run, tid, {
          toolOutput: outText.slice(0, 1200),
          toolStatus: b.is_error ? "error" : "done",
        });
      }
    }
    return;
  }

  if (type === "result") {
    if (typeof ev.total_cost_usd === "number") run.costUsd = ev.total_cost_usd;
    if (typeof ev.duration_ms === "number") run.durationMs = ev.duration_ms;
    if (ev.is_error) {
      run.status = "error";
      run.error = typeof ev.result === "string" ? ev.result : "Claude Code 返回错误";
    } else {
      if (
        typeof ev.result === "string" &&
        ev.result.trim() &&
        !run.blocks.some((b) => b.type === "text" && b.text?.trim())
      ) {
        run.blocks.push({ type: "text", text: ev.result });
      }
      run.status = "done";
    }
  }
}

function handleCodexEvent(run: AgentRun, ev: Record<string, unknown>): void {
  const type = String(ev.type || "");

  if (type === "thread.started" && typeof ev.thread_id === "string") {
    run.sessionId = ev.thread_id;
    return;
  }

  if (type === "item.started" || type === "item.updated" || type === "item.completed") {
    const item = ev.item as Record<string, unknown> | undefined;
    if (!item) return;
    const itype = String(item.type || "");
    const itemId = String(item.id || `item-${run.blocks.length}`);

    if (itype === "agent_message" || itype === "message") {
      const txt = typeof item.text === "string" ? item.text : "";
      if (txt) {
        const existing = run.blocks.find((b) => b.type === "text" && b.toolId === itemId);
        if (existing) existing.text = txt;
        else run.blocks.push({ type: "text", text: txt, toolId: itemId });
      }
    } else if (itype === "reasoning") {
      const txt = typeof item.text === "string" ? item.text : "";
      if (txt) {
        const existing = run.blocks.find((b) => b.type === "thinking" && b.toolId === itemId);
        if (existing) existing.text = txt;
        else run.blocks.push({ type: "thinking", text: txt, toolId: itemId });
      }
    } else if (itype === "command_execution") {
      const cmd = typeof item.command === "string" ? item.command : "";
      const out = typeof item.aggregated_output === "string" ? item.aggregated_output : undefined;
      const done = type === "item.completed";
      const exitCode = typeof item.exit_code === "number" ? item.exit_code : 0;
      upsertToolBlock(run, itemId, {
        toolName: "Bash",
        toolInput: cmd.slice(0, 240),
        toolOutput: out ? out.slice(0, 1200) : undefined,
        toolStatus: done ? (exitCode === 0 ? "done" : "error") : "running",
      });
    } else if (itype === "file_change") {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const summary = changes
        .map((c) => {
          const obj = c as Record<string, unknown>;
          return `${obj.kind || "edit"} ${obj.path || ""}`.trim();
        })
        .join(", ");
      upsertToolBlock(run, itemId, {
        toolName: "File Edit",
        toolInput: summary.slice(0, 240),
        toolStatus: type === "item.completed" ? "done" : "running",
      });
    } else if (itype === "mcp_tool_call") {
      upsertToolBlock(run, itemId, {
        toolName: String(item.tool || item.server || "MCP Tool"),
        toolInput: summarizeToolInput(item.arguments),
        toolOutput: item.result ? summarizeToolInput(item.result) : undefined,
        toolStatus: type === "item.completed" ? (item.error ? "error" : "done") : "running",
      });
    } else if (itype === "error") {
      run.blocks.push({ type: "error", text: String(item.message || "Codex error") });
    }
    return;
  }

  if (type === "turn.completed") {
    run.status = "done";
    run.durationMs = Date.now() - run.startedAt;
    return;
  }

  if (type === "turn.failed" || type === "error") {
    const errObj = ev.error as Record<string, unknown> | undefined;
    run.status = "error";
    run.error = String(errObj?.message || ev.message || "Codex 执行失败");
  }
}

export function startAgentTurn(opts: {
  agentId: "claude" | "codex";
  command: string;
  mode: SourceMode;
  cwd: string;
  prompt: string;
  sessionId?: string;
  permissionMode?: string;
  model?: string;
  effort?: string;
  imagePaths?: string[];
  extraDirs?: string[];
  remote?: RemoteTarget;
}): { runId: string } {
  // Prune old completed runs
  if (runs.size > 20) {
    for (const [k, r] of runs) {
      if (r.status !== "running") runs.delete(k);
    }
  }

  const runId = `run-${crypto.randomBytes(6).toString("hex")}`;
  const cmdBin = opts.command.trim();
  if (!cmdBin) throw new Error("未提供可执行文件路径");

  const extraDirs = Array.from(new Set((opts.extraDirs || []).map((d) => d.trim()).filter(Boolean)));
  const imagePaths = Array.from(new Set((opts.imagePaths || []).map((p) => p.trim()).filter(Boolean)));

  let argv: string[];
  if (opts.agentId === "claude") {
    argv = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
    ];
    if (opts.sessionId) argv.push("--resume", opts.sessionId);
    if (opts.permissionMode && opts.permissionMode !== "default") {
      argv.push("--permission-mode", opts.permissionMode);
    }
    if (opts.model) argv.push("--model", opts.model);
    if (opts.effort) argv.push("--effort", opts.effort);
    for (const dir of extraDirs) {
      argv.push("--add-dir", dir);
    }
  } else {
    // Codex CLI
    if (opts.sessionId) {
      argv = ["exec", "resume", "--json", "--skip-git-repo-check"];
      if (opts.model) argv.push("-m", opts.model);
      if (opts.effort) argv.push("-c", `model_reasoning_effort=${opts.effort}`);
      for (const img of imagePaths) {
        argv.push("-i", img);
      }
      argv.push(opts.sessionId, "-");
    } else {
      argv = ["exec", "--json", "--skip-git-repo-check"];
      if (opts.permissionMode && ["read-only", "workspace-write", "danger-full-access"].includes(opts.permissionMode)) {
        argv.push("-s", opts.permissionMode);
      }
      if (opts.model) argv.push("-m", opts.model);
      if (opts.effort) argv.push("-c", `model_reasoning_effort=${opts.effort}`);
      for (const dir of extraDirs) {
        argv.push("--add-dir", dir);
      }
      for (const img of imagePaths) {
        argv.push("-i", img);
      }
      argv.push("-");
    }
  }

  let proc: ChildProcessWithoutNullStreams;
  if (opts.mode === "remote") {
    if (!opts.remote?.host) throw new Error("远程对话需要先连接 SSH 主机");
    const { sshArgs, destination } = buildSshBaseArgs(opts.remote, false);
    const targetDir = (opts.cwd || "~").trim();
    const cdExpr =
      targetDir === "~" || targetDir === ""
        ? 'cd "$HOME"'
        : targetDir.startsWith("~/")
        ? `cd "$HOME/"${shellSingleQuote(targetDir.slice(2))}`
        : `cd ${shellSingleQuote(targetDir)}`;
    const fullCmd = [shellSingleQuote(cmdBin), ...argv.map(shellSingleQuote)].join(" ");
    proc = spawn("ssh", [...sshArgs, "--", destination, `${cdExpr} 2>/dev/null; ${fullCmd}`], {
      stdio: ["pipe", "pipe", "pipe"],
    });
  } else {
    const localCwd = expandLocalPath(opts.cwd || os.homedir());
    proc = spawn(cmdBin, argv, {
      cwd: localCwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });
  }

  const run: AgentRun = {
    runId,
    agentId: opts.agentId,
    mode: opts.mode,
    host: opts.remote?.host,
    proc,
    status: "running",
    sessionId: opts.sessionId,
    blocks: [],
    startedAt: Date.now(),
    stdoutRem: "",
    stderrBuf: "",
    activeTextBlockIdx: null,
    activeThinkBlockIdx: null,
    sawStreamDeltas: false,
  };

  proc.stdout.on("data", (chunk: Buffer) => {
    run.stdoutRem += chunk.toString("utf8");
    let idx: number;
    while ((idx = run.stdoutRem.indexOf("\n")) !== -1) {
      const line = run.stdoutRem.slice(0, idx).trim();
      run.stdoutRem = run.stdoutRem.slice(idx + 1);
      if (!line) continue;
      if (!line.startsWith("{")) continue;
      try {
        const ev = JSON.parse(line) as Record<string, unknown>;
        if (run.agentId === "claude") handleClaudeEvent(run, ev);
        else handleCodexEvent(run, ev);
      } catch {
        // ignore non-json log line
      }
    }
  });

  proc.stderr.on("data", (chunk: Buffer) => {
    run.stderrBuf += chunk.toString("utf8");
    if (run.stderrBuf.length > 8192) run.stderrBuf = run.stderrBuf.slice(-8192);
  });

  proc.on("error", (err) => {
    if (run.status === "running") {
      run.status = "error";
      run.error = err.message;
      run.durationMs = Date.now() - run.startedAt;
    }
  });

  proc.on("exit", (code) => {
    if (run.status === "running") {
      run.durationMs = Date.now() - run.startedAt;
      if (code === 0 || run.blocks.some((b) => b.type === "text" && b.text?.trim())) {
        run.status = "done";
      } else {
        run.status = "error";
        run.error = run.stderrBuf.trim() || `进程退出 (code ${code ?? -1})`;
      }
    }
  });

  proc.stdin.end(opts.prompt, "utf8");
  runs.set(runId, run);
  return { runId };
}

export function pollAgentTurn(runId: string): AgentTurnPollResult {
  const run = runs.get(runId);
  if (!run) {
    return {
      runId,
      status: "error",
      blocks: [],
      error: "对话会话已过期",
    };
  }
  return {
    runId: run.runId,
    status: run.status,
    sessionId: run.sessionId,
    model: run.model,
    blocks: run.blocks,
    costUsd: run.costUsd,
    durationMs: run.durationMs ?? Date.now() - run.startedAt,
    error: run.error,
  };
}

export function stopAgentTurn(runId: string): { ok: boolean } {
  const run = runs.get(runId);
  if (!run) return { ok: true };
  run.status = "stopped";
  run.durationMs = Date.now() - run.startedAt;
  try {
    run.proc.kill("SIGTERM");
  } catch {
    // ignore
  }
  setTimeout(() => {
    try {
      if (!run.proc.killed) run.proc.kill("SIGKILL");
    } catch {
      // ignore
    }
  }, 500);
  return { ok: true };
}

export function closeAgentRunsForHost(host: string): void {
  for (const [id, r] of runs) {
    if (r.mode === "remote" && r.host === host && r.status === "running") {
      stopAgentTurn(id);
    }
  }
}

process.on("exit", () => {
  for (const [, r] of runs) {
    if (r.status === "running") {
      try {
        r.proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  }
});
