/**
 * Shared harness of the tk Effect tool tests: one session per test (one cache, one fake fetch) on the TestClock, every
 * call driven (throttle waits and backoff take no real time), `mock(route)` in place of the old `mockFetch` (swaps the
 * route, starts a new call log, keeps the cache), tool calls decoded like the CLI.
 */
import { afterEach, beforeEach, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { Effect, Schema } from "effect";
import { checkUrl, parseMetadata } from "../../../scripts/tk-v5-fields.ts";
import { ToolInputError } from "../../../src/core/errors.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { runTool, type ToolOutcome } from "../../../src/core/runner.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { makePdfTextLayer, type PdfTextOptions } from "../../../src/sources/tk/files.ts";
import { source } from "../../../src/sources/tk/index.ts";
import { drive, testSession, type FetchCall, type Route, type TestServices, type TestSession } from "../../support/effect.ts";

export const h: { session: TestSession; route: Route; calls: FetchCall[] } = {
  session: undefined as unknown as TestSession,
  route: () => undefined,
  calls: [],
};

const V5_SCHEMA = parseMetadata(readFileSync(new URL("fixtures/v5-metadata.xml", import.meta.url), "utf8"));
const ODATA_BASE = "https://gegevensmagazijn.tweedekamer.nl/OData/";
/** Whatever version the source talks, the names are checked against v5: v4 URLs fail until the source is renamed. */
const VERSION_BASE = /^https:\/\/gegevensmagazijn\.tweedekamer\.nl\/OData\/(?:v4\/2\.0|v5)/;
const V5_BASE = `${ODATA_BASE}v5`;
let allowBadNames = false;

/** Opt out of the v5 name guard for this test, which sends a bad name on purpose (an HTTP 400 test, a raw passthrough). */
export function allowNonV5Names(): void {
  allowBadNames = true;
}

/** Fail when a recorded call to the TK OData API uses a name missing from the v5 schema. */
function assertV5Names(calls: readonly FetchCall[]): void {
  if (allowBadNames) return;
  const problems = new Set<string>();
  for (const c of calls) {
    if (!c.url.startsWith(ODATA_BASE)) continue;
    for (const p of checkUrl(c.url.replace(VERSION_BASE, V5_BASE), V5_SCHEMA, V5_BASE)) problems.add(p);
  }
  if (problems.size) throw new Error(`TK OData call uses names missing from the v5 schema:\n  ${[...problems].join("\n  ")}`);
}

/** A fresh session (no routes) before each test of the importing file. */
export function useSession(): void {
  beforeEach(() => {
    allowBadNames = false;
    h.route = () => undefined;
    h.session = testSession({ route: (u, c) => h.route(u, c), clock: "test" });
    h.calls = h.session.world.calls;
  });
  afterEach(async () => {
    try {
      assertV5Names(h.calls);
    } finally {
      await h.session.dispose();
    }
  });
}

/** Route the fake fetch through `r` from now on; the returned call log starts empty (the cache is kept). */
export function mock(r: Route): FetchCall[] {
  assertV5Names(h.calls);
  h.route = r;
  h.calls.length = 0;
  return h.calls;
}

export function tool(name: string): ToolDef {
  const t = source.tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

/** Backoff of 1 ms: retries don't wait for real backoff. */
export const fastRetry = Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 });

export function decodes(name: string, input: unknown): boolean {
  return Schema.decodeUnknownExit(tool(name).parameters as unknown as Schema.Decoder<unknown>)(input)._tag === "Success";
}

/** The decoded input (defaults applied, trimmed). */
export function decoded(name: string, input: unknown): Record<string, unknown> {
  return Schema.decodeUnknownSync(tool(name).parameters as unknown as Schema.Decoder<Record<string, unknown>>)(input);
}

/** `pdf`: this call's PDF readers (forced probe, a fake pdf.js, a short time limit) instead of the session's. */
function withPdf<A, E, R>(effect: Effect.Effect<A, E, R>, pdf: PdfTextOptions | undefined): Effect.Effect<A, E, R> {
  return pdf ? (effect.pipe(Effect.provide(makePdfTextLayer(pdf))) as Effect.Effect<A, E, R>) : effect;
}

function callE(name: string, input: Record<string, unknown>, pdf?: PdfTextOptions): Effect.Effect<unknown, unknown, ToolServices> {
  const t = tool(name);
  const d = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return withPdf(Effect.flatMap(d, (i) => t.handler(i)), pdf).pipe(fastRetry);
}

export function call(name: string, input: Record<string, unknown> = {}, pdf?: PdfTextOptions): Promise<unknown> {
  return h.session.run(drive(callE(name, input, pdf)));
}

/** Run an effect in this test's session, on the TestClock, driven (fast retries). */
export function run<A, E>(effect: Effect.Effect<A, E, TestServices>): Promise<A> {
  return h.session.run(drive(effect.pipe(fastRetry)));
}

export async function inputError(name: string, input: Record<string, unknown>): Promise<ToolInputError> {
  try {
    await call(name, input);
  } catch (e) {
    expect(e).toBeInstanceOf(ToolInputError);
    return e as ToolInputError;
  }
  throw new Error("expected a ToolInputError");
}

/** The tool call as the CLI runs it: decoded, the result or error as text. */
export function outcome(name: string, input: Record<string, unknown>, pdf?: PdfTextOptions): Promise<ToolOutcome> {
  return h.session.run(drive(withPdf(runTool(tool(name), input, { decode: true, deadline: false, format: "json" }), pdf).pipe(fastRetry)));
}
