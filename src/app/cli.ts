/**
 * The command line: `dutch-data mcp | serve | sources | map … | cache … | <source> <command> [positionals] [--flags]`.
 *
 * A hand-written argv router over Effect, not `effect/cli`: the generic `<source> <command>` interface is derived
 * from the tool registry at run time, and today's help text, flag rules and exit codes must stay word for word
 * (`effect/cli` brings its own help layout and option grammar).
 *
 * Tool commands: the command is the tool name without its `<source>_` prefix (kebab-case also accepted); flags come
 * from the tool's input JSON Schema (camelCase property → --kebab-case flag). New sources need no CLI code. Tool
 * runs go through the shared runner (decode, no deadline: the user is watching and Ctrl-C interrupts); stale lines
 * go to stderr, the result to stdout.
 *
 * Exit codes: 0 done, 1 tool or command error, 2 configuration or usage error (mcp/serve), 130 SIGINT, 143 SIGTERM.
 */
import { readFileSync } from "node:fs";
import { Cause, Clock, Data, Effect, Layer, Ref, Runtime } from "effect";
import { FetchHttpClient } from "effect/http";
import { backgroundLayer } from "../core/background.ts";
import { breakerLayer } from "../core/breaker.ts";
import { cacheLayer } from "../core/cache/cache.ts";
import { memoLayer } from "../core/memo.ts";
import { pdfTextLayer } from "../sources/tk/files.ts";
import { CacheStore, cacheStoreLayer } from "../core/cache/store.ts";
import { AppConfig, configFromEnv, configLayer, isUnset, keyForms, parseFormatFlags, SOURCE_ENV, type Config, type OutputFormat, type ProcessMode } from "../core/config.ts";
import { sqliteFilesLayer } from "../core/db.ts";
import { downloadsLayer } from "../core/downloads.ts";
import { clientMessage, ConfigError, ToolInputError } from "../core/errors.ts";
import { keyInfos, keyNeeded, missingKeys, missingOneOf, oneOfMet, toolUsable } from "../core/keys.ts";
import { upstreamLayer } from "../core/http/upstream.ts";
import { loggerLayer, type LogLevel } from "../core/log.ts";
import { ALIAS_NAMES, aliasTarget } from "../core/param-alias.ts";
import { StaleNotes, type StaleNote } from "../core/cache/stale.ts";
import { runTool, staleLines } from "../core/runner.ts";
import { inputJsonSchema } from "../core/schema.ts";
import type { Source, SourceCommand, ToolDef, ToolServices } from "../core/tool.ts";
import { nearest } from "../lib/closest.ts";
import { parseEnvFile } from "../lib/env-file.ts";
import { type Spawner, SpawnChild } from "../sources/wetten/spawn.ts";
import { formatResult, type Format } from "../format.ts";
import { loadPlatform } from "../runtime/index.ts";
import { VERSION } from "../version.ts";
import type { ListenError } from "./http/server.ts";
import { stdioProgram } from "./mcp/stdio.ts";
import { downloadTo } from "./map/download.ts";
import { mapGet, mapList, mapTool, type MapInput } from "./map/tool.ts";
import { DISCLAIMER } from "./disclaimer.ts";
import { checkSourceSelection, registerLimits, sources } from "./registry.ts";

// ---------------------------------------------------------------------------------------------------------------
// tool commands

interface PropSchema {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  items?: PropSchema;
  default?: unknown;
  anyOf?: PropSchema[];
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  minItems?: number;
  maxItems?: number;
}

interface ObjectSchema {
  properties?: Record<string, PropSchema>;
  required?: string[];
}

/** A command-line mistake or a failed tool call: the message goes to stderr, exit code 1, never a stack. */
export class CliError extends Data.TaggedError("CliError")<{ message: string }> {}

export interface CliResult {
  text: string;
  /** One line per source that answered from stale cache (stderr). */
  stale: readonly string[];
}

const META_ID = "dutch-data";

// a Map: a plain object would also match inherited names ("toString", "constructor")
const OUTPUT_FLAGS = new Map<string, Format>([
  ["--json", "ndjson"],
  ["--toon", "toon"],
  ["--pretty", "pretty"],
]);

