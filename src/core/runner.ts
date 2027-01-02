/**
 * The life of one tool call, shared by MCP (stdio, HTTP) and the CLI (spec "A tool call"):
 *
 * 0. Refuse an argument string (at any depth, or an object key) over its length cap (`arg-length.ts`): a
 *    `ToolInputError` naming the argument and the cap, before decoding or handling, on every path.
 * 1. Decode the input when asked (the CLI; McpServer decodes on its own and answers -32602). A failure is a
 *    `ToolInputError` listing each field and its reason.
 * 2. Give the call its own `StaleNotes`, so a stale fallback anywhere below is never silent.
 * 3. Run the handler, under `withDeadline` when asked (MCP: 60 s, or the tool's `deadlineSeconds`). The CLI has no
 *    deadline: the user is watching and Ctrl-C interrupts.
 * 4. Format the result (the tool's own `outputFormat` wins over `format`), plus one stale line per source.
 * 5. Any failure becomes `isError` with its client message; a defect becomes the generic message, logged with its
 *    cause and never sent to the client.
 */
import { Cause, Clock, Effect, Exit, Ref, Schema, SchemaIssue } from "effect";
import { formatResult, type Format } from "../format.ts";
import { StaleNotes, staleLine, type StaleNote } from "./cache/stale.ts";
import { withDeadline } from "./deadline.ts";
import { argLengthError } from "./arg-length.ts";
import { ExportsTable } from "./downloads.ts";
import { enumHints } from "./enum-hint.ts";
import { clientMessage, fromPure, ToolInputError } from "./errors.ts";
import { normalizeArgs, paramHints } from "./param-alias.ts";
import { commaLists, inputJsonSchema } from "./schema.ts";
import type { ToolDef, ToolServices } from "./tool.ts";

export interface ToolOutcome {
  text: string;
  stale: readonly string[];
  isError: boolean;
}

export interface RunOptions {
  /** Decode `input` with the tool's schema (CLI); false when the caller decoded it already (McpServer). */
  decode: boolean;
  /** Apply the tool's deadline (MCP); false in the CLI. */
  deadline: boolean;
  /** Result encoding: TOON or JSON (MCP), also pretty JSON or NDJSON (CLI). A tool's JSON override replaces TOON only. */
  format: Format;
}

const DEFAULT_DEADLINE_SECONDS = 60;

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

type PathSegment = PropertyKey | { readonly key: PropertyKey };

function pathText(path: ReadonlyArray<PathSegment> | undefined): string {
  if (!path || path.length === 0) return "input";
  return path.map((p) => String(typeof p === "object" ? p.key : p)).join(".");
}

/** A list argument with thousands of wrong items has one issue per item: that many tell the model nothing more. */
export const MAX_ISSUES = 20;

export function moreIssues(total: number): string {
  return `  … ${total - MAX_ISSUES} more issues`;
}

/** Hint lines for a failed decode: wrong enum values, then parameter names. Capped apart, so neither hides the other. */
export function inputHints(schema: unknown, input: unknown, lists?: ReadonlySet<string>): string[] {
  return [...enumHints(schema, input).slice(0, MAX_ISSUES), ...paramHints(schema, input, lists).slice(0, MAX_ISSUES)];
}

/**
 * `invalid input:` and one `  <field>: <reason>` line per issue, then a did-you-mean line per wrong enum value and
 * one line per unknown parameter; each of the three stops at `MAX_ISSUES`.
 */
function inputError(error: Schema.SchemaError, schema: unknown, input: unknown, lists: ReadonlySet<string>): ToolInputError {
  const lines = formatIssues(error.issue).issues.map((i) => `  ${pathText(i.path)}: ${i.message}`);
  if (lines.length > MAX_ISSUES) lines.splice(MAX_ISSUES, lines.length, moreIssues(lines.length));
  return new ToolInputError({ message: `invalid input:\n${[...lines, ...inputHints(schema, input, lists)].join("\n")}` });
}

/**
 * Aliases applied first (MCP does the same before its own decode), then a strict decode: an unknown key is an error
 * with a hint, not silently ignored. A tool without parameters (`{}`) takes any object, as on MCP.
 * The JSON Schema is built on every decode here: only the CLI decodes in the runner, once per process.
 */
