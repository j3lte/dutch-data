/**
 * Shared harness of the tk Effect tool tests: one session per test (one cache, one fake fetch), `mock(route)` in place
 * of the old `mockFetch` (swaps the route, starts a new call log, keeps the cache), tool calls decoded like the CLI.
 */
import { afterEach, beforeEach, expect } from "bun:test";
import { Effect, Schema } from "effect";
import { ToolInputError } from "../../../src/core/errors.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { runTool, type ToolOutcome } from "../../../src/core/runner.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { effectTools } from "../../../src/sources/tk/index.ts";
import { testSession, type FetchCall, type Route, type TestServices, type TestSession } from "../../support/effect.ts";

export const h: { session: TestSession; route: Route; calls: FetchCall[] } = {
  session: undefined as unknown as TestSession,
  route: () => undefined,
  calls: [],
};

/** A fresh session (no routes) before each test of the importing file. */
export function useSession(): void {
  beforeEach(() => {
    h.route = () => undefined;
    h.session = testSession({ route: (u, c) => h.route(u, c) });
    h.calls = h.session.world.calls;
  });
  afterEach(() => h.session.dispose());
}

/** Route the fake fetch through `r` from now on; the returned call log starts empty (the cache is kept). */
export function mock(r: Route): FetchCall[] {
  h.route = r;
  h.calls.length = 0;
  return h.calls;
}

export function tool(name: string): ToolDef {
  const t = effectTools.find((x) => x.name === name);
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

function callE(name: string, input: Record<string, unknown>): Effect.Effect<unknown, unknown, ToolServices> {
  const t = tool(name);
  const d = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(d, (i) => t.handler(i)).pipe(fastRetry);
}

export function call(name: string, input: Record<string, unknown> = {}): Promise<unknown> {
  return h.session.run(callE(name, input));
}

/** Run an effect in this test's session (fast retries). */
export function run<A, E>(effect: Effect.Effect<A, E, TestServices>): Promise<A> {
  return h.session.run(effect.pipe(fastRetry));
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
export function outcome(name: string, input: Record<string, unknown>): Promise<ToolOutcome> {
  return h.session.run(runTool(tool(name), input, { decode: true, deadline: false, format: "json" }).pipe(fastRetry));
}