function kebab(s: string): string {
  return s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`).replace(/_/g, "-");
}

function commandName(source: Source, tool: ToolDef): string {
  const prefix = `${source.id.replace(/-/g, "_")}_`;
  return kebab(tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name);
}

function jsonSchema(tool: ToolDef): ObjectSchema {
  return inputJsonSchema(tool.parameters) as ObjectSchema;
}

/** Collapse `anyOf` (nullable unions, Effect's number with its NaN/Infinity strings) to the first concrete member. */
function concrete(p: PropSchema): PropSchema {
  if (p.anyOf?.length) {
    for (const member of p.anyOf) if (member.type !== "null") return { ...member, description: p.description ?? member.description };
  }
  return p;
}

function primaryType(p: PropSchema | undefined): string {
  if (!p) return "string";
  const t = concrete(p).type;
  return Array.isArray(t) ? (t.find((x) => x !== "null") ?? "string") : (t ?? "string");
}

function isNumeric(type: string): boolean {
  return type === "number" || type === "integer";
}

function coerceNumber(name: string, raw: string): number {
  const n = Number(raw);
  if (raw.trim() === "" || Number.isNaN(n)) throw new CliError({ message: `--${kebab(name)} expects a number, got "${raw}"` });
  return n;
}

function coerceBoolean(name: string, raw: string): boolean {
  if (/^(true|1|yes)$/i.test(raw)) return true;
  if (/^(false|0|no)$/i.test(raw)) return false;
  throw new CliError({ message: `--${kebab(name)} expects true or false, got "${raw}"` });
}

/** Split on commas; "\," keeps a literal comma inside an item (e.g. a filter value "Jaar\, Land"). */
function coerceArray(p: PropSchema, raw: string): unknown[] {
  const parts = raw
    .split(/(?<!\\),/)
    .map((s) => s.replace(/\\,/g, ",").trim())
    .filter(Boolean);
  return isNumeric(primaryType(p.items)) ? parts.map(Number) : parts;
}

function coerce(name: string, p: PropSchema, raw: string): unknown {
  const c = concrete(p);
  const type = primaryType(c);
  if (isNumeric(type)) return coerceNumber(name, raw);
  if (type === "boolean") return coerceBoolean(name, raw);
  return type === "array" ? coerceArray(c, raw) : raw;
}

/** One parameter of a tool as the command line takes it: what `--help` and the source pages are built from. */
export interface ToolFlag {
  /** The parameter, as MCP clients name it. */
  name: string;
  /** `--kebab-case`. */
  flag: string;
  type: string;
  /** Every type, when the parameter takes more than one (`type` is the first). */
  alternatives?: readonly string[];
  /** The type of one item of an array. */
  items?: string;
  /** Allowed values of the parameter, or of one item. */
  values?: readonly string[];
  required: boolean;
  default?: unknown;
  description?: string;
  min?: number;
  max?: number;
  /** The value must be greater than this. */
  above?: number;
  minItems?: number;
  maxItems?: number;
}

/** The schema keywords a page shows, under the name `ToolFlag` gives them. */
const BOUNDS = [
  ["minimum", "min"],
  ["maximum", "max"],
  ["exclusiveMinimum", "above"],
  ["minItems", "minItems"],
  ["maxItems", "maxItems"],
] as const;

function boundsOf(p: PropSchema): Partial<ToolFlag> {
  const out: Partial<ToolFlag> = {};
  for (const [keyword, key] of BOUNDS) if (p[keyword] !== undefined) out[key] = p[keyword];
  return out;
}

function alternativesOf(raw: PropSchema): string[] {
  return [...new Set((raw.anyOf ?? []).map((m) => primaryType(m)).filter((t) => t !== "null"))];
}

function toolFlag(name: string, raw: PropSchema, required: boolean): ToolFlag {
  const p = concrete(raw);
  const item = p.items && concrete(p.items);
  const values = p.enum ?? item?.enum;
  const alternatives = alternativesOf(raw);
  return {
    name,
    flag: `--${kebab(name)}`,
    type: primaryType(p),
    ...(alternatives.length > 1 ? { alternatives } : {}),
    ...(item ? { items: primaryType(item) } : {}),
    ...(values ? { values: values.map(String) } : {}),
    required,
    ...(p.default !== undefined ? { default: p.default } : {}),
    ...(p.description ? { description: p.description } : {}),
    ...boundsOf(p),
  };
}

export function toolFlags(tool: ToolDef): ToolFlag[] {
  const schema = jsonSchema(tool);
  const required = new Set(schema.required ?? []);
  return Object.entries(schema.properties ?? {}).map(([name, raw]) => toolFlag(name, raw, required.has(name)));
}

/** `dutch-data <source> <command> <required> [<optional>] [flags]`; without a source, the tool name. */
export function commandLine(source: Source | undefined, tool: ToolDef): string {
  const command = source ? `${source.id} ${commandName(source, tool)}` : tool.name;
  const required = new Set(jsonSchema(tool).required ?? []);
  const positionals = (tool.positional ?? []).map((p) => (required.has(p) ? ` <${p}>` : ` [<${p}>]`));
  return `dutch-data ${command}${positionals.join("")} [flags]`;
}

/** A boolean is a switch, so it shows both forms and no value. */
function flagForm(f: ToolFlag): string {
  if (f.type === "boolean") return `${f.flag} / --no-${f.flag.slice(2)}`;
  return `${f.flag} <${f.values ? f.values.join("|") : f.type}>`;
}

function flagLine(f: ToolFlag): string {
  return `  ${flagForm(f)}${f.required ? " (required)" : ""}${f.description ? `  ${f.description}` : ""}`;
}

/** `commandLine`, the description and one line per flag. */
export function usage(source: Source | undefined, tool: ToolDef): string {
  return [commandLine(source, tool), "", tool.description, "", ...toolFlags(tool).map(flagLine)].join("\n");
}

/** The mark behind a tool (without one: a command of the source) in the help: the keys it lacks, or would do more with. */
function needsMark(config: Config, source: Source, tool?: ToolDef): string {
  const all = missingKeys(config, source, tool).join(", ");
  const rest = missingOneOf(config, tool);
  const unmet = tool !== undefined && !oneOfMet(config, tool);
  if (unmet) return ` (needs ${all ? `${all}, and ` : ""}${rest.join(" or ")})`;
  if (all) return ` (needs ${all})`;
  return rest.length ? ` (does more with ${rest.join(", ")})` : "";
}

function sourceHelp(config: Config, source: Source): string {
  const lines = [`${source.name} — ${source.description}`, source.homepage, "", "Commands:"];
  for (const t of source.tools) lines.push(`  ${commandName(source, t).padEnd(22)} ${t.title ?? t.description.split(". ")[0]}${needsMark(config, source, t)}`);
  for (const [name, c] of source.commands ?? []) lines.push(`  ${name.padEnd(22)} ${c.summary} (CLI only)${needsMark(config, source)}`);
  lines.push("", `Help per command: dutch-data ${source.id} <command> --help`);
  return lines.join("\n");
}

export function cliHelp(list: readonly Source[] = sources): string {
  const lines = ["Sources (dutch-data <source> <command> …):"];
  const shown = list.filter((s) => (s.tools.length || s.commands?.size) && s.id !== META_ID);
  const width = Math.max(...shown.map((s) => s.id.length));
  for (const s of shown) lines.push(`  ${s.id.padEnd(width)} ${s.name}: ${s.description}`);
  return lines.join("\n");
}

/** What parsing one tool's argv needs: its schema properties, flag lookup and the input being built. */
interface ArgContext {
  tool: ToolDef;
  source: Source | undefined;
  props: Record<string, PropSchema>;
  /** kebab-case and camelCase flag name → property name. */
  byFlag: Map<string, string>;
  input: Record<string, unknown>;
}

/** `--name=value` → { flag: "name", value: "value" }; without `=` the value is undefined. */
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

/** `\nDid you mean --a or --b?` for an unknown flag near a real one, else nothing. */
function didYouMean(ctx: ArgContext, flag: string): string {
  const near = nearest(flag, Object.keys(ctx.props).map(kebab));
  return near.length === 0 ? "" : `\nDid you mean ${near.map((n) => `--${n}`).join(" or ")}?`;
}

/** Whether the last positional takes free text: a string without fixed values. */
function takesFreeText(ctx: ArgContext): boolean {
  const last = ctx.tool.positional?.at(-1);
  const p = last === undefined ? undefined : ctx.props[last];
  return p !== undefined && primaryType(p) === "string" && !concrete(p).enum;
}

/**
 * `--assen true` is refused, not guessed: the word may be the value or the start of the free text that the last
 * positional takes ("true crime"). yes/no/1/0 stay text.
 */
function refuseSeparateValue(ctx: ArgContext, name: string, next: string | undefined): void {
  if (next === undefined || !/^(true|false)$/i.test(next)) return;
  const flag = kebab(name);
  const message = `--${flag} takes no separate value: use --${flag} or --no-${flag} (or --${flag}=${next})`;
  const hint = takesFreeText(ctx) ? `. For a search text that starts with "${next}", put -- before it` : "";
  throw new CliError({ message: message + hint });
}

/** A bare boolean flag, `--x` (on) or `--no-x` (off): it uses no other argument. */
function setSwitch(ctx: ArgContext, name: string, on: boolean, next: string | undefined): void {
  refuseSeparateValue(ctx, name, next);
  ctx.input[name] = on;
}

/** Parse the flag at argv[i] into ctx.input. Returns the index of the last argument it used. */
function readFlag(ctx: ArgContext, argv: readonly string[], i: number): number {
  const { flag, value } = splitFlag(argv[i] as string);
  let name = ctx.byFlag.get(flag);
  if (!name) {
    name = negatedName(ctx, flag, value);
    if (name && primaryType(ctx.props[name]) === "boolean") {
      setSwitch(ctx, name, false, argv[i + 1]);
      return i;
    }
  }
  if (!name) throw new CliError({ message: `unknown flag --${flag}${didYouMean(ctx, flag)}\n\n${usage(ctx.source, ctx.tool)}` });
  const p = ctx.props[name] as PropSchema;
  if (value !== undefined) {
    assign(ctx.input, name, coerce(name, p, value));
    return i;
  }
  if (primaryType(p) === "boolean") {
    setSwitch(ctx, name, true, argv[i + 1]);
    return i;
  }
  const next = argv[i + 1];
  if (next === undefined) throw new CliError({ message: `--${flag} needs a value` });
  assign(ctx.input, name, coerce(name, p, next));
  return i + 1;
}

/** The next positional value; the last positional takes the remaining words: free text, or every item of an array. */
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

/**
 * Parse argv (after the command) into tool input. Throws CliError. Absent flags stay absent (never `undefined`):
 * optional fields are `Schema.optionalKey`, which refuses a present undefined.
 */
export function parseToolArgs(tool: ToolDef, argv: readonly string[], source?: Source): Record<string, unknown> {
  const props = jsonSchema(tool).properties ?? {};
  const byFlag = new Map<string, string>();
  const names = Object.keys(props);
  for (const name of names) {
    byFlag.set(kebab(name), name);
    byFlag.set(name, name);
  }
  // a flag named like a parameter alias (`--road` for `--wegnummer`) works too, unless it is a real flag already
  for (const alias of ALIAS_NAMES) {
    const target = aliasTarget(alias, names);
    if (target !== undefined && !byFlag.has(kebab(alias))) byFlag.set(kebab(alias), target);
  }
  const ctx: ArgContext = { tool, source, props, byFlag, input: {} };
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
  if (positionals.length) throw new CliError({ message: `unexpected argument "${positionals[0]}"\n\n${usage(source, tool)}` });
  return ctx.input;
}

export function findTool(source: Source, command: string): ToolDef | undefined {
  const wanted = kebab(command);
  for (const t of source.tools) if (commandName(source, t) === wanted || t.name === command) return t;
  return undefined;
}

/** Output flags (--json, --toon, --pretty), --full and --help/-h, wherever they appear; the rest is the command line. */
function cliOptions(argv: readonly string[]): { format: Format; help: boolean; full: boolean; rest: string[] } {
  let format: Format = "pretty";
  let help = false;
  let full = false;
  const rest: string[] = [];
  for (const a of argv) {
    const f = OUTPUT_FLAGS.get(a);
    if (f) format = f;
    else if (a === "--help" || a === "-h") help = true;
    else if (a === "--full") full = true;
    else rest.push(a);
  }
  return { format, help, full, rest };
}

/** A tool error as the command line shows it: the message and, on the next line, the hint, as MCP clients get them. */
function toolErrorText(e: ToolInputError): string {
  return clientMessage(Cause.fail(e), 0).message;
}

/**
 * Why `what` (a tool, or without `tool` a command of the source) can't run: a raw tool under RAW_TOOLS=false, a source
 * that SOURCES leaves out, or a key that is not there.
 */
function refusal(config: Config, source: Source, what: string, tool?: ToolDef): string | undefined {
  if (tool?.raw && !config.rawTools) return `${tool.name} is a raw tool and RAW_TOOLS=false`;
  const ids = config.sources;
  if (ids && source.id !== META_ID && !ids.includes(source.id)) return `${source.name} is not in SOURCES (${ids.join(",")})`;
  return keyRefusal(config, source, what, tool);
}

/** The refusal for the keys that are not there: one line per kind of need, the way to set them once. */
function keyRefusal(config: Config, source: Source, what: string, tool?: ToolDef): string | undefined {
  const all = missingKeys(config, source, tool);
  const oneOf = tool && !oneOfMet(config, tool) ? missingOneOf(config, tool) : [];
  const errors = [
    ...(all.length ? [keyNeeded(config, keyInfos(source, all), what)] : []),
    ...(oneOf.length ? [keyNeeded(config, keyInfos(source, oneOf), what, "one")] : []),
  ];
  const [first] = errors;
  return first && toolErrorText(new ToolInputError({ message: errors.map((e) => e.message).join(" "), hint: first.hint }));
}

const ISSUE_LINE = /^ {2}(\S+): /;

/** The runner's decode failure names fields (`  limit: …`); on the command line they are flags (`  --limit: …`). */
function failureText(text: string, source: Source, tool: ToolDef): string {
  if (!text.startsWith("invalid input:\n")) return text;
  const lines = text.split("\n").map((line) => line.replace(ISSUE_LINE, (_, field: string) => `  ${field === "input" ? field : `--${kebab(field)}`}: `));
  return `${lines.join("\n")}\n\n${usage(source, tool)}`;
}

function parsedInput(tool: ToolDef, argv: readonly string[], source: Source | undefined): Effect.Effect<Record<string, unknown>, CliError> {
  return Effect.suspend(() => {
    try {
      return Effect.succeed(parseToolArgs(tool, argv, source));
    } catch (e) {
      if (e instanceof CliError) return Effect.fail(e);
      throw e;
    }
  });
}

/**
 * A source command (`Source.commands`): its own argv parsing, its text as the result, stale lines like a tool's. With
 * `help` it gets --help and prints its usage, also where it cannot run: then the refusal follows, as for a tool.
 */
const runSourceCommand = Effect.fn("app.runSourceCommand")(function* (
  source: Source,
  name: string,
  run: SourceCommand,
  args: readonly string[],
  opts: { format: Format; help: boolean },
): Effect.fn.Return<CliResult, CliError, ToolServices> {
  const refused = refusal(yield* AppConfig, source, `dutch-data ${source.id} ${name}`);
  if (refused && !opts.help) return yield* new CliError({ message: refused });
  const notes = yield* Ref.make<StaleNote[]>([]);
  const text = yield* run(opts.help ? [...args, "--help"] : args, opts.format).pipe(
    Effect.provideService(StaleNotes, notes),
    Effect.mapError((e) => new CliError({ message: e instanceof ToolInputError ? toolErrorText(e) : e.message })),
  );
  return { text: [text, refused].filter(Boolean).join("\n\n"), stale: staleLines(yield* Ref.get(notes), yield* Clock.currentTimeMillis) };
});

/** Run `dutch-data <sourceId> <command> …`: the text for stdout and the stale lines for stderr. */
export const runCli = Effect.fn("app.runCli")(function* (sourceId: string, argv: readonly string[], list: readonly Source[] = sources): Effect.fn.Return<CliResult, CliError, ToolServices> {
  const source = list.find((s) => s.id === sourceId);
  if (!source) return yield* new CliError({ message: `unknown source or command "${sourceId}"\n\n${cliHelp(list)}` });
  const { format, help, full, rest } = cliOptions(argv);
  const [command, ...args] = rest;
  const config = yield* AppConfig;
  if (!command) return { text: sourceHelp(config, source), stale: [] };
  // the output flag goes to the command as `format` (one that prints data uses it); --help is passed on
  const sourceCommand = source.commands?.get(command);
  if (sourceCommand) return yield* runSourceCommand(source, command, sourceCommand.run, args, { format, help });
  const tool = findTool(source, command);
  if (!tool) return yield* new CliError({ message: `unknown command "${command}" for ${source.id}\n\n${sourceHelp(config, source)}` });
  // the help of a tool that cannot be called here ends with what a call would answer
  if (help) return { text: [usage(source, tool), refusal(config, source, tool.name, tool)].filter(Boolean).join("\n\n"), stale: [] };
  const refused = refusal(config, source, tool.name, tool);
  if (refused) return yield* new CliError({ message: refused });
  const input = yield* parsedInput(tool, args, source);
  // --full: this call only, so a raw tool returns its whole reply (to be written to a file)
  const run = runTool(tool, input, { decode: true, deadline: false, format });
  const outcome = yield* (full ? Effect.provideService(run, AppConfig, { ...config, fullOutput: true }) : run);
  if (outcome.isError) return yield* new CliError({ message: failureText(outcome.text, source, tool) });
  return { text: outcome.text, stale: outcome.stale };
});

// ---------------------------------------------------------------------------------------------------------------
// map: boundary maps, a top-level command next to `sources`

export const MAP_HELP = `dutch-data map: boundary maps of the Netherlands (GeoJSON/TopoJSON URL of a CBS region division)

Usage:
  dutch-data map list [word]              the region types and what they are, filtered on a word
  dutch-data map get <regio> [flags]      the URL of one map (\`dutch-data map <regio>\` is the same)
  dutch-data map                          the same as map list

Flags of get:
  --year, --jaar <number>                 year of the division; default this year
  --projection, --projectie <wgs84|rd>    wgs84 (lon/lat, web maps; default) or rd (EPSG:28992)
  --format, --formaat <geojson|topojson>  geojson (default) or topojson (smaller)
  --download <file>                       also save the file there (at most the upstream size cap)
  --json, --toon, --pretty                output encoding (default pretty JSON)`;

/** `--download <file>` and `--download=<file>` out of the arguments; the file is not a parameter of the tool. */
function takeDownload(args: readonly string[]): { rest: string[]; file: string | undefined } {
  const rest: string[] = [];
  let file: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--download") {
      file = args[++i];
      if (file === undefined || file.startsWith("--")) throw new CliError({ message: "--download needs a file name" });
    } else if (a.startsWith("--download=")) {
      file = a.slice("--download=".length);
      if (file === "") throw new CliError({ message: "--download needs a file name" });
    } else rest.push(a);
  }
  return { rest, file };
}

