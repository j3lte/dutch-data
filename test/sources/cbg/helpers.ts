/**
 * Shared by the cbg tests. The fixture is 35 rows cut from the register file of 2026-12-09 (its quirks kept). The
 * reader refuses a file with far fewer rows than the register has, so the fake pads it with rows of a holder no test
 * asks for.
 */
import { readFileSync } from "node:fs";
import { Effect, Schema } from "effect";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { MIN_ROWS } from "../../../src/sources/cbg/file.ts";
import { tools } from "../../../src/sources/cbg/tools.ts";
import { drive, runTest, testSession, text, type Route } from "../../support/effect.ts";

export type Obj = Record<string, unknown>;

export const FIXTURE = readFileSync(new URL("../../fixtures/cbg/metadata.csv", import.meta.url), "utf8");
export const HEADER = FIXTURE.slice(0, FIXTURE.indexOf("\n")).split("|");

/** One row of the file from its filled columns. */
export function row(values: Record<string, string>): string {
  return HEADER.map((h) => values[h] ?? "").join("|");
}

function filler(i: number): string {
  return row({
    REGISTRATIENUMMER: String(900_000 + i),
    SOORT: "RVG ",
    PRODUCTNAAM: `Zzvuller ${900_000 + i}`,
    INSCHRIJVINGSDATUM: "1990/01/01",
    HANDELSVERGUNNINGHOUDER: "Zzvuller B.V.",
    AFLEVERSTATUS: "Uitsluitend recept",
    WERKZAMESTOFFEN: "ZZVULSTOF",
    HULPSTOFFEN: "GEEN HULPSTOFFEN",
    PRODUCTDETAIL_LINK: `https://www.geneesmiddeleninformatiebank.nl/nl/rvg${900_000 + i}`,
  });
}

const PADDING = Array.from({ length: MIN_ROWS }, (_, i) => filler(i)).join("\n");

/** The fixture, rows of `extra` added, padded to a believable size. */
export function file(extra: readonly string[] = []): string {
  return `${FIXTURE}${extra.map((l) => `${l}\n`).join("")}${PADDING}\n`;
}

export const BODY = file();
export const ROWS = FIXTURE.trimEnd().split("\n").length - 1;

export interface Fake {
  body?: string;
  /** "": no ETag. */
  etag?: string;
  modified?: string;
  /** The connection is lost halfway through the body. */
  breaks?: boolean;
  /** Answer 500. */
  down?: boolean;
}

/** Half of `body`, then an error. */
function broken(body: string): ReadableStream<Uint8Array> {
  let sent = false;
  return new ReadableStream({
    pull(controller) {
      if (sent) return controller.error(new Error("connection reset"));
      sent = true;
      controller.enqueue(new TextEncoder().encode(body.slice(0, body.length / 2)));
    },
  });
}

/** The file server: an ETag, a Last-Modified and 304 for a matching If-None-Match. Mutate `fake` between calls. */
export function route(fake: Fake = {}): Route {
  return (url, call) => {
    if (url.href !== "https://www.geneesmiddeleninformatiebank.nl/metadata.csv") return undefined;
    if (fake.down) return text("down", 500);
    const etag = fake.etag ?? '"a-1"';
    const headers = { ...(etag ? { etag } : {}), "last-modified": fake.modified ?? "Wed, 09 Dec 2026 05:44:55 GMT", "content-type": "application/octet-stream" };
    if (etag && call.headers["if-none-match"] === etag) return new Response(null, { status: 304, headers });
    return new Response(fake.breaks ? broken(fake.body ?? BODY) : (fake.body ?? BODY), { headers });
  };
}

function tool(name: string): ToolDef {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(name);
  return t;
}

/** Decode like the CLI, then run the handler. */
export function callE(name: string, input: Obj): Effect.Effect<Obj, unknown, ToolServices> {
  const t = tool(name);
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => t.handler(i) as Effect.Effect<Obj, unknown, ToolServices>);
}

export function call(name: string, input: Obj, fake: Fake = {}): Promise<Obj> {
  return runTest(drive(callE(name, input)), { route: route(fake), clock: "test" });
}

export function fails(name: string, input: Obj, fake: Fake = {}): Promise<{ message: string; hint?: string; _tag: string }> {
  return runTest(Effect.flip(drive(callE(name, input))), { route: route(fake), clock: "test" }) as Promise<{ message: string; hint?: string; _tag: string }>;
}

/** Many calls over one world: the file is read once. */
export function shared(fake: Fake = {}) {
  const s = testSession({ route: route(fake) });
  return {
    world: s.world,
    call: (name: string, input: Obj) => s.run(callE(name, input)),
    fails: (name: string, input: Obj) => s.run(Effect.flip(callE(name, input))) as Promise<{ message: string; hint?: string; _tag: string }>,
    run: s.run,
    dispose: s.dispose,
  };
}
