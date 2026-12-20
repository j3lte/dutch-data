// Pure parsing of a task run's stream-json lines: the ordered tool calls, skills loaded (before or after the first
// dutch-data call), errors, the answer and the usage. A single linear pass. No process or file access.
import type { TraceEvent } from "./grade.ts";
import { isObject, objects, parseLine, pluginSkillName, str, TOOL_PREFIX, type Json } from "./transcript.ts";

export interface CallRecord {
  tool: string;
  isError: boolean | null;
}

export interface SkillLoad {
  skill: string;
  before: boolean;
}

export interface TaskTranscript {
  calls: CallRecord[];
  skills: SkillLoad[];
  toolCalls: number;
  errorCalls: number;
  raw: string[];
  answer: string;
  resultError: boolean;
  tokens: { in: number; out: number } | null;
  costUsd: number | null;
  turns: number | null;
  /** Transient: dutch-data calls and results in order, for follow grading. Not stored in reports. */
  trace: TraceEvent[];
}

interface State {
  t: TaskTranscript;
  ids: Map<string, number>;
  pluginSkills: ReadonlySet<string>;
  /** Indexes into calls of the dutch-data calls. */
  dutchData: Set<number>;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function isRaw(tool: string): boolean {
  return tool.endsWith("_raw") || tool === "overheid_get" || tool === "overheid_ckan";
}

function applyUse(s: State, c: Json): void {
  const name = str(c["name"]);
  const dd = name.startsWith(TOOL_PREFIX);
  const tool = dd ? name.slice(TOOL_PREFIX.length) : name;
  const input = isObject(c["input"]) ? c["input"] : {};
  const index = s.t.calls.length;
  s.ids.set(str(c["id"]), index);
  if (dd) s.dutchData.add(index);
  s.t.calls.push({ tool, isError: null });
  if (name === "Skill") {
    const skill = pluginSkillName(input, s.pluginSkills);
    if (skill && !s.t.skills.some((k) => k.skill === skill)) s.t.skills.push({ skill, before: s.t.toolCalls === 0 });
  } else if (dd) {
    s.t.toolCalls++;
    if (isRaw(tool) && !s.t.raw.includes(tool)) s.t.raw.push(tool);
    s.t.trace.push({ kind: "call", tool, input: JSON.stringify(input) });
  }
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  return objects(content)
    .map((p) => (p["type"] === "text" ? str(p["text"]) : ""))
    .join("\n");
}

function applyResult(s: State, c: Json): void {
  const index = s.ids.get(str(c["tool_use_id"]));
  const call = index === undefined ? undefined : s.t.calls[index];
  if (!call) return;
  call.isError = c["is_error"] === true;
  if (!isDutchData(s, index)) return;
  if (call.isError) s.t.errorCalls++;
  s.t.trace.push({ kind: "result", text: resultText(c["content"]) });
}

/** True when call `index` was a dutch-data call (it has a trace entry; Skill and others do not). */
function isDutchData(s: State, index: number | undefined): boolean {
  return index !== undefined && s.dutchData.has(index);
}

function applyFinal(t: TaskTranscript, msg: Json): void {
  t.answer = str(msg["result"]);
  t.resultError = msg["is_error"] === true;
  t.costUsd = typeof msg["total_cost_usd"] === "number" ? msg["total_cost_usd"] : null;
  t.turns = typeof msg["num_turns"] === "number" ? msg["num_turns"] : null;
  const u = msg["usage"];
  t.tokens = isObject(u)
    ? { in: num(u["input_tokens"]) + num(u["cache_creation_input_tokens"]) + num(u["cache_read_input_tokens"]), out: num(u["output_tokens"]) }
    : null;
}

function applyMessage(s: State, msg: Json): void {
  if (msg["type"] === "result") return applyFinal(s.t, msg);
  const message = msg["message"];
  if (!isObject(message)) return;
  const wanted = msg["type"] === "assistant" ? "tool_use" : msg["type"] === "user" ? "tool_result" : null;
  if (wanted === null) return;
  for (const c of objects(message["content"])) {
    if (c["type"] !== wanted) continue;
    if (wanted === "tool_use") applyUse(s, c);
    else applyResult(s, c);
  }
}

export function parseTaskTranscript(lines: readonly string[], pluginSkills: ReadonlySet<string>): TaskTranscript {
  const t: TaskTranscript = {
    calls: [],
    skills: [],
    toolCalls: 0,
    errorCalls: 0,
    raw: [],
    answer: "",
    resultError: false,
    tokens: null,
    costUsd: null,
    turns: null,
    trace: [],
  };
  const s: State = { t, ids: new Map(), pluginSkills, dutchData: new Set() };
  for (const line of lines) {
    const msg = parseLine(line);
    if (msg) applyMessage(s, msg);
  }
  return t;
}