/** `map get` with a file: the result of the tool, then the file it linked to, streamed to disk. */
function withDownload(file: string | undefined): ToolDef {
  if (file === undefined) return mapToolWith((input) => mapGet(input));
  return mapToolWith((input) =>
    mapGet(input).pipe(
      Effect.flatMap((result) => downloadTo(String(result["url"]), file).pipe(Effect.map((bytes) => ({ ...result, opgeslagen: `${file} (${bytes} bytes)` })))),
    ),
  );
}

/** The map tool's schema (so flags, aliases and decoding are the tool's own) with a handler for this CLI call. */
function mapToolWith(handler: (input: MapInput) => ReturnType<ToolDef["handler"]>): ToolDef {
  return { ...mapTool, handler: (input) => handler(input as unknown as MapInput) };
}

/** The tool for this call and its argument list: `list [word]`, `get <regio> …`, or `<regio> …` (get). */
function mapPlan(rest: readonly string[], file: string | undefined): { tool: ToolDef; args: string[] } {
  const [first, ...more] = rest;
  if (first === "list") {
    if (file !== undefined) throw new CliError({ message: "--download belongs to `map get`" });
    return { tool: mapToolWith((input) => mapList(input.regio)), args: more };
  }
  if (first === undefined) return { tool: mapToolWith((input) => mapList(input.regio)), args: [] };
  return { tool: withDownload(file), args: first === "get" ? more : [...rest] };
}

