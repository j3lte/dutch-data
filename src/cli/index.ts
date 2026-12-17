/**
 * Generic CLI: `dutch-data <source> <command> [positionals] [--flags]`, derived from the tool registry.
 * The command is the tool name without its `<source>_` prefix (kebab-case also accepted); flags come from the
 * tool's input schema (camelCase property → --kebab-case flag). New sources need no CLI code.
 */
import { z } from "zod";
import { getConfig } from "../config.ts";
import { clientMessage } from "../errors.ts";
import { formatResult, type Format } from "../format.ts";
import { enabledSources, sources, type Source, type ToolDef } from "../sources/index.ts";

interface PropSchema {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  items?: { type?: string; enum?: unknown[] };
  default?: unknown;
  anyOf?: PropSchema[];
}

interface ObjectSchema {
  properties?: Record<string, PropSchema>;
  required?: string[];
}

export class CliError extends Error {
  override name = "CliError";
}

// a Map: a plain object would also match inherited names ("toString", "constructor")
const OUTPUT_FLAGS = new Map<string, Format>([["--json", "ndjson"], ["--toon", "toon"], ["--pretty", "pretty"]]);

function kebab(s: string): string {
  return s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`).replace(/_/g, "-");
}

function toolPrefix(source: Source): string {
  return `${source.id.replace(/-/g, "_")}_`;
}

function commandName(source: Source, tool: ToolDef): string {
  const prefix = toolPrefix(source);
  return kebab(tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name);
}

function jsonSchema(tool: ToolDef): ObjectSchema {
  return z.toJSONSchema(tool.inputSchema, { io: "input", unrepresentable: "any" }) as ObjectSchema;
}

/** Collapse `anyOf` (nullable/optional unions) to the first concrete member. */
function concrete(p: PropSchema): PropSchema {
  if (p.anyOf?.length) {
    for (const member of p.anyOf) if (member.type !== "null") return { ...member, description: p.description ?? member.description };
  }
  return p;
}

function primaryType(p: PropSchema): string {
  const t = concrete(p).type;
  return Array.isArray(t) ? (t.find((x) => x !== "null") ?? "string") : (t ?? "string");
}

function coerce(name: string, p: PropSchema, raw: string): unknown {
  const c = concrete(p);
  switch (primaryType(c)) {
    case "number":
    case "integer": {
      const n = Number(raw);
      if (raw.trim() === "" || Number.isNaN(n)) throw new CliError(`--${kebab(name)} expects a number, got "${raw}"`);
      return n;
    }
    case "boolean":
      if (/^(true|1|yes)$/i.test(raw)) return true;
      if (/^(false|0|no)$/i.test(raw)) return false;
      throw new CliError(`--${kebab(name)} expects true or false, got "${raw}"`);
    case "array": {
      const itemType = c.items?.type;
      // split on commas; "\," keeps a literal comma inside an item (e.g. a filter value "Jaar\, Land")
      const parts = raw
        .split(/(?<!\\),/)
        .map((s) => s.replace(/\\,/g, ",").trim())
        .filter(Boolean);
      return itemType === "number" || itemType === "integer" ? parts.map(Number) : parts;
    }
    default:
      return raw;
  }
}

function usage(source: Source | undefined, tool: ToolDef): string {
  const schema = jsonSchema(tool);
  const required = new Set(schema.required ?? []);
  const command = source ? `${source.id} ${commandName(source, tool)}` : tool.name;
  const lines = [`dutch-data ${command}${(tool.positional ?? []).map((p) => ` <${p}>`).join("")} [flags]`, "", tool.description, ""];
  for (const [name, raw] of Object.entries(schema.properties ?? {})) {
    const p = concrete(raw);
    const type = primaryType(p);
    const values = p.enum ?? p.items?.enum;
    const hint = values ? values.join("|") : type;
    lines.push(`  --${kebab(name)} <${hint}>${required.has(name) ? " (required)" : ""}${p.description ? `  ${p.description}` : ""}`);
  }
  return lines.join("\n");
}

function sourceHelp(source: Source): string {
  const lines = [`${source.name} — ${source.description}`, source.homepage, "", "Commands:"];
  for (const t of source.tools) lines.push(`  ${commandName(source, t).padEnd(22)} ${t.title ?? t.description.split(". ")[0]}`);
  lines.push("", `Help per command: dutch-data ${source.id} <command> --help`);
  return lines.join("\n");
}

export function cliHelp(): string {
  const lines = ["Sources (dutch-data <source> <command> …):"];
  for (const s of sources) if (s.tools.length && s.id !== "dutch-data") lines.push(`  ${s.id.padEnd(12)} ${s.name}: ${s.description}`);
  return lines.join("\n");
}

/** What parsing one tool's argv needs: its schema properties, flag lookup and the input being built. */
interface ArgContext {
  tool: ToolDef;
  props: Record<string, PropSchema>;
  /** kebab-case and camelCase flag name → property name. */
  byFlag: Map<string, string>;
  input: Record<string, unknown>;
}

/** `--name=value` → { flag: "name", value: "value" }; without `=` the value is undefined. Exported for tests. */
export function splitFlag(arg: string): { flag: string; value: string | undefined } {
  const flag = arg.slice(2);
  const eq = flag.indexOf("=");
  return eq < 0 ? { flag, value: undefined } : { flag: flag.slice(0, eq), value: flag.slice(eq + 1) };
}

/** A repeated array flag adds its items; any other repeated flag keeps the last value. */
function assign(input: Record<string, unknown>, name: string, v: unknown): void {
  const prev = input[name];
  input[name] = Array.isArray(prev) && Array.isArray(v) ? prev.concat(v) : v;
}

/** `--no-<flag>` without a value names the property `<flag>`, if there is one. */
function negatedName(ctx: ArgContext, flag: string, value: string | undefined): string | undefined {
  return flag.startsWith("no-") && value === undefined ? ctx.byFlag.get(flag.slice(3)) : undefined;
}

/** Parse the flag at argv[i] into ctx.input. Returns the index of the last argument it used. */
function readFlag(ctx: ArgContext, argv: readonly string[], i: number): number {
  const { flag, value } = splitFlag(argv[i] as string);
  let name = ctx.byFlag.get(flag);
  if (!name) {
    name = negatedName(ctx, flag, value);
    if (name && primaryType(ctx.props[name] as PropSchema) === "boolean") {
      ctx.input[name] = false;
      return i;
    }
  }
  if (!name) throw new CliError(`unknown flag --${flag}\n\n${usage(sourceOf(ctx.tool), ctx.tool)}`);
  const p = ctx.props[name] as PropSchema;
  if (value !== undefined) {
    assign(ctx.input, name, coerce(name, p, value));
    return i;
  }
  if (primaryType(p) === "boolean") {
    ctx.input[name] = true;
    return i;
  }
  const next = argv[i + 1];
  if (next === undefined) throw new CliError(`--${flag} needs a value`);
  assign(ctx.input, name, coerce(name, p, next));
  return i + 1;
}

/**
 * The next positional value; the last positional takes the remaining words: free text, or every item of an array.
 * Exported for tests.
 */
export function takePositional(positionals: string[], last: boolean, type: string): string {
  if (!last) return positionals.shift() as string;
  return positionals.splice(0).join(type === "array" ? "," : " ");
}

/** Fill the tool's positional properties, in order, unless a flag already set them. */
function assignPositionals(ctx: ArgContext, positionals: string[]): void {
  const order = ctx.tool.positional ?? [];
  for (let k = 0; k < order.length && positionals.length; k++) {
    const name = order[k] as string;
    const p = ctx.props[name];
    if (!p) continue;
    const raw = takePositional(positionals, k === order.length - 1, primaryType(p));
    if (ctx.input[name] === undefined) ctx.input[name] = coerce(name, p, raw);
  }
}

/** Parse argv (after the source id) into tool input. Exported for tests. */
export function parseToolArgs(tool: ToolDef, argv: readonly string[]): Record<string, unknown> {
  const props = jsonSchema(tool).properties ?? {};
  const byFlag = new Map<string, string>();
  for (const name of Object.keys(props)) {
    byFlag.set(kebab(name), name);
    byFlag.set(name, name);
  }
  const ctx: ArgContext = { tool, props, byFlag, input: {} };
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--") {
      for (let j = i + 1; j < argv.length; j++) positionals.push(argv[j] as string);
      break;
    }
    if (arg.startsWith("--")) i = readFlag(ctx, argv, i);
    else positionals.push(arg);
  }
  assignPositionals(ctx, positionals);
  if (positionals.length) throw new CliError(`unexpected argument "${positionals[0]}"\n\n${usage(sourceOf(tool), tool)}`);
  return ctx.input;
}

let toolSource: Map<ToolDef, Source> | undefined;

function sourceOf(tool: ToolDef): Source | undefined {
  if (!toolSource) {
    toolSource = new Map();
    for (const s of sources) for (const t of s.tools) toolSource.set(t, s);
  }
  return toolSource.get(tool);
}

export function findTool(source: Source, command: string): ToolDef | undefined {
  const wanted = kebab(command);
  for (const t of source.tools) if (commandName(source, t) === wanted || t.name === command) return t;
  return undefined;
}

type ToolInput = z.output<ToolDef["inputSchema"]>;

/** Output flags (--json, --toon, --pretty) and --help/-h, wherever they appear; the rest is the command line. */
function cliOptions(argv: readonly string[]): { format: Format; help: boolean; rest: string[] } {
  let format: Format = "pretty";
  let help = false;
  const rest: string[] = [];
  for (const a of argv) {
    const f = OUTPUT_FLAGS.get(a);
    if (f) format = f;
    else if (a === "--help" || a === "-h") help = true;
    else rest.push(a);
  }
  return { format, help, rest };
}

/** Refuse a raw tool under RAW_TOOLS=false and a source that SOURCES leaves out or that misses its env. */
function assertRunnable(source: Source, tool: ToolDef): void {
  if (tool.raw && !getConfig().rawTools) throw new CliError(`${tool.name} is a raw tool and RAW_TOOLS=false`);
  if (enabledSources().includes(source)) return;
  const ids = getConfig().sources;
  if (ids && !ids.includes(source.id)) throw new CliError(`${source.name} is not in SOURCES (${ids.join(",")})`);
  throw new CliError(`${source.name} is disabled: set ${(source.requiresEnv ?? []).join(", ")}`);
}

/** The tool input after schema validation; the issues name their --flag. */
function validInput(source: Source, tool: ToolDef, input: Record<string, unknown>): ToolInput {
  const parsed = tool.inputSchema.safeParse(input);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((i) => `  ${i.path.length ? `--${kebab(i.path.join("."))}` : "input"}: ${i.message}`);
  throw new CliError(`invalid input:\n${issues.join("\n")}\n\n${usage(source, tool)}`);
}

/** Run the handler and encode its result; failures become a CliError (stack only for unexpected errors). */
async function invoke(tool: ToolDef, input: ToolInput, format: Format): Promise<string> {
  try {
    const data = await tool.handler(input);
    return formatResult(data, format);
  } catch (err) {
    const { message, expected } = clientMessage(err);
    throw new CliError(expected ? message : `${message} ${(err as Error)?.stack ?? String(err)}`);
  }
}

/** Run `dutch-data <sourceId> <command> …`. Returns the text to print on stdout. */
export async function runCli(sourceId: string, argv: readonly string[]): Promise<string> {
  const source = sources.find((s) => s.id === sourceId);
  if (!source) throw new CliError(`unknown source or command "${sourceId}"\n\n${cliHelp()}`);
  const { format, help, rest } = cliOptions(argv);
  const [command, ...args] = rest;
  if (!command) return sourceHelp(source);
  const tool = findTool(source, command);
  if (!tool) throw new CliError(`unknown command "${command}" for ${source.id}\n\n${sourceHelp(source)}`);
  if (help) return usage(source, tool);
  assertRunnable(source, tool);
  return invoke(tool, validInput(source, tool, parseToolArgs(tool, args)), format);
}