function decodeInput(tool: ToolDef, input: unknown): Effect.Effect<unknown, ToolInputError> {
  const open = Object.keys(tool.parameters.fields).length === 0;
  const schema = inputJsonSchema(tool.parameters);
  const lists = commaLists(tool.parameters);
  const normalized = open ? input : normalizeArgs(schema, input, lists);
  const decoded = Schema.decodeUnknownEffect(tool.parameters)(normalized, { errors: "all", onExcessProperty: open ? "ignore" : "error" });
  // the helpers in schema.ts build schemas without decoding services
  return (decoded as Effect.Effect<unknown, Schema.SchemaError>).pipe(Effect.mapError((e) => inputError(e, schema, normalized, lists)));
}

/** The tool's own format (GeoJSON is always JSON) wins over TOON; the CLI's pretty JSON and NDJSON stay. */
function resultFormat(tool: ToolDef, format: Format): Format {
  return format === "toon" && tool.outputFormat ? tool.outputFormat : format;
}

function deadlineOf(tool: ToolDef, decoded: unknown): number {
  return tool.deadlineFor?.(decoded as never) ?? tool.deadlineSeconds ?? DEFAULT_DEADLINE_SECONDS;
}

/** Decode, handle (under the deadline when asked) and format; fails with the handler's errors or a defect. */
function execute(tool: ToolDef, input: unknown, o: RunOptions) {
  const tooLong = argLengthError(input, tool.argLimits);
  if (tooLong) return Effect.fail(tooLong);
  const handled = (o.decode ? decodeInput(tool, input) : Effect.succeed(input)).pipe(
    // the decoded input is the tool's own schema's Type
    Effect.flatMap((decoded) => {
      const run = tool.handler(decoded as never).pipe(Effect.provideService(ExportsTable, tool.exportsTable === true));
      return o.deadline ? run.pipe(withDeadline(tool.name, deadlineOf(tool, decoded))) : run;
    }),
  );
  // formatting refuses some values (nesting, size): an expected failure, not a defect
  return handled.pipe(Effect.flatMap((data) => fromPure(() => formatResult(data, resultFormat(tool, o.format)))));
}

/** One line per source: the oldest value it served decides the line. */
export function staleLines(notes: readonly StaleNote[], now: number): string[] {
  const oldest = new Map<string, StaleNote>();
  for (const note of notes) {
    const seen = oldest.get(note.source);
    if (!seen || note.fetchedAt < seen.fetchedAt) oldest.set(note.source, note);
  }
  return [...oldest.values()].map((note) => staleLine(note, now));
}

const failed = Effect.fn("core.failed")(function* (tool: ToolDef, cause: Cause.Cause<unknown>, now: number): Effect.fn.Return<ToolOutcome> {
  const { message, expected } = clientMessage(cause, now);
  if (expected) yield* Effect.logInfo("tool error").pipe(Effect.annotateLogs({ tool: tool.name, error: message }));
  else yield* Effect.logError("tool failed").pipe(Effect.annotateLogs({ tool: tool.name, error: Cause.pretty(cause) }));
  return { text: message, stale: [], isError: true };
});

/** Run one tool call to its outcome. Never fails: errors and defects become `isError` outcomes. */
export const runTool = Effect.fn("core.runTool")(function* (tool: ToolDef, input: unknown, o: RunOptions): Effect.fn.Return<ToolOutcome, never, ToolServices> {
  const started = yield* Clock.currentTimeMillis;
  const notes = yield* Ref.make<StaleNote[]>([]);
  const exit = yield* Effect.exit(Effect.suspend(() => execute(tool, input, o)).pipe(Effect.provideService(StaleNotes, notes)));
  const now = yield* Clock.currentTimeMillis;
  yield* Effect.logDebug("tool").pipe(Effect.annotateLogs({ tool: tool.name, ms: now - started }));
  // an interrupted call (client cancel, shutdown) stays interrupted: nobody waits for an outcome
  if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.interrupt;
  if (Exit.isFailure(exit)) return yield* failed(tool, exit.cause, now);
  return { text: exit.value, stale: staleLines(yield* Ref.get(notes), now), isError: false };
});