/** Run `dutch-data map …`: the text for stdout and the stale lines for stderr. */
export const runMapCli = Effect.fn("app.runMapCli")(function* (argv: readonly string[]): Effect.fn.Return<CliResult, CliError, ToolServices> {
  const { format, help, rest } = cliOptions(argv);
  if (help) return { text: MAP_HELP, stale: [] };
  const { rest: words, file } = yield* Effect.try({ try: () => takeDownload(rest), catch: (e) => e as CliError });
  const { tool, args } = yield* Effect.try({ try: () => mapPlan(words, file), catch: (e) => e as CliError });
  const input = yield* parsedInput(tool, args, undefined);
  const outcome = yield* runTool(tool, input, { decode: true, deadline: false, format });
  if (outcome.isError) return yield* new CliError({ message: outcome.text.startsWith("invalid input:\n") ? `${outcome.text}\n\n${MAP_HELP}` : outcome.text });
  return { text: outcome.text, stale: outcome.stale };
});

// ---------------------------------------------------------------------------------------------------------------
// entry point

/** Where final output goes: stdout for results, stderr for errors and stale lines. */
export interface CliIO {
  out(text: string): void;
  err(text: string): void;
}

/**
 * stdout failed under a CLI result. EPIPE is the reader going away (`dutch-data … | head`): exit 0 quietly, as other
 * shell tools do. Anything else is one stderr line and exit 1, never a stack trace.
 */
