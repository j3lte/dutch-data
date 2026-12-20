// Pure parsing of `claude -p --output-format stream-json` lines: which plugin skills were loaded and which
// dutch-data tool came first. No process or file access here.

export const TOOL_PREFIX = "mcp__plugin_dutch-data_dutch-data__";
const SKILL_PREFIX = "dutch-data:";

export interface McpServerInfo {
  name: string;
  status: string;
}

export interface PluginInfo {
  name: string;
  path: string;
  source: string;
}

export interface InitInfo {
  mcpServers: McpServerInfo[];
  plugins: PluginInfo[];
  skills: string[];
  /** null when the init message has no `memory_paths` (auto-memory off). */
  memoryPaths: Record<string, unknown> | null;
  model: string;
  /** Tool names of the init message (absent when the message has none). */
  tools?: string[];
}

export interface Transcript {
  init: InitInfo | null;
  skills: string[];
  eersteTool: string | null;
  andereTools: string[];
  hookEvents: number;
  /** A rate_limit_event with status "rejected" ("allowed_warning" is still served). */
  rateLimited: boolean;
  result: { isError: boolean; text: string } | null;
}

export type Json = Record<string, unknown>;

export function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

export function objects(v: unknown): Json[] {
  return Array.isArray(v) ? v.filter(isObject) : [];
}

function parseInit(msg: Json): InitInfo {
  const mem = msg["memory_paths"];
  const tools = msg["tools"];
  return {
    ...(Array.isArray(tools) ? { tools: tools.filter((s): s is string => typeof s === "string") } : {}),
    mcpServers: objects(msg["mcp_servers"]).map((s) => ({ name: str(s["name"]), status: str(s["status"]) })),
    plugins: objects(msg["plugins"]).map((p) => ({ name: str(p["name"]), path: str(p["path"]), source: str(p["source"]) })),
    skills: Array.isArray(msg["skills"]) ? msg["skills"].filter((s): s is string => typeof s === "string") : [],
    memoryPaths: isObject(mem) ? mem : null,
    model: str(msg["model"]),
  };
}

interface ToolUse {
  name: string;
  input: Json;
}

function toolUses(msg: Json): ToolUse[] {
  if (msg["type"] !== "assistant" || !isObject(msg["message"])) return [];
  return objects(msg["message"]["content"])
    .filter((c) => c["type"] === "tool_use")
    .map((c) => ({ name: str(c["name"]), input: isObject(c["input"]) ? c["input"] : {} }));
}

/** Decides when the runner may kill the process: the first dutch-data tool call, or the final result line. */
export function lineEndsRun(msg: unknown): "tool" | "result" | null {
  if (!isObject(msg)) return null;
  if (msg["type"] === "result") return "result";
  return toolUses(msg).some((u) => u.name.startsWith(TOOL_PREFIX)) ? "tool" : null;
}

export function parseLine(line: string): Json | null {
  if (!line.trim()) return null;
  try {
    const v: unknown = JSON.parse(line);
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
}

export function pluginSkillName(input: Json, pluginSkills: ReadonlySet<string>): string | null {
  const raw = str(input["skill"]);
  const name = raw.startsWith(SKILL_PREFIX) ? raw.slice(SKILL_PREFIX.length) : raw;
  return pluginSkills.has(name) ? name : null;
}

const IGNORED_BEFORE_TOOL = new Set(["Skill", "ToolSearch"]);

function emptyTranscript(): Transcript {
  return { init: null, skills: [], eersteTool: null, andereTools: [], hookEvents: 0, rateLimited: false, result: null };
}

function applyToolUse(t: Transcript, use: ToolUse, pluginSkills: ReadonlySet<string>): void {
  if (use.name === "Skill") {
    const skill = pluginSkillName(use.input, pluginSkills);
    if (skill && !t.skills.includes(skill)) t.skills.push(skill);
  } else if (use.name.startsWith(TOOL_PREFIX)) {
    t.eersteTool ??= use.name.slice(TOOL_PREFIX.length);
  } else if (t.eersteTool === null && !IGNORED_BEFORE_TOOL.has(use.name) && !t.andereTools.includes(use.name)) {
    t.andereTools.push(use.name);
  }
}

function isLimited(info: unknown): boolean {
  return isObject(info) && info["status"] === "rejected";
}

function applyMessage(t: Transcript, msg: Json, pluginSkills: ReadonlySet<string>): void {
  const subtype = str(msg["subtype"]);
  if (msg["type"] === "system" && subtype === "init") t.init ??= parseInit(msg);
  else if (msg["type"] === "system" && subtype.startsWith("hook_")) t.hookEvents++;
  else if (msg["type"] === "rate_limit_event") t.rateLimited ||= isLimited(msg["rate_limit_info"]);
  else if (msg["type"] === "result") t.result = { isError: msg["is_error"] === true, text: str(msg["result"]) };
  for (const use of toolUses(msg)) applyToolUse(t, use, pluginSkills);
}

export function parseTranscript(lines: readonly string[], pluginSkills: ReadonlySet<string>): Transcript {
  const t = emptyTranscript();
  for (const line of lines) {
    const msg = parseLine(line);
    if (msg) applyMessage(t, msg, pluginSkills);
  }
  return t;
}
