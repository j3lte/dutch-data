/** Calls a roo tool against the fake register, on the test seed and a TestClock. */
import { Effect, Schema } from "effect";
import type { ToolDef } from "../../../src/core/tool.ts";
import { RooSeed } from "../../../src/sources/roo/seed.ts";
import type { Seed } from "../../../src/sources/roo/seed-format.ts";
import { TEST_SEED } from "../../fixtures/roo/seed.ts";
import { testSession, type Route, type TestSession } from "../../support/effect.ts";
import { NOW, onDay, route } from "./fake.ts";

export type Row = Record<string, unknown>;
export type Out = Record<string, unknown> & {
  codes: Row;
  organisaties: Row[];
  wijzigingen: Row[];
  opmerkingen?: string[];
  domeinen: Row[];
  classificaties: Row[];
  regelingen: Row[];
};

export interface On {
  route?: Route | undefined;
  seed?: Seed | undefined;
  /** The moment of the call. */
  now?: number | undefined;
}

let session: TestSession | undefined;

export async function reset(): Promise<void> {
  await session?.dispose();
  session = undefined;
}

export function open(r: Route = route): TestSession {
  session ??= testSession({ route: r, clock: "test" });
  return session;
}

export function decode(tool: ToolDef, input: unknown): never {
  return Schema.decodeUnknownSync(tool.parameters as unknown as Schema.Codec<unknown>)(input) as never;
}

function run<A>(effect: Effect.Effect<A, never, never>, on: On): Promise<A> {
  return open(on.route).run(onDay(effect, on.now ?? NOW).pipe(Effect.provideService(RooSeed, on.seed ?? TEST_SEED)));
}

export function call(tool: ToolDef, input: unknown, on: On = {}): Promise<Out> {
  return run(tool.handler(decode(tool, input)) as Effect.Effect<Out, never, never>, on);
}

export async function fails(tool: ToolDef, input: unknown, on: On = {}): Promise<string> {
  const flipped = Effect.flip(tool.handler(decode(tool, input))) as unknown as Effect.Effect<{ _tag: string; message: string; hint?: string }, never, never>;
  const error = await run(flipped, on);
  return `${error._tag}: ${error.message} ${error.hint ?? ""}`;
}

export function paths(): string[] {
  return open().world.calls.map((c) => decodeURIComponent(new URL(c.url).pathname + new URL(c.url).search).replace("/v1/", "").replaceAll("https://identifier.overheid.nl/tooi/id/", ""));
}

export function notes(out: Out): string {
  return (out.opmerkingen ?? []).join(" ");
}

export function row(out: Out, code: string): Row | undefined {
  return out.organisaties.find((o) => o.code === code);
}