export function stdoutFailed(e: NodeJS.ErrnoException, exit: (code: number) => void = (code) => process.exit(code), err: (text: string) => void = (text) => void process.stderr.write(text)): void {
  if (e.code === "EPIPE") return exit(0);
  err(`dutch-data: cannot write the result to stdout: ${e.message}\n`);
  exit(1);
}

function onStdoutError(e: NodeJS.ErrnoException): void {
  stdoutFailed(e);
}

/** The only stdout writes outside the stdio transport: the CLI's final result. */
const processIO: CliIO = {
  out: (text) => {
    // a failed write arrives as an 'error' event, which would otherwise crash the process with a stack trace
    if (!process.stdout.listeners("error").includes(onStdoutError)) process.stdout.on("error", onStdoutError);
    process.stdout.write(text);
  },
  err: (text) => void process.stderr.write(text),
};

/** Ends the program with `code`; the message (if any) is already on stderr, so the runner reports nothing. */
export class CliExit extends Data.TaggedError("CliExit")<{ code: number }> {
  override readonly [Runtime.errorReported] = false;
  override get [Runtime.errorExitCode](): number {
    return this.code;
  }
}

const HELP = `dutch-data ${VERSION} — Dutch public data (CBS, Politie, Tweede Kamer, Rechtspraak, data.overheid.nl) for LLM agents

Usage:
  dutch-data mcp [--toon|--json]          stdio MCP server (for Claude Code, Cursor, Codex, …)
  dutch-data serve [--toon|--json]        HTTP MCP server on HOST:PORT (default 127.0.0.1:3000, path /mcp)
  dutch-data sources [--details]          list sources, enabled state and tools (--details: licence, cache)
  dutch-data map [list [word] | get <regio> [--year N] [--projection wgs84|rd] [--format geojson|topojson]
                  [--download <file>]]    boundary map URLs (GeoJSON/TopoJSON) of gemeenten, provincies, wijken, …
  dutch-data <source> [<command> …]       run a tool; omit the command to list them
  dutch-data cache stats                  cache files per source
  dutch-data cache clear [source]         delete a source's cache file (all without argument)
  dutch-data cache query <source> <sql>   ad-hoc SQL on one source's cache (bodies from 4 KB are compressed and print as
                                          <blob N bytes>; plain JSON: WHERE codec = 'none' AND kind = 'json', json_extract)
  dutch-data --version | --help

Options for every command:
  --env-file <file>                       read NAME=value lines (API keys, settings) from a file; repeatable, a later
                                          file wins; a variable already set in the environment wins

Output: pretty JSON (default), --json (NDJSON), --toon (TOON). --full: a raw tool's whole reply, no size cap
(overheid get); write it to a file (> /tmp/reply.json) and read parts of it.
MCP results (mcp, serve): --toon or --json, else OUTPUT_FORMAT, else TOON.
Environment: see https://github.com/j3lte/dutch-data#configuration
Disclaimer: ${DISCLAIMER}
`;

