// The only process part of the evals: runs ONE question through `claude -p` and returns the raw stream-json lines.
// The run is killed as soon as the first dutch-data tool is called (the tool call is denied by dontAsk anyway) or the
// result arrives. Tests never call runCase.
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withKeyedToolsShown } from "./keys.ts";
import type { Einde } from "./score.ts";
import { lineEndsRun } from "./transcript.ts";

export interface RunOptions {
  vraag: string;
  model: string;
  pluginDir: string;
  timeoutMs: number;
  /** argv after `claude`; default `claudeArgs(model, pluginDir)`. */
  args?: readonly string[];
  /** Kill the run at the first dutch-data tool call (default true). Task runs let the tools run. */
  stopAtTool?: boolean;
  /** Shared CACHE_DIR: used as given, not created, removed or inspected. Default: a fresh temp dir per run. */
  cacheDir?: string;
}

export interface RunOutcome {
  lines: string[];
  einde: Einde;
  ms: number;
  stderr: string;
  upstreamFiles: string[];
  /** Files the run left in its temp cwd (must be none). */
  cwdFiles: string[];
}

const KILL_GRACE_MS = 3000;

/** The argv after `claude`. The question goes in on stdin: `--allowed-tools` is variadic and would swallow it. */
export function claudeArgs(model: string, pluginDir: string): string[] {
  return [
    "-p",
    "--model",
    model,
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-hook-events",
    "--no-session-persistence",
    "--setting-sources",
    "",
    "--plugin-dir",
    pluginDir,
    "--permission-mode",
    "dontAsk",
    "--allowed-tools",
    "Skill ToolSearch Read Glob Grep",
  ];
}

const TASK_TOOLS = "Skill ToolSearch Read Glob Grep mcp__plugin_dutch-data_dutch-data";

export const SKILL_INSTRUCTION = "Before you use a dutch-data tool, load the dutch-data skill that matches the question.";

/** The server name of the mcp arm: Claude Code names its tools `mcp__<name>__<tool>`, so this keeps the plugin run's names. */
export const MCP_SERVER_NAME = "plugin_dutch-data_dutch-data";

/** MCP config of the mcp arm: the bundled server alone, with the plugin's user_config defaults. */
export function mcpConfigJson(root: string): string {
  const config = {
    mcpServers: {
      [MCP_SERVER_NAME]: {
        command: "bun",
        args: [join(root, "dist", "dutch-data.js"), "mcp"],
        env: { OUTPUT_FORMAT: "toon", RAW_TOOLS: "true", SOURCES: "" },
      },
    },
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}

/**
 * Task-mode argv. Arm `skill`: the plugin plus one line in the system prompt (before the variadic flag). Arm `mcp`: no
 * plugin (so no skills), the server through `--mcp-config <file>` instead of `--plugin-dir`. Not `--strict-mcp-config`.
 */
export function taskArgs(model: string, pluginDir: string, arm: "mcp" | "skill", mcpConfig = "<mcp-config>"): string[] {
  const base = claudeArgs(model, pluginDir).slice(0, -2);
  if (arm === "mcp") {
    const at = base.indexOf("--plugin-dir");
    return [...base.slice(0, at), "--mcp-config", mcpConfig, ...base.slice(at + 2), "--allowed-tools", TASK_TOOLS];
  }
  return [...base, "--append-system-prompt", SKILL_INSTRUCTION, "--allowed-tools", TASK_TOOLS];
}

// macOS answers EPERM, not ESRCH, for a group in which only exited processes are left
const GROUP_GONE: ReadonlySet<string | undefined> = new Set(["ESRCH", "EPERM"]);

/** Signals the run's own process group; a group that is already gone is fine. */
export function killGroup(pid: number | undefined, signal: NodeJS.Signals, kill: (pid: number, signal: NodeJS.Signals) => unknown = process.kill): void {
  if (pid === undefined) return;
  try {
    kill(-pid, signal);
  } catch (e) {
    if (!GROUP_GONE.has((e as NodeJS.ErrnoException).code)) throw e;
  }
}

function parseOrNull(line: string): unknown {
  try {
    return JSON.parse(line) as unknown;
  } catch {
    return null;
  }
}

function listFiles(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

interface Session {
  lines: string[];
  einde: Einde | null;
  stderr: string;
  killTimer?: ReturnType<typeof setTimeout>;
  stopAtTool: boolean;
}

function stopSession(child: ReturnType<typeof spawn>, session: Session, einde: Einde): void {
  if (session.einde !== null) return;
  session.einde = einde;
  killGroup(child.pid, "SIGTERM");
  session.killTimer = setTimeout(() => killGroup(child.pid, "SIGKILL"), KILL_GRACE_MS);
}

function feed(child: ReturnType<typeof spawn>, session: Session, chunk: string, buffer: { text: string }): void {
  buffer.text += chunk;
  const parts = buffer.text.split("\n");
  buffer.text = parts.pop() ?? "";
  for (const line of parts) {
    if (session.einde !== null || !line.trim()) continue;
    session.lines.push(line);
    const end = lineEndsRun(parseOrNull(line));
    if (end === "tool" && session.stopAtTool) stopSession(child, session, "tool");
    else if (end === "result") stopSession(child, session, "klaar");
  }
}

/** Child env: base plus fixed values that always win (no auto memory, no claude.ai connectors, no wetten index). */
export function childEnv(base: NodeJS.ProcessEnv, cacheDir: string): NodeJS.ProcessEnv {
  return {
    ...base,
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    WETTEN_INDEX: "off",
    CACHE_DIR: cacheDir,
  };
}

function runChild(opts: RunOptions, cwd: string, cacheDir: string): Promise<Session> {
  return new Promise((resolve) => {
    const session: Session = { lines: [], einde: null, stderr: "", stopAtTool: opts.stopAtTool ?? true };
    const child = spawn("claude", opts.args ?? claudeArgs(opts.model, opts.pluginDir), {
      cwd,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: session.stopAtTool ? withKeyedToolsShown(childEnv(process.env, cacheDir)) : childEnv(process.env, cacheDir),
    });
    const buffer = { text: "" };
    const timer = setTimeout(() => stopSession(child, session, "timeout"), opts.timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => feed(child, session, chunk, buffer));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => (session.stderr += chunk));
    child.on("error", (e) => {
      session.stderr += String(e);
      session.einde ??= "fout";
      clearTimeout(timer);
      clearTimeout(session.killTimer);
      resolve(session);
    });
    child.on("close", () => {
      clearTimeout(timer);
      clearTimeout(session.killTimer);
      killGroup(child.pid, "SIGKILL"); // stragglers (MCP servers) in the group
      session.einde ??= "fout";
      resolve(session);
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(opts.vraag);
  });
}

export async function runCase(opts: RunOptions): Promise<RunOutcome> {
  const cwd = mkdtempSync(join(tmpdir(), "dd-eval-cwd-"));
  const shared = opts.cacheDir !== undefined;
  const cacheDir = opts.cacheDir ?? mkdtempSync(join(tmpdir(), "dd-eval-cache-"));
  const start = Date.now();
  try {
    const session = await runChild(opts, cwd, cacheDir);
    return {
      lines: session.lines,
      einde: session.einde ?? "fout",
      ms: Date.now() - start,
      stderr: session.stderr,
      upstreamFiles: shared ? [] : listFiles(cacheDir),
      cwdFiles: listFiles(cwd),
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    if (!shared) rmSync(cacheDir, { recursive: true, force: true });
  }
}
