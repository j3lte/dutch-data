/**
 * Shared by the dso tool tests: fake Omgevingswet APIs and PDOK over the saved replies, and a tool caller that checks
 * every request it saw: only GETs and `_zoek` searches, and each key to its own host.
 */
import { expect } from "bun:test";
import { Clock, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { uriOf } from "../../../src/sources/dso/data.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { tools } from "../../../src/sources/dso/tools.ts";
import { mergeObjects } from "../../../src/sources/dso/zoning.ts";
import { drive, json, runTest, testSession, world, type FetchCall, type Route } from "../../support/effect.ts";
import { fixture } from "./fixtures.ts";

export type Obj = Record<string, any>;

export const P_HOST = "service.omgevingswet.overheid.nl";
export const R_HOST = "ruimte.omgevingswet.overheid.nl";
export const KEY_P = "fake-presenteren-key-0000";
export const KEY_R = "fake-plannen-key-11111111";
export const BOTH = { DSO_API_KEY: KEY_P, DSO_PLANNEN_API_KEY: KEY_R };
export const ONLY_P = { DSO_API_KEY: KEY_P };
export const ONLY_R = { DSO_PLANNEN_API_KEY: KEY_R };

export const UTRECHT_PLAN = "/akn/nl/act/gm0344/2020/omgevingsplan";
/** A point outside the box of the Utrecht pons, and one inside it. */
export const OUTSIDE = "149000,411000";
export const INSIDE = "136000,456500";
export const ADDRESS = "Wolvenhoek 1, 's-Hertogenbosch";
/** The point of that address, which lies outside the Utrecht pons box. */
export const ADDRESS_RD = [149173.642, 410924.71] as const;

export const documents = (name = "documents-utrecht"): Obj => fixture(name) as Obj;
export const regelingen = (reply: Obj): Obj[] => reply._embedded.regelingen;
export const plans = (name = "plans-utrecht"): Obj[] => (fixture(name) as Obj)._embedded.plannen;
export const planList = (list: Obj[], next?: string) => ({ _embedded: { plannen: list }, _links: next ? { next: { href: next } } : {} });
export const documentList = (list: Obj[], totalPages = 1) => ({ _embedded: { regelingen: list }, page: { number: 1, size: 200, totalElements: list.length, totalPages } });
/** Every list of a planobjecten reply, empty: what a plan that is only a PDF gives. */
export const noObjects = (): unknown => fixture("objects-utrecht-pdf");

/** The documents reply with the box of its pons around `[x, y]`. */
export function ponsAround([x, y]: readonly [number, number], reply: Obj = documents()): Obj {
  for (const r of regelingen(reply)) {
    if (r._embedded?.pons) r._embedded.pons = { boundingBox: { minX: x - 500, minY: y - 500, maxX: x + 500, maxY: y + 500 } };
  }
  return reply;
}

/** The day of the saved replies: 24 December 2026, 07:00 in Amsterdam. The fixtures hold dates around it. */
export const NOW = Date.UTC(2026, 11, 24, 6);
export const TODAY = "geldigOp=2026-12-24&inWerkingOp=2026-12-24";

/** An effect run at `NOW` on the test clock. Inside `drive`, which first moves the clock to the real time. */
export const atNow = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.andThen(TestClock.setTime(NOW), effect);

export interface Request {
  url: URL;
  path: string;
  body: Obj | undefined;
}

/** Overrides: undefined falls through to the saved replies. */
export interface Fake {
  p?: (r: Request) => unknown;
  r?: (r: Request) => unknown;
  pdok?: (url: URL) => unknown;
}

const place = fixture("place-denbosch") as { adres: Obj; perceel: Obj };
export const pdokDocs = (...docs: Obj[]) => ({ response: { numFound: docs.length, docs } });

function pdok(u: URL): unknown {
  const fq = u.searchParams.get("fq") ?? "";
  if (fq.startsWith("type:perceel")) return pdokDocs(place.perceel);
  if (fq.startsWith("type:gemeente")) return pdokDocs({ weergavenaam: "Gemeente Utrecht", gemeentenaam: "Utrecht", gemeentecode: "0344", centroide_rd: "POINT(134000 455000)" });
  return pdokDocs(place.adres);
}

/** The 404 of the API itself for an id it does not have. */
export const notFound = (): Response => Response.json({ detail: "kan niet gevonden worden", status: 404, title: "Resource niet gevonden" }, { status: 404 });

function regeling(path: string): unknown {
  const uri = decodeURIComponent(path.split("/")[2] ?? "");
  return regelingen(documents()).find((r) => uriOf(r.identificatie) === uri) ?? notFound();
}

function presenteren({ path }: Request): unknown {
  if (path === "/regelingen/_zoek") return documents();
  if (path === "/ontwerpregelingen/_zoek") return fixture("drafts-utrecht");
  if (path.endsWith("/regeltekstannotaties/_zoek")) return fixture("annotations-utrecht");
  if (path.endsWith("/documentstructuur")) return fixture("structure-utrecht");
  return regeling(path);
}

function objects({ body }: Request): unknown {
  if (body?._geo.intersects) return fixture("objects-denbosch-any");
  return fixture(body?._geo.contains.type === "Point" ? "objects-denbosch-address" : "objects-denbosch-all");
}

/** The ids the pons of Utrecht has replaced, the TAM plan among them: that one is never replaced. */
export const REPLACED = ["NL.IMRO.0344.BPSTADSKANTOVTERM-0601", "NL.IMRO.03440000VIGBPH11-", "NL.IMRO.0344.BPTAMWARMBEURSGEB-VA01"];

function plannen(r: Request): unknown {
  if (r.path === "/plannen/_zoek") {
    const all = plans();
    return planList(r.url.searchParams.has("ponsOmgevingsplan") ? all.filter((p) => REPLACED.includes(p.id)) : all);
  }
  if (r.path.endsWith("/planobjecten/_zoek")) return objects(r);
  if (r.path.endsWith("/teksten")) return fixture(`texts-actualisering-${r.url.searchParams.get("page") ?? "1"}`);
  const id = decodeURIComponent(r.path.split("/")[2] ?? "");
  return plans().find((p) => p.id === id) ?? new Response("", { status: 404 });
}

const BASES: Record<string, string> = { [P_HOST]: "/publiek/omgevingsdocumenten/api/presenteren/v8", [R_HOST]: "/ruimtelijke-plannen/api/opvragen/v4" };

export function route(fake: Fake = {}): Route {
  return async (url: URL, call: FetchCall) => {
    if (url.hostname === "api.pdok.nl") {
      const own = fake.pdok?.(url);
      return own instanceof Response ? own : json(own ?? pdok(url));
    }
    const base = BASES[url.hostname];
    if (base === undefined) return undefined;
    const request = { url, path: url.pathname.slice(base.length), body: call.body ? (JSON.parse(call.body) as Obj) : undefined };
    const [override, saved] = url.hostname === P_HOST ? [fake.p, presenteren] : [fake.r, plannen];
    const own = await override?.(request);
    const reply = own ?? saved(request);
    return reply instanceof Response ? reply : json(reply);
  };
}

/** Only GET and `_zoek` POST leave the client, and each key only goes to its own host. */
export function checkWire(calls: readonly FetchCall[] = world().calls): void {
  for (const call of calls) {
    const url = new URL(call.url);
    expect(["GET", "POST"]).toContain(call.method);
    if (call.method === "POST") expect(url.pathname).toEndWith("/_zoek");
    const expected = url.hostname === P_HOST ? KEY_P : url.hostname === R_HOST ? KEY_R : undefined;
    expect(call.headers["x-api-key"]).toBe(expected as string);
  }
}

export function tool(name: string): ToolDef {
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

export async function call(name: string, input: Obj, fake: Fake = {}, env: Record<string, string> = BOTH): Promise<Obj> {
  const out = await runTest(drive(atNow(callE(name, input))), { route: route(fake), env, clock: "test" });
  checkWire();
  checkNotes(out);
  return out;
}

export interface Failure {
  _tag: string;
  message: string;
  hint?: string;
  status?: number;
}

export async function fails(name: string, input: Obj, fake: Fake = {}, env: Record<string, string> = BOTH): Promise<Failure> {
  const out = await runTest(Effect.flip(drive(atNow(callE(name, input)))), { route: route(fake), env, clock: "test" });
  checkWire();
  return out as Failure;
}

export function session(fake: Fake = {}, env: Record<string, string> = BOTH) {
  const s = testSession({ route: route(fake), env, clock: "test" });
  let started = false;
  return {
    /** The first call starts at `NOW`, unless the test has set the clock itself. */
    call: async (name: string, input: Obj) => {
      if (!started) await s.run(TestClock.setTime(NOW));
      started = true;
      // `drive` moves a clock that lags behind the real one: set it back inside
      const time = await s.run(Clock.currentTimeMillis);
      return s.run(drive(Effect.andThen(TestClock.setTime(time), callE(name, input))));
    },
    world: s.world,
    run: s.run,
    at: (ms: number) => {
      started = true;
      return s.run(TestClock.setTime(ms));
    },
    dispose: () => {
      checkWire(s.world.calls);
      return s.dispose();
    },
  };
}

/** The requests to one API, as `METHOD path?query`. */
export function requests(host: string): string[] {
  return world()
    .calls.map((c) => [c.method, new URL(c.url)] as const)
    .filter(([, u]) => u.hostname === host)
    .map(([method, u]) => `${method} ${u.pathname.slice((BASES[host] ?? "").length)}${u.search}`);
}

export const notes = (out: Obj): string => (out.let_op as string[]).join("\n");

/** Every artikel number that the saved planobjecten give. */
export function objectsArtikelen(): string[] {
  const places = ["denbosch", "groningen", "hellevoetsluis", "lelystad"];
  const replies = places.flatMap((p) => ["any", "all", "address"].map((n) => fixture(`objects-${p}-${n}`)));
  const zonings = [...replies, fixture("objects-eindhoven-tam")].map((any) => mergeObjects({ any }));
  return [...new Set(zonings.flatMap((z) => [...z.bestemmingen, ...z.aanduidingen].flatMap((o) => o.artikel ?? [])))];
}

/** Every note line is a sentence: it does not start with a small letter and it ends with a stop. */
function checkNotes(out: Obj): void {
  const lines: string[] = [...(out.let_op ?? []), ...(out.plannen ?? []).flatMap((p: Obj) => p.opmerking ?? [])];
  for (const line of lines) expect(line).toMatch(/^[^a-z][\s\S]*[.!?]$/);
}
