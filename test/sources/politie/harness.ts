/**
 * Shared test harness of the politie tool tests: one session per test (one cache, one fake fetch), a route that a
 * test may swap mid-way, tool calls decoded like the CLI and the MCP server do.
 */
import { afterEach, beforeEach, expect, setSystemTime } from "bun:test";
import { Effect, Schema } from "effect";
import { ToolInputError } from "../../../src/core/errors.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { runTool, type ToolOutcome } from "../../../src/core/runner.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { source } from "../../../src/sources/politie/index.ts";
import { FAKE_NOW, fakePolitie } from "../../fixtures/politie/fake.ts";
import { drive, testSession, type FetchCall, type Route, type TestSession } from "../../support/effect.ts";

export const h: { session: TestSession; route: Route; calls: FetchCall[] } = {
  session: undefined as unknown as TestSession,
  route: () => undefined,
  calls: [],
};

/** A fresh session, the full fake and the day of the fixtures (`FAKE_NOW`) before each test of the importing file. */
export function useSession(): void {
  beforeEach(() => {
    setSystemTime(new Date(FAKE_NOW));
    h.route = fakePolitie();
    h.session = testSession({ route: (u, c) => h.route(u, c), clock: "test" });
    h.calls = h.session.world.calls;
  });
  afterEach(async () => {
    setSystemTime();
    await h.session.dispose();
  });
}

/** Swap the fake mid-test; the call log starts over (the cache does not). */
export function useRoute(r: Route): void {
  h.route = r;
  h.calls.length = 0;
}

export function tool(name: string): ToolDef {
  const t = source.tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

/** Backoff of 1 ms: retries don't wait for real backoff. */
const fastRetry = Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 });

export function decodes(name: string, input: unknown): boolean {
  return Schema.decodeUnknownExit(tool(name).parameters as unknown as Schema.Decoder<unknown>)(input)._tag === "Success";
}

function callE(name: string, input: Record<string, unknown>): Effect.Effect<unknown, unknown, ToolServices> {
  const t = tool(name);
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => t.handler(i)).pipe(fastRetry);
}

export function call<T = Record<string, unknown>>(name: string, input: Record<string, unknown> = {}): Promise<T> {
  return h.session.run(drive(callE(name, input))) as Promise<T>;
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

/** The tool call as the MCP server runs it: decoded, the result or error as text. */
export function outcome(name: string, input: Record<string, unknown>): Promise<ToolOutcome> {
  return h.session.run(drive(runTool(tool(name), input, { decode: true, deadline: false, format: "json" }).pipe(fastRetry)));
}