export function helpText(list: readonly Source[] = sources): string {
  return `${HELP}\n${cliHelp(list)}`;
}

function line(text: string): string {
  return text.endsWith("\n") ? text : `${text}\n`;
}

function exitWith(io: CliIO, code: number, message?: string): Effect.Effect<never, CliExit> {
  return Effect.sync(() => {
    if (message !== undefined) io.err(line(message));
  }).pipe(Effect.andThen(Effect.fail(new CliExit({ code }))));
}

function configError(io: CliIO, e: ConfigError): Effect.Effect<never, CliExit> {
  return exitWith(io, 2, `configuration error: ${e.message}`);
}

/** What a command needs besides its arguments. */
interface Ctx {
  config: Config;
  io: CliIO;
  list: readonly Source[];
}

type Command = (args: readonly string[], ctx: Ctx) => Effect.Effect<void, CliExit, ToolServices>;

/** Print a finished CLI run: stale lines to stderr, the text to stdout; a failure is one stderr line, exit 1. */
function report(io: CliIO, run: Effect.Effect<CliResult, CliError, ToolServices>): Effect.Effect<void, CliExit, ToolServices> {
  return run.pipe(
    Effect.matchEffect({
      onFailure: (e) => exitWith(io, 1, e.message),
      onSuccess: (r) =>
        Effect.sync(() => {
          for (const s of r.stale) io.err(line(s));
          // a source command with nothing to say (`wetten index --quiet`) prints nothing, not an empty line
          if (r.text) io.out(line(r.text));
        }),
    }),
  );
}

function toolCommand(sourceId: string): Command {
  return (args, { io, list }) => report(io, runCli(sourceId, args, list));
}

function mapCommand(args: readonly string[], { io }: Ctx): Effect.Effect<void, CliExit, ToolServices> {
  return report(io, runMapCli(args));
}

const cacheStats = Effect.fn("app.cacheStats")(function* (_args: readonly string[], { config, io }: Ctx): Effect.fn.Return<void, never, CacheStore> {
  const store = yield* CacheStore;
  io.out(line(formatResult({ dir: config.cacheDir, sources: yield* store.stats() }, "pretty")));
});

const cacheClear = Effect.fn("app.cacheClear")(function* (args: readonly string[], { io }: Ctx): Effect.fn.Return<void, never, CacheStore> {
  const removed = yield* (yield* CacheStore).clear(args[0]);
  io.out(line(removed.length ? `removed: ${removed.join(", ")}` : "nothing to remove"));
});

