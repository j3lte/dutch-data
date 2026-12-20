// Pure check on a run's init message: the run must see only the dutch-data plugin, no hooks, no memory, no personal
// skills. A polluted run says nothing about the plugin's own skills, so the runner stops on the first problem.
import type { InitInfo, Transcript } from "./transcript.ts";

export interface McpArmOptions {
  personalSkills: ReadonlySet<string>;
}

export interface IsolationOptions {
  pluginSkills: ReadonlySet<string>;
  personalSkills: ReadonlySet<string>;
}

const MCP_SERVER = "plugin:dutch-data:dutch-data";
const PLUGIN_NAME = "dutch-data";
const PLUGIN_SOURCE = "dutch-data@inline";
const NAMESPACE = "dutch-data:";

function checkMcp(init: InitInfo): string[] {
  const names = init.mcpServers.map((s) => s.name);
  const problems: string[] = [];
  if (names.length !== 1 || names[0] !== MCP_SERVER) problems.push(`mcp servers: expected only ${MCP_SERVER}, got [${names.join(", ")}]`);
  for (const s of init.mcpServers) if (s.status !== "connected") problems.push(`mcp server ${s.name} is ${s.status}, not connected`);
  return problems;
}

function checkPlugins(init: InitInfo): string[] {
  const external = init.plugins.filter((p) => p.path !== "builtin");
  const [only] = external;
  if (external.length === 1 && only?.name === PLUGIN_NAME && only.source === PLUGIN_SOURCE) return [];
  const got = external.map((p) => `${p.name} (${p.source})`).join(", ");
  return [`plugins: expected only ${PLUGIN_NAME} from ${PLUGIN_SOURCE}, got [${got}]`];
}

function checkSkills(init: InitInfo, opts: IsolationOptions): string[] {
  const problems: string[] = [];
  const have = new Set(init.skills);
  for (const s of init.skills) {
    if (s.includes(":") && !s.startsWith(NAMESPACE)) problems.push(`foreign namespaced skill: ${s}`);
    if (opts.personalSkills.has(s)) problems.push(`personal skill loaded: ${s}`);
  }
  for (const s of opts.pluginSkills) if (!have.has(`${NAMESPACE}${s}`)) problems.push(`plugin skill missing: ${NAMESPACE}${s}`);
  return problems;
}

export function checkIsolation(t: Transcript, opts: IsolationOptions): string[] {
  if (!t.init) return ["no init message in the transcript"];
  const problems = [...checkMcp(t.init), ...checkPlugins(t.init), ...checkSkills(t.init, opts)];
  if (t.init.memoryPaths && Object.keys(t.init.memoryPaths).length > 0) problems.push("memory paths present (auto-memory not off)");
  if (t.hookEvents > 0) problems.push(`${t.hookEvents} hook events (hooks ran)`);
  return problems;
}

// --- task mode ------------------------------------------------------------------------------------------------------

const MCP_ARM_SERVER = "plugin_dutch-data_dutch-data";
const ALLOWED_MCP_TOOLS = ["mcp__plugin_dutch-data_dutch-data__", "mcp__claude-code-remote__"];

function checkMcpArmServer(init: InitInfo): string[] {
  const problems: string[] = [];
  const names = init.mcpServers.map((s) => s.name);
  if (names.length !== 1 || names[0] !== MCP_ARM_SERVER) problems.push(`mcp servers: expected only ${MCP_ARM_SERVER}, got [${names.join(", ")}]`);
  for (const s of init.mcpServers) if (s.status !== "connected") problems.push(`mcp server ${s.name} is ${s.status}, not connected`);
  const external = init.plugins.filter((p) => p.path !== "builtin");
  if (external.length > 0) problems.push(`plugins: expected none, got [${external.map((p) => p.name).join(", ")}]`);
  return problems;
}

function checkMcpArmSkills(init: InitInfo, opts: McpArmOptions): string[] {
  const problems: string[] = [];
  for (const s of init.skills) {
    if (s.startsWith(NAMESPACE)) problems.push(`dutch-data skill loaded in the mcp arm: ${s}`);
    else if (s.includes(":")) problems.push(`foreign namespaced skill: ${s}`);
    if (opts.personalSkills.has(s)) problems.push(`personal skill loaded: ${s}`);
  }
  return problems;
}

/** Isolation of an mcp-arm run (server alone, no plugin): `checkIsolation` is for the plugin runs. */
export function checkMcpArmIsolation(t: Transcript, opts: McpArmOptions): string[] {
  if (!t.init) return ["no init message in the transcript"];
  const problems = [...checkMcpArmServer(t.init), ...checkMcpArmSkills(t.init, opts)];
  if (t.init.memoryPaths && Object.keys(t.init.memoryPaths).length > 0) problems.push("memory paths present (auto-memory not off)");
  if (t.hookEvents > 0) problems.push(`${t.hookEvents} hook events (hooks ran)`);
  return problems;
}

/** Every `mcp__*` tool in the init message must belong to the dutch-data server or be Claude Code's own remote tool. */
export function checkToolNames(init: InitInfo): string[] {
  return (init.tools ?? [])
    .filter((n) => n.startsWith("mcp__") && !ALLOWED_MCP_TOOLS.some((p) => n.startsWith(p)))
    .map((n) => `unexpected mcp tool available: ${n}`);
}