const cacheQuery = Effect.fn("app.cacheQuery")(function* (args: readonly string[], { io }: Ctx): Effect.fn.Return<void, CliExit, CacheStore> {
  const [source, sql] = args;
  if (!source || !sql) return yield* exitWith(io, 1, "usage: dutch-data cache query <source> <sql>");
  const store = yield* CacheStore;
  const rows = yield* store.query(source, sql).pipe(Effect.catchTag("ToolInputError", (e) => exitWith(io, 1, `cache query failed: ${e.message}`)));
  io.out(line(formatResult(rows, "pretty")));
});

const CACHE_COMMANDS = new Map<string, Command>([
  ["stats", cacheStats],
  ["clear", cacheClear],
  ["query", cacheQuery],
]);

function cacheCommand(args: readonly string[], ctx: Ctx): Effect.Effect<void, CliExit, ToolServices> {
  const [sub = "stats", ...rest] = args;
  const command = CACHE_COMMANDS.get(sub);
  if (!command) return exitWith(ctx.io, 1, `unknown cache command "${sub}" (stats, clear, query)`);
  return command(rest, ctx);
}

const mcpCommand = Effect.fn("app.mcpCommand")(function* (_args: readonly string[], { config, list }: Ctx): Effect.fn.Return<void, never, ToolServices> {
  const platform = yield* Effect.promise(() => loadPlatform());
  yield* stdioProgram(config, list).pipe(Effect.provide(platform.stdio));
});

// The HTTP server (router, guards, the platform's HTTP stack) is imported only by `serve`: every other command, the
// stdio server above all, would pay its module evaluation at startup for nothing.
function serveCommand(_args: readonly string[], { config, io, list }: Ctx): Effect.Effect<void, CliExit, ToolServices> {
  return Effect.promise(() => import("./http/server.ts")).pipe(
    Effect.flatMap(({ runHttp }) => runHttp(config, list)),
    Effect.catchTags({
      ConfigError: (e) => configError(io, e),
      // already logged as one ERROR line
      ListenError: (_: ListenError) => Effect.fail(new CliExit({ code: 1 })),
    }),
  );
}

const SERVER_COMMANDS = new Map<string, Command>([
  ["mcp", mcpCommand],
  ["serve", serveCommand],
]);

/** Commands besides `<source> …`; a Map, so an argument like "constructor" is never mistaken for one. */
const COMMANDS = new Map<string, Command>([...SERVER_COMMANDS, ["cache", cacheCommand], ["map", mapCommand], ["sources", (args, ctx) => toolCommand(META_ID)(["sources", ...args], ctx)]]);

const VERSION_FLAGS = new Set(["--version", "-V"]);
const HELP_FLAGS = new Set(["--help", "-h", "help"]);

/** mcp/serve take only --toon or --json. */
function serverFormat(cmd: string, args: readonly string[], io: CliIO): Effect.Effect<OutputFormat | undefined, CliExit> {
  const parsed = parseFormatFlags(args);
  const usageLine = `usage: dutch-data ${cmd} [--toon|--json]`;
  if ("error" in parsed) return exitWith(io, 2, `${parsed.error}\n${usageLine}`);
  if (parsed.rest.length) return exitWith(io, 2, `unexpected argument "${parsed.rest[0]}"\n${usageLine}`);
  return Effect.succeed(parsed.format);
}

/** The servers keep running after a tool call, so background work can finish there; every other command exits. */
export function processModeOf(cmd: string): ProcessMode {
  return SERVER_COMMANDS.has(cmd) ? "server" : "cli";
}

/**
 * Config from env (with the --toon/--json override and the command's process mode); a bad value or an unknown id in
 * SOURCES exits with code 2.
 */
const startupConfig = Effect.fn("app.startupConfig")(
  function* (env: Record<string, string | undefined>, cmd: string, outputFormat: OutputFormat | undefined, ctx: Pick<Ctx, "io" | "list">) {
    const overrides = { processMode: processModeOf(cmd), hosted: cmd === "serve", ...(outputFormat ? { outputFormat } : {}) };
    const config = yield* Effect.service(AppConfig).pipe(Effect.provide(configFromEnv(env, overrides)));
    yield* checkSourceSelection(config, ctx.list);
    return config;
  },
  (effect, _env, _cmd, _outputFormat, ctx): Effect.Effect<Config, CliExit> => effect.pipe(Effect.catchTag("ConfigError", (e) => configError(ctx.io, e))),
);

/** Every service a tool may use, for this process's config. Scoped: cache handles close when the program ends. */
export function servicesLayer(config: Config): Layer.Layer<ToolServices> {
  const appConfig = configLayer(config);
  const store = cacheStoreLayer.pipe(Layer.provide(Layer.merge(appConfig, sqliteFilesLayer)));
  const cache = cacheLayer.pipe(Layer.provideMerge(store));
  const upstream = upstreamLayer.pipe(Layer.provideMerge(Layer.mergeAll(FetchHttpClient.layer, cache, breakerLayer)));
  const services = Layer.mergeAll(upstream, appConfig, sqliteFilesLayer, memoLayer, downloadsLayer, pdfTextLayer);
  // background work forks into this layer's scope: it ends with the program (SIGTERM/SIGINT interrupt it). Layered on
  // top, so its fibers are interrupted before the services below close (the cache store's handles above all)
  return backgroundLayer.pipe(Layer.provideMerge(services));
}

const command = Effect.fn("app.command")(function* (cmd: string, args: readonly string[], env: Record<string, string | undefined>, io: CliIO, list: readonly Source[]): Effect.fn.Return<void, CliExit> {
  const server = SERVER_COMMANDS.has(cmd);
  const outputFormat = server ? yield* serverFormat(cmd, args, io) : undefined;
  const config = yield* startupConfig(env, cmd, outputFormat, { io, list });
  // CLI runs stay quiet on stderr unless LOG_LEVEL asks otherwise
  const level: LogLevel = server || config.logLevelSet ? config.logLevel : "warn";
  const run = COMMANDS.get(cmd) ?? toolCommand(cmd);
  const program = registerLimits(list).pipe(Effect.andThen(run(server ? [] : args, { config, io, list })));
  return yield* program.pipe(Effect.provide(servicesLayer(config)), Effect.provide(loggerLayer(level)));
});

/** The files of every `--env-file` before `--`, and the arguments without them. */
function takeEnvFiles(argv: readonly string[]): { rest: string[]; files: string[] } | { error: string } {
  const rest: string[] = [];
  const files: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--") return { rest: [...rest, ...argv.slice(i)], files };
    // Node also looks for this flag, even after the script name: with a missing file it exits 9 with its own
    // `node: <file>: not found` before any of this runs (Bun leaves it to us)
    if (arg !== "--env-file" && !arg.startsWith("--env-file=")) {
      rest.push(arg);
      continue;
    }
    const file = arg === "--env-file" ? argv[++i] : arg.slice("--env-file=".length);
    if (!file || file.startsWith("--")) return { error: "--env-file needs a file name" };
    files.push(file);
  }
  return { rest, files };
}

function readEnvFile(path: string): Effect.Effect<Record<string, string>, ConfigError> {
  return Effect.suspend(() => {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (e) {
      // the code only: an error's own text is not ours to vouch for
      const code = (e as NodeJS.ErrnoException).code ?? "unknown error";
      return Effect.fail(new ConfigError({ message: `--env-file: cannot read ${path} (${code})` }));
    }
    const parsed = parseEnvFile(text);
    if ("line" in parsed) return Effect.fail(new ConfigError({ message: `--env-file: ${path}, line ${parsed.line}: expected NAME=value` }));
    return Effect.succeed(parsed.values);
  });
}

/**
 * `env` with the files' variables. A variable the environment has set wins, then the last file that names it; a key and
 * its DUTCH_DATA_ form are one variable in both. An empty value in a file fills nothing and clears nothing, so that it
 * cannot hide what `serve` must refuse (an unexpanded AUTH_TOKEN). For a key an unexpanded placeholder is empty too.
 */
const withEnvFiles = Effect.fn("app.withEnvFiles")(function* (env: Record<string, string | undefined>, files: readonly string[]) {
  const fromFiles: Record<string, string> = {};
  const keys: readonly (readonly string[])[] = SOURCE_ENV.map(keyForms);
  const keyNames = new Set(keys.flat());
  for (const path of files) {
    const values = Object.entries(yield* readEnvFile(path)).filter(([name, value]) => value.trim() !== "" && !(keyNames.has(name) && isUnset(value)));
    for (const forms of keys) if (values.some(([name]) => forms.includes(name))) for (const name of forms) delete fromFiles[name];
    Object.assign(fromFiles, Object.fromEntries(values));
  }
  for (const forms of keys) {
    if (forms.some((name) => !isUnset(env[name]))) for (const name of forms) delete fromFiles[name];
  }
  const out = { ...env };
  for (const [name, value] of Object.entries(fromFiles)) if (isUnset(env[name])) out[name] = value;
  return out;
});

/** A defect outside any tool: `fatal:` with its cause on stderr, exit 1. */
function fatal(io: CliIO, defect: unknown): Effect.Effect<never, CliExit> {
  return exitWith(io, 1, `fatal: ${Cause.pretty(Cause.die(defect))}`);
}

/**
 * The whole program for `argv` (without node and the script). Fails only with CliExit; interrupts stay interrupts.
 * `spawner` (main.ts only) starts the wetten index child; it gets the environment with the `--env-file` variables.
 */
export function cliMain(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  io: CliIO = processIO,
  list: readonly Source[] = sources,
  spawner?: (env: Record<string, string | undefined>) => Spawner,
): Effect.Effect<void, CliExit> {
  const taken = takeEnvFiles(argv);
  if ("error" in taken) return configError(io, new ConfigError({ message: taken.error }));
  const [cmd, ...args] = taken.rest;
  if (cmd !== undefined && VERSION_FLAGS.has(cmd)) return Effect.sync(() => io.out(`${VERSION}\n`));
  if (cmd === undefined || HELP_FLAGS.has(cmd)) return Effect.sync(() => io.out(line(helpText(list))));
  return withEnvFiles(env, taken.files).pipe(
    Effect.catchTag("ConfigError", (e) => configError(io, e)),
    Effect.flatMap((merged) => {
      const run = command(cmd, args, merged, io, list);
      return spawner ? Effect.provideService(run, SpawnChild, spawner(merged)) : run;
    }),
    Effect.catchDefect((d) => fatal(io, d)),
  );
}
