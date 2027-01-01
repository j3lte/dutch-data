// Offline tool tests for wetten_search, wetten_text and wetten_raw: index vs live search and their notes, version
// resolution per peildatum (live SRU, index fallback), the toestand download and its storage, reference edge cases.
// Every call runs in CLI process mode with the SpawnChild recorder, so no test ever starts a real index child.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Cause, Clock, Effect, Exit, Fiber, Ref, Schema } from "effect";
import { McpProtocol, McpTest } from "effect/ai";
import { TestClock } from "effect/testing";
import { BUDGETS } from "../../../scripts/tool-size.ts";
import { toolRegistrations } from "../../../src/app/mcp/toolkit.ts";
import { Background } from "../../../src/core/background.ts";
import { AppConfig } from "../../../src/core/config.ts";
import { withDeadline } from "../../../src/core/deadline.ts";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { inputJsonSchema } from "../../../src/core/schema.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { addDays, amsterdamIso, dayAt } from "../../../src/lib/dates.ts";
import { StaleNotes, type StaleNote } from "../../../src/core/cache/stale.ts";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { indexDb } from "../../../src/sources/wetten/index-db.ts";
import { parseJci } from "../../../src/sources/wetten/refs.ts";
import { sruUrl } from "../../../src/sources/wetten/sru.ts";
import { source } from "../../../src/sources/wetten/index.ts";
import { SpawnChild } from "../../../src/sources/wetten/spawn.ts";
import type { BwbVersion } from "../../../src/sources/wetten/types.ts";
import { drive, type Route, runDriven, runTest, type TestOptions, text, world } from "../../support/effect.ts";
import { holds, type Latch, latch, until } from "../../support/latch.ts";

function fixture(name: string): string {
  return readFileSync(new URL(`../../fixtures/wetten/${name}`, import.meta.url), "utf8");
}

const TOESTAND = fixture("toestand-small.xml");
const HTML = fixture("not-toestand.html");
const SRU_AWB = fixture("sru-awb.xml");
const REPO = "https://repository.officiele-overheidspublicaties.nl/bwb";
const AWB = "BWBR0005537";
/**
 * Today as the code under test sees it. The driven TestClock runs ahead of the wall clock, so `Date.now()` could be a
 * day behind around midnight: read the clock of the run (`todayE`), or the day `callE` saw at its start (`today()`).
 */
const todayE = Effect.map(Clock.currentTimeMillis, dayAt);
let callDay = dayAt(Date.now());
function today(): string {
  return callDay;
}
const PAST = "2020-01-01";

const byName = new Map(source.tools.map((t) => [t.name, t]));

function tool(name: string): ToolDef {
  const t = byName.get(name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

interface Spawned {
  command: string;
  args: readonly string[];
}

let spawned: Spawned[] = [];

function recordSpawn(command: string, args: readonly string[]): Effect.Effect<boolean> {
  return Effect.sync(() => (spawned.push({ command, args }), true));
}

/** Decode like the CLI, then run the handler, with the spawn recorder in place. Results probed loosely (test `any`). */
function callE(name: string, input: Record<string, unknown> = {}): Effect.Effect<any, unknown, ToolServices> {
  const t = tool(name);
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  const run = Effect.flatMap(decoded, (i) => t.handler(i)).pipe(Effect.provideService(SpawnChild, recordSpawn));
  return Effect.flatMap(todayE, (day) => ((callDay = day), run));
}

function call(name: string, input: Record<string, unknown>, o: TestOptions = {}): Promise<any> {
  spawned = [];
  return runDriven(callE(name, input), { route: routes(), ...o });
}

async function failure(name: string, input: Record<string, unknown>, o: TestOptions = {}): Promise<unknown> {
  spawned = [];
  return runDriven(Effect.flip(callE(name, input)), { route: routes(), ...o });
}

// ---------- fake upstreams ----------

interface Rec {
  id: string;
  titel: string;
  vanaf: string;
  xml: string;
  /** zichtperiode start; default `vanaf`. */
  zicht?: string;
}

const AWB_NOW: Rec = { id: AWB, titel: "Algemene wet bestuursrecht", vanaf: "2026-12-11", xml: `${REPO}/${AWB}/2026-12-11_0/xml/${AWB}_2026-12-11_0.xml` };
const AWB_2019: Rec = { id: AWB, titel: "Algemene wet bestuursrecht", vanaf: "2019-07-01", xml: `${REPO}/${AWB}/2019-07-01_0/xml/${AWB}_2019-07-01_0.xml` };
// a retroactive correction: the same geldigheidsperiode as AWB_NOW, seen from later
const AWB_CORRECTED: Rec = { ...AWB_NOW, zicht: "2026-12-20", xml: `${REPO}/${AWB}/2026-12-11_1/xml/${AWB}_2026-12-11_1.xml` };
/** The `&z=&g=` of a link to a version seen from its own start. */
function dated(day: string): string {
  return `&z=${day}&g=${day}`;
}
const BW6 = "BWBR0005289";
const BW6_NOW: Rec = { id: BW6, titel: "Burgerlijk Wetboek Boek 6", vanaf: "2026-01-01", xml: `${REPO}/${BW6}/2026-01-01_0/xml/${BW6}_2026-01-01_0.xml` };
// BW boeken number their artikelen without the boek: "Artikel 162" in boek 6 is cited as 6:162
const BW6_XML = `<?xml version="1.0"?><toestand bwb-id="${BW6}"><wetgeving><citeertitel>Burgerlijk Wetboek Boek 6</citeertitel>
  <artikel bwb-ng-variabel-deel="/Boek6/Titeldeel3/Afdeling1/Artikel162" label="Artikel 162" inwerking="1992-01-01" status="goed"><kop><label>Artikel</label><nr>162</nr></kop>
  <lid><lidnr>1</lidnr><al>Hij die jegens een ander een onrechtmatige daad pleegt, is verplicht de schade te vergoeden.</al></lid>
  <lid><lidnr>2</lidnr><al>Als onrechtmatige daad worden aangemerkt ...</al></lid></artikel></wetgeving></toestand>`;
const WVW: Rec = { id: "BWBR0006622", titel: "Wegenverkeerswet 1994", vanaf: "2026-07-01", xml: `${REPO}/BWBR0006622/2026-07-01_0/xml/BWBR0006622_2026-07-01_0.xml` };
const OW: Rec[] = [
  { id: "BWBR0001848", titel: "Onteigeningswet", vanaf: "2024-01-01", xml: `${REPO}/BWBR0001848/2024-01-01_0/xml/BWBR0001848_2024-01-01_0.xml` },
  { id: "BWBR0037885", titel: "Omgevingswet", vanaf: "2026-01-01", xml: `${REPO}/BWBR0037885/2026-01-01_0/xml/BWBR0037885_2026-01-01_0.xml` },
];

function record(r: Rec): string {
  return `<record><recordData><gzd><originalData><overheidbwb:meta><owmskern>
    <dcterms:identifier>${r.id}</dcterms:identifier><dcterms:title>${r.titel}</dcterms:title><dcterms:type>wet</dcterms:type>
    <dcterms:modified>2026-12-18</dcterms:modified></owmskern><bwbipm>
    <overheidbwb:rechtsgebied>Bestuursrecht</overheidbwb:rechtsgebied>
    <overheidbwb:geldigheidsperiode_startdatum>${r.vanaf}</overheidbwb:geldigheidsperiode_startdatum>
    <overheidbwb:geldigheidsperiode_einddatum>9999-12-31</overheidbwb:geldigheidsperiode_einddatum>
    <overheidbwb:zichtperiode_startdatum>${r.zicht ?? r.vanaf}</overheidbwb:zichtperiode_startdatum></bwbipm>
    </overheidbwb:meta></originalData><enrichedData><overheidbwb:locatie_toestand>${r.xml}</overheidbwb:locatie_toestand></enrichedData></gzd></recordData></record>`;
}

function sru(recs: readonly Rec[]): string {
  return `<?xml version="1.0"?><searchRetrieveResponse><numberOfRecords>${recs.length}</numberOfRecords><records>${recs.map(record).join("")}</records></searchRetrieveResponse>`;
}

interface RouteOptions {
  /** Body of every repository download (default the Awb toestand). */
  repo?: string;
  /** The SRU fails (HTTP 503) for queries containing this text. */
  sruDown?: string;
}

function sruRoute(u: URL, o: RouteOptions): Response | undefined {
  const q = u.searchParams.get("query") ?? "";
  if (o.sruDown !== undefined && q.includes(o.sruDown)) return text("Service Unavailable", 503);
  if (q.includes(`dcterms.identifier="${BW6}"`)) return text(sru([BW6_NOW]));
  if (q.includes(`dcterms.identifier="${AWB}"`)) return text(sru(q.includes(`geldigheidsdatum=${PAST}`) ? [AWB_2019] : [AWB_NOW]));
  if (q.includes('overheidbwb.afkorting="Ow"')) return text(sru(OW));
  if (q.includes('overheidbwb.afkorting="Wvw"')) return text(sru([WVW]));
  if (q.toLowerCase().includes('overheidbwb.titel all "algemene wet bestuursrecht"')) return text(SRU_AWB);
  if (q.includes("overheidbwb.titel all") || q.includes("overheidbwb.afkorting")) return text(sru([]));
  if (q === "bad index=1") return text(`<searchRetrieveResponse><diagnostics><diagnostic><message>Unsupported index</message><details>bad</details></diagnostic></diagnostics></searchRetrieveResponse>`);
  // the background build's pages (server mode) and raw queries
  return text(sru([AWB_NOW]));
}

function routes(o: RouteOptions = {}): Route {
  return (u) => {
    if (u.hostname === "zoekservice.overheid.nl") return sruRoute(u, o);
    if (u.hostname === "repository.officiele-overheidspublicaties.nl") return text(o.repo ?? (u.pathname.includes(BW6) ? BW6_XML : TOESTAND), 200, "application/xml");
    return undefined;
  };
}

function repoCalls(): number {
  return world().calls.filter((c) => c.url.startsWith(REPO)).length;
}

function sruQueries(): string[] {
  return world()
    .calls.filter((c) => c.url.startsWith("https://zoekservice.overheid.nl/"))
    .map((c) => new URL(c.url).searchParams.get("query") ?? "");
}

function version(id: string, titel: string, extra: Partial<BwbVersion> = {}): BwbVersion {
  return {
    bwbId: id,
    titel,
    type: "wet",
    rechtsgebied: ["Bestuursrecht"],
    overheidsdomein: [],
    geldigVanaf: "2020-01-01",
    geldigTot: null,
    zichtVanaf: "2020-01-01",
    toestandUri: "",
    xmlUrl: `${REPO}/${id}/2020-01-01_0/xml/${id}_2020-01-01_0.xml`,
    modified: "2026-12-01",
    ...extra,
  };
}

/** A switched, fresh index generation (built now: no catch-up due) holding `vs`. */
const seed = Effect.fn("test.wetten.seed")(function* (vs: readonly BwbVersion[]) {
  const db = yield* indexDb();
  const gen = yield* db.beginGeneration();
  yield* db.upsertVersions(gen, vs);
  yield* db.switchGeneration(gen, { builtAt: Date.now(), coverageFrom: yield* todayE });
  return db;
});

// ---------- registry ----------

describe("registry", () => {
  test("three tools, read-only, every field described, raw passthrough", () => {
    expect(source.tools.map((t) => t.name)).toEqual(["wetten_search", "wetten_text", "wetten_raw"]);
    for (const t of source.tools) {
      expect(t.readOnly).toBe(true);
      const props = (inputJsonSchema(t.parameters).properties ?? {}) as Record<string, { description?: string }>;
      expect(Object.keys(props).sort()).toEqual(Object.keys(t.parameters.fields).sort());
      for (const [k, v] of Object.entries(props)) expect({ k, d: v.description?.length ?? 0 }).not.toMatchObject({ d: 0 });
      for (const p of t.positional ?? []) expect(Object.keys(t.parameters.fields)).toContain(p);
    }
    expect(tool("wetten_raw").raw).toBe(true);
    expect(tool("wetten_raw").argLimits).toEqual({ query: 4000 });
    expect(tool("wetten_text").positional).toEqual(["wet", "artikel"]);
    expect(source).toMatchObject({ id: "wetten", defaultTtlSeconds: 86_400, cacheMaxMb: 50 });
  });

  test("schemas accept the documented examples and refuse impossible dates", () => {
    function decode(name: string, input: unknown): unknown {
      return Schema.decodeUnknownSync(tool(name).parameters as unknown as Schema.Decoder<unknown>)(input);
    }
    expect(decode("wetten_search", { query: "kinderopvang" })).toMatchObject({ max: 10 });
    expect(() => decode("wetten_search", { query: "zorg", type: "wet", rechtsgebied: "Bestuursrecht", peildatum: "2015-01-01", max: 50 })).not.toThrow();
    expect(() => decode("wetten_search", { query: "a" })).toThrow();
    expect(() => decode("wetten_search", { query: "zorg", max: 51 })).toThrow();
    expect(decode("wetten_text", { wet: "Awb", artikel: "3:4" })).toMatchObject({ chars: 4000 });
    expect(() => decode("wetten_text", { wet: "BW boek 6", artikel: "6:162 lid 2 sub b", peildatum: "2024-01-01", chars: 20000 })).not.toThrow();
    expect(() => decode("wetten_text", { wet: "Awb", chars: 20001 })).toThrow();
    expect(() => decode("wetten_text", { wet: "Awb", peildatum: "2026-02-30" })).toThrow();
    expect(() => decode("wetten_search", { query: "zorg", peildatum: "18-12-2026" })).toThrow();
    expect(() => decode("wetten_raw", { query: "dcterms.identifier=BWBR0005537", max: 100 })).not.toThrow();
    expect(() => decode("wetten_raw", { query: "dcterms.identifier=BWBR0005537", max: 101 })).toThrow();
  });

  test("deadlines: wetten_text 180 s (toestand downloads), the others the default 60 s", () => {
    expect(tool("wetten_text").deadlineSeconds).toBe(180);
    expect(tool("wetten_search").deadlineSeconds ?? 60).toBe(60);
    expect(tool("wetten_raw").deadlineSeconds ?? 60).toBe(60);
  });

  test("tools/list bytes through the real McpServer stay within the wetten budget", async () => {
    const bytes = await runDriven(
      Effect.gen(function* () {
        const config = yield* AppConfig;
        const client = yield* McpTest.makeClient(toolRegistrations(config, [source]), { protocols: [McpProtocol.v2025_11_25] });
        const { tools } = yield* client.listTools();
        expect(tools.map((t) => t.name)).toEqual(source.tools.map((t) => t.name));
        return tools.reduce((n, t) => n + new TextEncoder().encode(JSON.stringify(t)).length, 0);
      }),
    );
    expect(bytes).toBeLessThanOrEqual(BUDGETS.wetten as number);
  });
});

// ---------- wetten_search ----------

describe("wetten_search", () => {
  test("from a ready index: ranked rows, no SRU request, no note about building", async () => {
    spawned = [];
    const out = await runDriven(
      Effect.gen(function* () {
        yield* seed([version(AWB, "Algemene wet bestuursrecht", { afkorting: "Awb" }), version("BWBR0008120", "Derde tranche Algemene wet bestuursrecht")]);
        return yield* callE("wetten_search", { query: "algemene wet bestuursrecht" });
      }),
      { route: routes() },
    );
    expect(sruQueries()).toEqual([]);
    expect(out.regelingen[0]).toMatchObject({ bwb_id: AWB, titel: "Algemene wet bestuursrecht", afkorting: "Awb", type: "wet", url: `https://wetten.overheid.nl/jci1.3:c:${AWB}${dated("2020-01-01")}` });
    expect(out.regelingen).toHaveLength(2);
    expect(out.let ?? []).toEqual([]);
    expect(spawned).toEqual([]);
  });

  test("a fixed alias (Awb) comes first, from the index or live, even without an afkorting in the records", async () => {
    spawned = [];
    const indexed = await runDriven(
      Effect.gen(function* () {
        yield* seed([version("BWBR0011459", "Regeling model legitimatiebewijs toezichthouders Awb"), version(AWB, "Algemene wet bestuursrecht")]);
        return yield* callE("wetten_search", { query: "Awb" });
      }),
      { route: routes() },
    );
    expect(indexed.regelingen.map((r: { bwb_id: string }) => r.bwb_id)).toEqual([AWB, "BWBR0011459"]);
    const live = await call("wetten_search", { query: "Awb" }, { env: { WETTEN_INDEX: "off" } });
    expect(live.regelingen[0].bwb_id).toBe(AWB);
  });

  test("an afkorting (Wvw) with the index ready: one cached live afkorting lookup, its hit first", async () => {
    spawned = [];
    const out = await runDriven(
      Effect.gen(function* () {
        yield* seed([version("BWBR0009999", "Regeling vrijstellingen Wvw"), version("BWBR0006622", "Wegenverkeerswet 1994")]);
        const first = yield* callE("wetten_search", { query: "Wvw" });
        const second = yield* callE("wetten_search", { query: "Wvw" });
        // a word that is a title in the index needs no afkorting lookup
        const exact = yield* callE("wetten_search", { query: "Wegenverkeerswet 1994" });
        return { first, second, exact };
      }),
      { route: routes() },
    );
    expect(out.first.regelingen.map((r: { bwb_id: string }) => r.bwb_id)).toEqual(["BWBR0006622", "BWBR0009999"]);
    expect(out.second.regelingen).toEqual(out.first.regelingen);
    expect(sruQueries()).toEqual(['overheidbwb.afkorting="Wvw" and overheidbwb.geldigheidsdatum=' + today()]);
    expect(out.first.let ?? []).toEqual([]);
  });

  test("the afkorting lookup failing leaves the index rows standing", async () => {
    spawned = [];
    const out = await runTest(
      Effect.gen(function* () {
        yield* seed([version("BWBR0009999", "Regeling vrijstellingen Wvw")]);
        return yield* drive(callE("wetten_search", { query: "Wvw" }));
      }),
      { route: routes({ sruDown: "afkorting" }), clock: "test" },
    );
    expect(out.regelingen.map((r: { bwb_id: string }) => r.bwb_id)).toEqual(["BWBR0009999"]);
  });

  test("two versions of one regeling valid on one day still give max rows", async () => {
    spawned = [];
    const out = await runDriven(
      Effect.gen(function* () {
        const day = yield* todayE;
        yield* seed([
          version("BWBR0000001", "Wet een", { geldigVanaf: "2020-01-01", geldigTot: day }),
          version("BWBR0000001", "Wet een", { geldigVanaf: day, xmlUrl: `${REPO}/BWBR0000001/${day}_0/xml/x.xml` }),
          version("BWBR0000002", "Wet twee"),
          version("BWBR0000003", "Wet drie"),
        ]);
        return yield* callE("wetten_search", { query: "wet", max: 2 });
      }),
      { route: routes() },
    );
    expect(out.regelingen).toHaveLength(2);
    expect(new Set(out.regelingen.map((r: { bwb_id: string }) => r.bwb_id)).size).toBe(2);
    // the link is fixed to a version: it must be the one that started last, not the one it replaced
    const een = out.regelingen.find((r: { bwb_id: string }) => r.bwb_id === "BWBR0000001");
    expect(een.geldig_vanaf).toBe(out.peildatum);
    expect(een.url).toEndWith(`&g=${out.peildatum}`);
  });

  test("no index yet (CLI): starts the child once, answers live and says so", async () => {
    const out = await call("wetten_search", { query: "Algemene wet bestuursrecht" });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.args.slice(1)).toEqual(["wetten", "index", "--quiet"]);
    expect(sruQueries()[0]).toContain('overheidbwb.titel all "Algemene wet bestuursrecht"');
    expect(out.regelingen.map((r: { bwb_id: string }) => r.bwb_id)).toEqual([AWB, "BWBR0008120"]);
    expect(out.let.join(" ")).toContain("opgebouwd");
    expect(out.let.join(" ")).toContain("live");
  });

  test("a peildatum before the index coverage searches live, with a date in the url", async () => {
    spawned = [];
    const out = await runDriven(
      Effect.gen(function* () {
        yield* seed([version(AWB, "Algemene wet bestuursrecht")]);
        return yield* callE("wetten_search", { query: "algemene wet bestuursrecht", peildatum: "2015-01-01" });
      }),
      { route: routes() },
    );
    expect(sruQueries()[0]).toContain("overheidbwb.geldigheidsdatum=2015-01-01");
    // the link names the version found, not the date asked
    expect(out.regelingen[0].url).toBe(`https://wetten.overheid.nl/jci1.3:c:${AWB}${dated(out.regelingen[0].geldig_vanaf)}`);
    expect(out.let.join(" ")).toContain("buiten");
  });

  test("in_tekst only comes from laws read before, with the note that it covers only those", async () => {
    spawned = [];
    const out = await runDriven(
      Effect.gen(function* () {
        yield* seed([version(AWB, "Algemene wet bestuursrecht")]);
        const before = yield* callE("wetten_search", { query: "belangen" });
        yield* callE("wetten_text", { wet: AWB, artikel: "3:4" });
        const after = yield* callE("wetten_search", { query: "belangen" });
        return { before, after };
      }),
      { route: routes() },
    );
    expect(out.before.in_tekst ?? []).toEqual([]);
    expect(out.after.in_tekst.length).toBeGreaterThan(0);
    expect(out.after.in_tekst[0]).toMatchObject({ bwb_id: AWB, url: expect.stringContaining(`jci1.3:c:${AWB}&artikel=`) });
    expect(out.after.let.join(" ")).toContain("eerder gelezen");
  });

  const STORED = `https://wetten.overheid.nl/jci1.3:c:${AWB}&artikel=3:4`;
  const unconfirmed = [{ versie: "2026-12-11_0", url: `${STORED}${dated("2026-12-11")}` }];
  const NOT_CONFIRMED = "niet bevestigd";
  const NO_Z = "zonder &z=";

  function linksOf(out: { in_tekst?: { url: string; versie?: string }[] }): { url: string; versie?: string }[] {
    return (out.in_tekst ?? []).map((h) => ({ url: h.url, ...(h.versie ? { versie: h.versie } : {}) }));
  }

  function notesOf(out: { let?: string[] }): string {
    return (out.let ?? []).join(" ");
  }

  test.each([
    ["the index confirms the stored version: its link, no versie", { geldigVanaf: "2026-12-11", zichtVanaf: "2026-12-11", xmlUrl: AWB_NOW.xml }, [{ url: `${STORED}${dated("2026-12-11")}` }]],
    ["the index is older than the stored version: its id, and a link to it", { geldigVanaf: "2020-01-01" }, unconfirmed],
    ["the index has the same start under another file: not confirmed, and not that file's date", { geldigVanaf: "2026-12-11", zichtVanaf: "2026-12-20" }, unconfirmed],
    ["the index knows a newer version: no hit from the old one", { geldigVanaf: "2026-12-15" }, []],
    ["the index knows a later correction of it: no hit from the old one", { geldigVanaf: "2026-12-11", xmlUrl: AWB_CORRECTED.xml }, []],
  ])("in_tekst, %s", async (_name, indexed, rows) => {
    spawned = [];
    const out = await runDriven(
      Effect.gen(function* () {
        yield* callE("wetten_text", { wet: AWB, artikel: "3:4" });
        yield* seed([version(AWB, "Algemene wet bestuursrecht", indexed)]);
        return yield* callE("wetten_search", { query: "belangen" });
      }),
      { route: routes() },
    );
    expect(linksOf(out)).toEqual(rows);
    expect(notesOf(out).includes(NOT_CONFIRMED)).toBe(rows === unconfirmed);
    expect(notesOf(out)).not.toContain(NO_Z);
  });

  /** The SRU knows the Awb only as `rec`. */
  function awbAs(rec: Rec): Route {
    const up = routes();
    return (u, c) => ((u.searchParams.get("query") ?? "").startsWith("dcterms.identifier=") ? text(sru([rec])) : up(u, c));
  }

  interface Situation {
    name: string;
    env?: Record<string, string>;
    /** Runs before the law is read. */
    before?: "lease";
    /** What the index holds by the time of the search. */
    indexed?: "older" | "same";
    children: number;
    building?: boolean;
  }

  const SITUATIONS: Situation[] = [
    { name: "the index is off", env: { WETTEN_INDEX: "off" }, children: 0 },
    { name: "the index is being built by the child just started", children: 1, building: true },
    { name: "another process is building the index", before: "lease", children: 0, building: true },
    { name: "the index lacks that version", indexed: "older", children: 1 },
    { name: "the index confirms it", indexed: "same", children: 1 },
  ];

  const VERSIONS = [
    { versie: "2026-12-11_0", rec: AWB_NOW, zicht: "2026-12-11" },
    { versie: "2026-12-11_1", rec: AWB_CORRECTED, zicht: "2026-12-20" },
  ];

  test.each(VERSIONS.flatMap((v) => SITUATIONS.map((s) => [v.versie, s.name, v, s] as const)))(
    "in_tekst of %s, %s: the hit's url is the one wetten_text gave",
    async (versie, _name, { rec, zicht }, s) => {
      spawned = [];
      const out = await runDriven(
        Effect.gen(function* () {
          if (s.before) yield* (yield* indexDb()).takeLease("other", 600_000);
          const read = yield* callE("wetten_text", { wet: AWB, artikel: "3:4" });
          const indexed = s.indexed === "same" ? { geldigVanaf: "2026-12-11", zichtVanaf: zicht, xmlUrl: rec.xml } : { geldigVanaf: "2020-01-01" };
          if (s.indexed) yield* seed([version(AWB, "Algemene wet bestuursrecht", indexed)]);
          return { read, found: yield* callE("wetten_search", { query: "belangen" }) };
        }),
        { route: awbAs(rec), ...(s.env ? { env: s.env } : {}) },
      );
      const url = `${STORED}&z=${zicht}&g=2026-12-11`;
      const confirmed = s.indexed === "same";
      expect(out.read.versie).toBe(versie);
      expect(out.read.artikelen[0].url).toBe(url);
      expect(linksOf(out.found)).toEqual([confirmed ? { url } : { url, versie }]);
      expect(spawned).toHaveLength(s.children);
      expect(notesOf(out.found).includes("opgebouwd")).toBe(s.building === true);
      expect(notesOf(out.found).includes(NOT_CONFIRMED)).toBe(!confirmed);
      expect(notesOf(out.found)).not.toContain(NO_Z);
    },
  );

  // older versions stored no seen date: only the first version of a start date is seen from that start for certain
  test.each([
    ["2026-12-11_0", AWB_NOW.xml, `${STORED}${dated("2026-12-11")}`, false],
    ["2026-12-11_1", AWB_CORRECTED.xml, `${STORED}&g=2026-12-11`, true],
  ])("in_tekst of %s stored without a seen date", async (versie, xmlUrl, url, noted) => {
    spawned = [];
    const out = await runDriven(
      Effect.gen(function* () {
        const law = version(AWB, "Algemene wet bestuursrecht", { geldigVanaf: "2026-12-11", zichtVanaf: "", xmlUrl });
        yield* (yield* indexDb()).putLaw(law, {
          artikelen: [{ nr: "3:4", label: "Artikel 3:4", pad: "", inBijlage: false, status: "geldend", leden: [], tekst: "belangen" }],
        });
        return yield* callE("wetten_search", { query: "belangen" });
      }),
      { route: routes(), env: { WETTEN_INDEX: "off" } },
    );
    expect(linksOf(out)).toEqual([{ url, versie }]);
    expect(notesOf(out)).toContain(NOT_CONFIRMED);
    expect(notesOf(out).includes(NO_Z)).toBe(noted);
    expect(notesOf(out).includes("nieuwste correctie")).toBe(noted);
  });

  test("CACHE_DISABLED: live only, said in the result, no child", async () => {
    const out = await call("wetten_search", { query: "Algemene wet bestuursrecht" }, { env: { CACHE_DISABLED: "true" } });
    expect(spawned).toEqual([]);
    expect(out.regelingen[0].bwb_id).toBe(AWB);
    expect(out.let.join(" ")).toContain("CACHE_DISABLED");
  });

  test("SRU down and no index: isError-worthy UpstreamError", async () => {
    spawned = [];
    const err = await runTest(Effect.flip(drive(callE("wetten_search", { query: "Algemene wet bestuursrecht" }))), {
      route: routes({ sruDown: "titel" }),
      env: { WETTEN_INDEX: "off" },
      clock: "test",
    });
    expect(err).toBeInstanceOf(UpstreamError);
  });
});

// ---------- wetten_text ----------

describe("index state", () => {
  test("one tool call reads the index state once, in search and in text", async () => {
    spawned = [];
    const r = await runDriven(
      Effect.gen(function* () {
        const db = yield* seed([version(AWB, "Algemene wet bestuursrecht")]);
        let reads = 0;
        const state = db.state;
        db.state = () => (reads++, state());
        const counted = Effect.fn("test.counted")(function* (name: string, input: Record<string, unknown>) {
          reads = 0;
          yield* callE(name, input);
          return reads;
        });
        const out = { search: yield* counted("wetten_search", { query: "algemene wet bestuursrecht" }), text: yield* counted("wetten_text", { wet: "Awb", zoekterm: "belangen" }) };
        db.state = state;
        return out;
      }),
      { route: routes() },
    );
    expect(r).toEqual({ search: 1, text: 1 });
  });
});

describe("wetten_text", () => {
  test("Awb 3:4 today: one artikel with regeling fields and a JCI url of that version", async () => {
    const out = await call("wetten_text", { wet: "Awb", artikel: "3:4" });
    expect(out).toMatchObject({ bwb_id: AWB, regeling: "Algemene wet bestuursrecht", type: "wet", peildatum: today(), versie_geldig_vanaf: "2026-12-11", xml_url: AWB_NOW.xml });
    expect(out.versie_geldig_tot).toBeNull();
    expect(out.artikelen).toHaveLength(1);
    expect(out.artikelen[0]).toMatchObject({ artikel: "3:4", pad: "Hoofdstuk 3 › Afdeling 3.2", status: "geldend", in_werking_sinds: "1994-01-01", gewijzigd_bij: "Stb.1994-1" });
    expect(out.artikelen[0].url).toBe(`https://wetten.overheid.nl/jci1.3:c:${AWB}&artikel=3:4${dated("2026-12-11")}`);
    expect(out.versie).toBe("2026-12-11_0");
    expect(out.artikelen[0].tekst).toContain("belangen");
    // the version comes from one live SRU request by identifier and date
    expect(sruQueries()).toEqual([`dcterms.identifier="${AWB}" and overheidbwb.geldigheidsdatum=${today()}`]);
  });

  test("a past peildatum: that version's xml, and its dates in the url", async () => {
    const out = await call("wetten_text", { wet: AWB, artikel: "3:4", peildatum: PAST });
    expect(out.versie_geldig_vanaf).toBe("2019-07-01");
    expect(out.xml_url).toBe(AWB_2019.xml);
    expect(world().calls.some((c) => c.url === AWB_2019.xml)).toBe(true);
    expect(out.artikelen[0].url).toBe(`https://wetten.overheid.nl/jci1.3:c:${AWB}&artikel=3:4${dated("2019-07-01")}`);
  });

  test("the second read of a version comes from wetten-index.db: no repository request", async () => {
    spawned = [];
    const out = await runDriven(
      Effect.gen(function* () {
        const first = yield* callE("wetten_text", { wet: "Awb", artikel: "3:4" });
        const afterFirst = repoCalls();
        const second = yield* callE("wetten_text", { wet: "Awb", artikel: "1:1" });
        return { first, second, afterFirst, afterSecond: repoCalls() };
      }),
      { route: routes() },
    );
    expect(out.afterFirst).toBe(1);
    expect(out.afterSecond).toBe(1);
    expect(out.second.artikelen[0].artikel).toBe("1:1");
  });

  test("artikel status follows the clock: an inwerking of tomorrow is in force after Amsterdam midnight, from the stored row", async () => {
    spawned = [];
    // the first Amsterdam midnight after now: step by hour, then minute, second and ms, each time back to the last
    // instant of the old day
    const start = Date.now();
    let midnight = start;
    for (const step of [3_600_000, 60_000, 1000, 1]) {
      while (dayAt(midnight + step) === dayAt(start)) midnight += step;
    }
    midnight += 1;
    const xml = TOESTAND.replace('inwerking="2026-06-04"', `inwerking="${dayAt(midnight)}"`);
    const out = await runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(midnight - 1000);
        const read = () => drive(callE("wetten_text", { wet: AWB, artikel: "9:36" }));
        const before = yield* read();
        const afterFirst = repoCalls();
        const explicit = (peildatum: string) => drive(callE("wetten_text", { wet: AWB, artikel: "9:36", peildatum }));
        const dayBefore = yield* explicit(addDays(dayAt(midnight), -1));
        const onDay = yield* explicit(dayAt(midnight));
        yield* TestClock.adjust(1000);
        const after = yield* read();
        return { before, after, dayBefore, onDay, refetched: repoCalls() - afterFirst };
      }),
      { route: routes({ repo: xml }), clock: "test" },
    );
    expect(out.before.artikelen[0].status).toBe("nog niet in werking");
    expect(out.after.artikelen[0].status).toBe("geldend");
    expect(out.dayBefore.artikelen[0].status).toBe("nog niet in werking");
    expect(out.onDay.artikelen[0].status).toBe("geldend");
    expect(out.refetched).toBe(0);
  });

  test.each([
    ["BW", "6:162 lid 2"],
    ["BW boek 6", "6:162 lid 2"],
    ["BW boek 6", "162 lid 2"],
    [`jci1.31:c:${BW6}&artikel=6:162&lid=2`, undefined],
  ])("BW boek 6 cited as 6:162: %p %p reads its Artikel 162", async (wet, artikel) => {
    const out = await call("wetten_text", { wet, ...(artikel ? { artikel } : {}) });
    expect(out).toMatchObject({ bwb_id: BW6, regeling: "Burgerlijk Wetboek Boek 6" });
    expect(out.artikelen[0]).toMatchObject({ artikel: "162", url: `https://wetten.overheid.nl/jci1.3:c:${BW6}&artikel=162${dated("2026-01-01")}` });
    expect(out.artikelen[0].tekst).toContain("onrechtmatige daad worden");
  });

  test("ambiguous Ow: candidates, no text", async () => {
    const out = await call("wetten_text", { wet: "Ow", artikel: "1" });
    expect(out.kandidaten.map((k: { bwb_id: string }) => k.bwb_id).sort()).toEqual(["BWBR0001848", "BWBR0037885"]);
    expect(out.artikelen).toBeUndefined();
    expect(repoCalls()).toBe(0);
  });

  test("3.4 in the Awb: input error that suggests 3:4, never converted", async () => {
    const err = await failure("wetten_text", { wet: "Awb", artikel: "3.4" });
    expect(err).toBeInstanceOf(ToolInputError);
    expect(`${(err as ToolInputError).message} ${(err as ToolInputError).hint}`.toLowerCase()).toContain("bedoel je '3:4'");
  });

  test("a missing artikel: no rows, suggestions of nearby numbers", async () => {
    const out = await call("wetten_text", { wet: "Awb", artikel: "3:5" });
    expect(out.artikelen).toEqual([]);
    expect(out.suggesties).toContain("3:4");
    expect(out.let.join(" ")).toContain("3:5");
  });

  test("a 200 HTML body from the repository: UpstreamError, nothing stored", async () => {
    spawned = [];
    const out = await runDriven(
      Effect.gen(function* () {
        const err = yield* Effect.flip(callE("wetten_text", { wet: "Awb", artikel: "3:4" }));
        const stored = yield* (yield* indexDb()).getLaw(AWB, AWB_NOW.xml);
        return { err, stored };
      }),
      { route: routes({ repo: HTML }) },
    );
    expect(out.err).toBeInstanceOf(UpstreamError);
    expect((out.err as UpstreamError).message).toContain("geen BWB-toestand");
    expect(out.stored).toBeUndefined();
  });

  /** Five reads of one law at once, its download held until all of them have looked for a stored copy. */
  const fiveAtOnce = Effect.fn("test.wetten.fiveAtOnce")(function* (gate: Latch, interruptFirst: boolean) {
    const read = callE("wetten_text", { wet: "Awb", artikel: "3:4" });
    const fibers = yield* Effect.forEach([1, 2, 3, 4, 5], () => Effect.forkChild(Effect.exit(read)));
    yield* until(() => gate.started() >= 1, "the download");
    yield* holds(() => true, "the other reads catching up");
    if (interruptFirst) yield* Fiber.interrupt(fibers[0]!);
    gate.open();
    return yield* Effect.forEach(interruptFirst ? fibers.slice(1) : fibers, (f) => Effect.flatten(Fiber.join(f)));
  });

  function gatedRepo(o: RouteOptions = {}): Latch {
    return latch(routes(o), (u) => u.hostname === "repository.officiele-overheidspublicaties.nl");
  }

  test("parallel reads of a law not stored yet share one download; interrupting one leaves the rest", async () => {
    const gate = gatedRepo();
    const outs = await runDriven(fiveAtOnce(gate, true), { route: gate.route });
    expect(outs).toHaveLength(4);
    for (const out of outs) expect((out as { artikelen: { artikel: string }[] }).artikelen[0]?.artikel).toBe("3:4");
    expect(repoCalls()).toBe(1);
  });

  test("a download cut by the deadline of the read that started it: downloaded again for a waiting read with time left", async () => {
    const base = routes();
    // the first download never answers, the second only once the hurried read is done
    let release = () => {};
    const released = new Promise<void>((r) => (release = r));
    const route: Route = (u, ctx) => {
      if (u.hostname !== "repository.officiele-overheidspublicaties.nl") return base(u, ctx);
      return repoCalls() === 1 ? new Promise<Response>(() => {}) : released.then(() => base(u, ctx) as Response);
    };
    const read = (seconds: number) => callE("wetten_text", { wet: "Awb", artikel: "3:4" }).pipe(withDeadline("t", seconds));
    const out = await runDriven(
      Effect.gen(function* () {
        const hurried = yield* Effect.forkChild(Effect.exit(read(20)));
        yield* until(() => repoCalls() === 1, "the download");
        const patient = yield* Effect.forkChild(Effect.exit(read(170)));
        const cut = yield* Fiber.join(hurried);
        release();
        return { hurried: cut, patient: yield* Effect.flatten(Fiber.join(patient)) };
      }),
      { route },
    );
    // a clean deadline error within its own time, not the hard stop
    const reason = Exit.isFailure(out.hurried) ? out.hurried.cause.reasons.find(Cause.isFailReason) : undefined;
    expect(reason?.error).toMatchObject({ _tag: "UpstreamError", reason: "deadline" });
    expect((out.patient as { artikelen: { artikel: string }[] }).artikelen[0]?.artikel).toBe("3:4");
    expect(repoCalls()).toBe(2);
  });

  test("a failed shared download fails every waiter and is not kept", async () => {
    const gate = gatedRepo({ repo: HTML });
    const errors = await runDriven(
      Effect.gen(function* () {
        const first = yield* Effect.flip(fiveAtOnce(gate, false));
        const again = yield* Effect.flip(callE("wetten_text", { wet: "Awb", artikel: "3:4" }));
        return [first, again];
      }),
      { route: gate.route },
    );
    for (const e of errors) expect(e).toBeInstanceOf(UpstreamError);
    expect(repoCalls()).toBe(2);
  });

  test("a Juriconnect id from rechtspraak verwijzingen opens the artikel", async () => {
    const out = await call("wetten_text", { wet: `jci1.31:c:${AWB}&artikel=3:4` });
    expect(out.artikelen[0].artikel).toBe("3:4");
  });

  test("a Juriconnect id with &g= reads the version of that date when no peildatum is given", async () => {
    expect(parseJci(`jci1.31:c:${AWB}&artikel=3:4&g=${PAST}`)).toEqual({ bwbId: AWB, ref: { artikel: "3:4" }, peildatum: PAST });
    expect(parseJci(`jci1.31:c:${AWB}&g=2026-02-30`)).toEqual({ bwbId: AWB, ongeldig: ["g=2026-02-30"] });
    const out = await call("wetten_text", { wet: `jci1.31:c:${AWB}&artikel=3:4&g=${PAST}` });
    expect(out).toMatchObject({ peildatum: PAST, versie_geldig_vanaf: "2019-07-01" });
    const given = await call("wetten_text", { wet: `jci1.31:c:${AWB}&artikel=3:4&g=${PAST}`, peildatum: "2026-12-11" });
    expect(given.peildatum).toBe("2026-12-11");
  });

  test("a stored law's artikel is read as one row: the same answer as the first read, no whole-law read", async () => {
    spawned = [];
    const r = await runDriven(
      Effect.gen(function* () {
        const first = yield* callE("wetten_text", { wet: "Awb", artikel: "3:4" });
        const db = yield* indexDb();
        const reads: string[] = [];
        const getLaw = db.getLaw;
        db.getLaw = (...a) => (reads.push("getLaw"), getLaw(...a));
        const second = yield* callE("wetten_text", { wet: "Awb", artikel: "3:4 lid 1" });
        const again = yield* callE("wetten_text", { wet: "Awb", artikel: "3:4" });
        const missing = yield* callE("wetten_text", { wet: "Awb", artikel: "3:5" });
        db.getLaw = getLaw;
        return { first, second, again, missing, reads };
      }),
      { route: routes() },
    );
    expect(r.again).toEqual(r.first);
    expect(r.second.artikelen[0].artikel).toBe("3:4");
    // only the artikel that is not stored reads (and suggests from) the whole law
    expect(r.reads).toEqual(["getLaw"]);
    expect(r.missing.suggesties).toContain("3:4");
  });

  test("artikel and zoekterm together: artikel wins, said in a note", async () => {
    const out = await call("wetten_text", { wet: "Awb", artikel: "3:4", zoekterm: "bestuursorgaan" });
    expect(out.artikelen.map((a: { artikel: string }) => a.artikel)).toEqual(["3:4"]);
    expect(out.let.join(" ")).toContain("zoekterm genegeerd");
  });

  test("the version request is cached 6 h, also when wetten_search's alias lookup made it first", async () => {
    spawned = [];
    const rows = await runDriven(
      Effect.gen(function* () {
        const key = `version:${sruUrl(`dcterms.identifier="${AWB}" and overheidbwb.geldigheidsdatum=${yield* todayE}`, 1, 20)}`;
        const store = yield* CacheStore;
        yield* callE("wetten_search", { query: "Awb" });
        const afterSearch = yield* store.get("wetten", key);
        yield* callE("wetten_text", { wet: "Awb", artikel: "3:4" });
        return { afterSearch, afterText: yield* store.get("wetten", key) };
      }),
      { route: routes(), env: { WETTEN_INDEX: "off" } },
    );
    expect(rows.afterSearch).toBeDefined();
    // one request, shared: the text read is served the entry the search made
    expect(rows.afterText?.fetchedAt).toBe(rows.afterSearch?.fetchedAt);
    expect(sruQueries().filter((q) => q.startsWith("dcterms.identifier="))).toHaveLength(1);
    for (const r of [rows.afterSearch, rows.afterText]) expect((r?.freshUntil ?? 0) - (r?.fetchedAt ?? 0)).toBe(6 * 3600 * 1000);
  });

  test("an impossible peildatum is an input error", async () => {
    const err = await failure("wetten_text", { wet: "Awb", peildatum: "2026-02-30" });
    expect(String(err)).toContain("calendar");
  });

  test("CACHE_DISABLED: read live, said in the result, nothing stored", async () => {
    const out = await call("wetten_text", { wet: "Awb", artikel: "3:4" }, { env: { CACHE_DISABLED: "true" } });
    expect(out.artikelen[0].artikel).toBe("3:4");
    expect(out.let.join(" ")).toContain("CACHE_DISABLED");
    expect(spawned).toEqual([]);
  });

  test("zoekterm: artikelen of that law containing every word", async () => {
    const out = await call("wetten_text", { wet: "Awb", zoekterm: "weegt belangen" });
    expect(out.artikelen.map((a: { artikel: string }) => a.artikel)).toEqual(["3:4"]);
  });

  test("neither artikel nor zoekterm: table of contents and the start of the text", async () => {
    const out = await call("wetten_text", { wet: "Awb", chars: 200 });
    expect(out.inhoud.map((r: { artikel: string }) => r.artikel)).toEqual(["1:1", "3:4", "3:30", "9:36", "Bijlage 2 artikel 1", "Bijlage"]);
    expect(out.artikelen_totaal).toBe(5);
    expect(out.begin.length).toBeLessThanOrEqual(200);
  });

  test("version not verifiable live: falls back to the index version with a note", async () => {
    spawned = [];
    const out = await runTest(
      Effect.gen(function* () {
        yield* seed([version(AWB, "Algemene wet bestuursrecht", { geldigVanaf: "2026-12-11", xmlUrl: AWB_NOW.xml })]);
        return yield* drive(callE("wetten_text", { wet: AWB, artikel: "3:4" }));
      }),
      { route: routes({ sruDown: "dcterms.identifier" }), clock: "test" },
    );
    expect(out.xml_url).toBe(AWB_NOW.xml);
    expect(out.artikelen[0].artikel).toBe("3:4");
    expect(out.let.join(" ")).toContain("niet live");
  });
});

// ---------- wetten_raw ----------

describe("wetten_raw", () => {
  test("passes CQL through and parses the records", async () => {
    const out = await call("wetten_raw", { query: `dcterms.identifier=${AWB}`, max: 5 });
    const u = new URL(world().calls[0]?.url ?? "");
    expect(u.searchParams.get("query")).toBe(`dcterms.identifier=${AWB}`);
    expect(u.searchParams.get("maximumRecords")).toBe("5");
    expect(out).toMatchObject({ totaal: 1 });
    expect(out.records[0]).toMatchObject({ bwb_id: AWB, xml_url: AWB_NOW.xml });
  });

  test("an SRU diagnostic is an input error naming the searchable indexes", async () => {
    const err = await failure("wetten_raw", { query: "bad index=1" });
    expect(err).toBeInstanceOf(ToolInputError);
    expect((err as ToolInputError).hint).toContain("overheidbwb.titel");
  });
});

// ---------- MCP, server mode ----------

describe("MCP server mode", () => {
  test("a wetten tool call forks the index build via Background instead of spawning a child", async () => {
    spawned = [];
    const out = await runDriven(
      Effect.gen(function* () {
        const config = yield* AppConfig;
        const client = yield* McpTest.makeClient(toolRegistrations(config, [source]), { protocols: [McpProtocol.v2025_11_25] });
        const res = yield* client.callTool({ name: "wetten_search", arguments: { query: "Algemene wet bestuursrecht" } });
        const bg = yield* Background;
        for (let i = 0; i < 500 && (yield* bg.running("wetten-index")); i++) yield* Effect.sleep(10);
        return res;
      }).pipe(Effect.provideService(SpawnChild, recordSpawn)),
      { route: routes(), processMode: "server" },
    );
    expect(out.isError ?? false).toBe(false);
    expect(world().forks).toContainEqual({ key: "wetten-index", started: true });
    expect(spawned).toEqual([]);
  });
});

// ---------- a peildatum after today ----------

describe("a peildatum after today", () => {
  const LATER = "2099-01-01";

  test("wetten_text: a note says this is today's text, and the link does not claim the date", async () => {
    const out = await call("wetten_text", { wet: AWB, artikel: "9:36", peildatum: LATER });
    expect(out.let.join(" ")).toContain("vandaag");
    // the version's own dates: a g after today is refused by the site
    expect(out.artikelen[0].url).toBe(`https://wetten.overheid.nl/jci1.3:c:${AWB}&artikel=9:36${dated("2026-12-11")}`);
  });

  test("wetten_search says the same", async () => {
    const out = await call("wetten_search", { query: "algemene wet bestuursrecht", peildatum: LATER }, { env: { WETTEN_INDEX: "off" } });
    expect(out.let.join(" ")).toContain("vandaag");
    expect(out.regelingen[0].url).toBe(`https://wetten.overheid.nl/jci1.3:c:${AWB}${dated("2026-12-11")}`);
  });

  test("today gives no such note", async () => {
    const out = await call("wetten_text", { wet: AWB, artikel: "3:4" });
    expect(out.let).toBeUndefined();
  });
});

// ---------- how many matched ----------

describe("wetten_search says how many matched when max cuts", () => {
  const MANY = [1, 2, 3].map((n): Rec => ({ id: `BWBR000000${n}`, titel: `Wet zorg ${n}`, vanaf: "2020-01-01", xml: `${REPO}/x/${n}.xml` }));
  function live(total: number): Route {
    return (u) => (u.hostname === "zoekservice.overheid.nl" ? text(sru(MANY).replace("<numberOfRecords>3<", `<numberOfRecords>${total}<`)) : undefined);
  }
  const off = { env: { WETTEN_INDEX: "off" } };

  test("live, all records fetched: the total", async () => {
    const out = await call("wetten_search", { query: "zorg", max: 2 }, { route: live(3), ...off });
    expect(out.regelingen).toHaveLength(2);
    expect(out).toMatchObject({ totaal: 3 });
  });

  test("live, more records than the window: meer", async () => {
    const out = await call("wetten_search", { query: "zorg", max: 2 }, { route: live(900), ...off });
    expect(out).toMatchObject({ meer: true });
    expect(out.totaal).toBeUndefined();
  });

  test("nothing cut: neither", async () => {
    const out = await call("wetten_search", { query: "zorg", max: 3 }, { route: live(3), ...off });
    expect(out.totaal).toBeUndefined();
    expect(out.meer).toBeUndefined();
  });

  test.each([undefined, 1])("from the index: the total (max %p)", async (max) => {
    spawned = [];
    const out = await runDriven(
      Effect.gen(function* () {
        yield* seed(MANY.map((r) => version(r.id, r.titel)));
        return yield* callE("wetten_search", { query: "wet zorg", ...(max ? { max } : {}) });
      }),
      { route: routes() },
    );
    expect(out.totaal).toBe(max ? 3 : undefined);
  });
});

// ---------- a long artikel ----------

describe("a long artikel", () => {
  const LONG = `<toestand><wetgeving><citeertitel>Lang</citeertitel><artikel label="Artikel 1"><kop><nr>1</nr></kop><al>${"vul ".repeat(100)}naald ${"vul ".repeat(100)}</al></artikel></wetgeving></toestand>`;
  const long = { route: routes({ repo: LONG }) };

  test("offset and volgende read it to the end", async () => {
    const first = (await call("wetten_text", { wet: AWB, artikel: "1", chars: 500 }, long)).artikelen[0];
    expect(first).toMatchObject({ ingekort: true, volgende: 500 });
    const rest = (await call("wetten_text", { wet: AWB, artikel: "1", chars: 500, offset: first.volgende }, long)).artikelen[0];
    expect(rest.vanaf).toBe(500);
    expect(rest.volgende).toBeUndefined();
    expect((first.tekst + rest.tekst).length).toBe(805);
  });

  test("a zoekterm row shows the text around the word", async () => {
    const row = (await call("wetten_text", { wet: AWB, zoekterm: "naald", chars: 100 }, long)).artikelen[0];
    expect(row.tekst).toContain("naald");
    expect(row.vanaf).toBeGreaterThan(0);
  });
});

describe("an artikel that only a bijlage has", () => {
  const XML = `<toestand><wetgeving><citeertitel>Awb</citeertitel><bijlage label="Bijlage 2"><artikel label="Artikel 5" bwb-ng-variabel-deel="/Bijlage2/Artikel5"><kop><nr>5</nr></kop><al>Bijlage vijf.</al></artikel></bijlage></wetgeving></toestand>`;
  const o = { route: routes({ repo: XML }) };

  test.each(["5", "Bijlage 2 artikel 5"])("asked as %s: its link keeps the bijlage", async (artikel) => {
    const out = await call("wetten_text", { wet: AWB, artikel }, o);
    expect(out.artikelen[0]).toMatchObject({ tekst: "Bijlage vijf.", url: `https://wetten.overheid.nl/jci1.3:c:${AWB}&bijlage=2&artikel=5${dated("2026-12-11")}` });
    expect((out.let ?? []).join(" ").includes("staat in Bijlage 2, niet in de wet zelf")).toBe(artikel === "5");
  });
});

describe("what is asked and what comes back", () => {
  const bijlage = (label: string, body: string) => `<bijlage label="${label}"><al>${body}</al></bijlage>`;
  const XML = `<toestand><wetgeving><citeertitel>Awb</citeertitel><artikel label="Artikel 1"><kop><nr>1</nr></kop><al>${"vul ".repeat(100)}naald</al></artikel>${bijlage("Model K 1", "Stembiljet.")}${bijlage("Tarieventabel", "Tarief.")}</wetgeving></toestand>`;
  const o = { route: routes({ repo: XML }) };
  const text = (input: Record<string, unknown>) => call("wetten_text", { wet: AWB, ...input }, o);

  test.each(["Model K 1", "tarieventabel"])("a label the law lists is read: %s", async (artikel) => {
    expect((await text({ artikel })).artikelen[0].artikel.toLowerCase()).toBe(artikel.toLowerCase());
  });

  test("a label the law does not have stays refused", async () => {
    const err = await failure("wetten_text", { wet: AWB, artikel: "Model Z" }, o);
    expect(String((err as Error).message)).toContain("Onbekend artikelformaat");
  });

  test("a zoekterm row near the end of a text starts no further than chars before it", async () => {
    const row = (await text({ zoekterm: "naald", chars: 200 })).artikelen[0];
    expect(row.vanaf).toBe(405 - 200);
    expect(row.tekst).toEndWith("naald");
  });

  test("offset past the end says so", async () => {
    const out = await text({ artikel: "1", offset: 9000 });
    expect(out.let.join(" ")).toContain("offset 9000 ligt voorbij het einde van de tekst (405 tekens)");
  });

  test("offset without artikel says it is not used", async () => {
    expect((await text({ offset: 10 })).let.join(" ")).toContain("offset geldt alleen met artikel");
  });

  test.each([
    ["II", []],
    ["bijlage 2.1", ["Model K 1", "Tarieventabel"]],
    ["Lijst X", ["Model K 1", "Tarieventabel"]],
  ])("suggestions for a missing %s", async (artikel, suggesties) => {
    expect((await text({ artikel })).suggesties).toEqual(suggesties);
  });
});

describe("every reference a tool shows reads back its own artikel", () => {
  const artikel = (variabel: string, nr: string, tekst: string) => `<artikel label="Artikel ${nr}" bwb-ng-variabel-deel="${variabel}"><kop><nr>${nr}</nr></kop><al>${tekst}</al></artikel>`;
  const XML = `<toestand><wetgeving><citeertitel>Awb</citeertitel>${artikel("/Artikel7", "7", "eerste")}
    <bijlage><al>kop een</al>${artikel("/Bijlage/Artikel7", "7", "tweede")}</bijlage>
    <bijlage><al>kop twee</al>${artikel("/Bijlage/Artikel7", "7", "derde")}</bijlage>
    <bijlage label="Lijst I">${artikel("/BijlageI/Artikel9", "9", "zesde")}</bijlage>
    <bijlage label="Model K 1">${artikel("/BijlageK1/Artikel3", "3", "vierde")}${artikel("/BijlageK1/Artikel4", "A 1", "achtste")}</bijlage>
    <bijlage label="Bijlage bij artikel 3"><al>vijfde</al>${artikel("/Bijlagebij/Artikel2", "2", "zevende")}</bijlage></wetgeving></toestand>`;
  const o = { route: routes({ repo: XML }) };
  const read = async (ref: string) => (await call("wetten_text", { wet: AWB, artikel: ref }, o)).artikelen[0];

  test("in inhoud", async () => {
    const out = await call("wetten_text", { wet: AWB }, o);
    const refs: string[] = out.inhoud.map((r: { artikel: string }) => r.artikel);
    expect(new Set(refs).size).toBe(refs.length);
    const seen = [];
    for (const ref of refs) {
      const row = await read(ref);
      expect(row.artikel).toBe(ref);
      seen.push(row.tekst.split("\n")[0]);
    }
    expect(seen.sort()).toEqual(["Artikel 3", "Artikel 9", "achtste", "derde", "eerste", "kop een", "kop twee", "tweede", "vierde", "vijfde", "zesde", "zevende"].sort());
  });

  test.each([
    ["Bijlage (2) artikel 7", "derde"],
    ["Lijst I artikel 9", "zesde"],
    ["Bijlage I artikel 9", "zesde"],
    ["model k 1 art. 3", "vierde"],
    ["Bijlage bij artikel 3", "vijfde"],
  ])("%s", async (ref, tekst) => {
    expect((await read(ref)).tekst.split("\n")[0]).toBe(tekst);
  });

  test("a bijlage without a number links the regeling, not the law's own artikel", async () => {
    expect((await read("Bijlage (2) artikel 7")).url).toBe(`https://wetten.overheid.nl/jci1.3:c:${AWB}${dated("2026-12-11")}`);
    expect((await read("Lijst I artikel 9")).url).toBe(`https://wetten.overheid.nl/jci1.3:c:${AWB}&bijlage=I&artikel=9${dated("2026-12-11")}`);
    expect((await read("Bijlage bij artikel 3")).url).toBe(`https://wetten.overheid.nl/jci1.3:c:${AWB}${dated("2026-12-11")}`);
  });

  test("a missing artikel of a bijlage suggests that bijlage's", async () => {
    expect((await call("wetten_text", { wet: AWB, artikel: "Model K 1 artikel 99" }, o)).suggesties).toContain("Model K 1 artikel 3");
  });

  test("zoekterm and in_tekst show the same reference", async () => {
    const [row] = (await call("wetten_text", { wet: AWB, zoekterm: "zesde" }, o)).artikelen;
    expect(row.artikel).toBe("Lijst I artikel 9");
    const found = await runDriven(Effect.andThen(callE("wetten_text", { wet: AWB }), callE("wetten_search", { query: "zesde" })), o);
    expect(found.in_tekst.map((h: { artikel: string }) => h.artikel)).toEqual(["Lijst I artikel 9"]);
  });
});

describe("a text that names no artikel", () => {
  test("is refused, an empty one before any request", async () => {
    expect(String(((await failure("wetten_text", { wet: AWB, artikel: "asdf" })) as Error).message)).toContain("Onbekend artikelformaat");
    expect(String(((await failure("wetten_text", { wet: AWB, artikel: " " })) as Error).message)).toContain("Geen artikelnummer");
    expect(world().calls).toHaveLength(0);
  });

  test.each(["Overzicht", "Bijlagen", "Kaart", "Tarieven", "Voorschriften"])("but a bijlage of one word is read by the label inhoud shows: %s", async (label) => {
    const o = { route: routes({ repo: `<toestand><wetgeving><citeertitel>Awb</citeertitel><artikel label="Artikel 1" bwb-ng-variabel-deel="/Artikel1"><kop><nr>1</nr></kop><al>een</al></artikel><bijlage label="${label}"><al>tekst</al></bijlage></wetgeving></toestand>` }) };
    expect((await call("wetten_text", { wet: AWB }, o)).inhoud.map((r: { artikel: string }) => r.artikel)).toEqual(["1", label]);
    expect((await call("wetten_text", { wet: AWB, artikel: label }, o)).artikelen[0].tekst).toBe("tekst");
  });
});

describe("a later peildatum", () => {
  test("without a version does not also say that today's is shown", async () => {
    const out = await call("wetten_text", { wet: AWB, artikel: "1", peildatum: "2099-01-01" }, { route: (u) => (u.hostname === "zoekservice.overheid.nl" ? text(sru([])) : undefined) });
    expect(out.let.join(" ")).toContain("Geen versie");
    expect(out.let.join(" ")).not.toContain("vandaag geldt");
  });
});

describe("wetten_search at the edges", () => {
  const LATER = "2099-01-01";

  test("a later peildatum is answered from the local index, as of today", async () => {
    spawned = [];
    const out = await runDriven(
      Effect.gen(function* () {
        yield* seed([version("BWBR0000001", "Wet zorg")]);
        return yield* callE("wetten_search", { query: "wet zorg", peildatum: LATER });
      }),
      { route: routes() },
    );
    expect(out.peildatum).toBe(LATER);
    expect(out.regelingen).toHaveLength(1);
    expect(out.let.join(" ")).not.toContain("live gezocht");
    expect(sruQueries()).toEqual([]);
  });

  test("total unknown: meer, also when fewer rows than max came out", async () => {
    const two = [1, 2].map((n): Rec => ({ id: `BWBR000000${n}`, titel: `Wet zorg ${n}`, vanaf: "2020-01-01", xml: `${REPO}/x/${n}.xml` }));
    const route: Route = (u) => (u.hostname === "zoekservice.overheid.nl" ? text(sru(two).replace("<numberOfRecords>2<", "<numberOfRecords>900<")) : undefined);
    const out = await call("wetten_search", { query: "zorg", max: 5 }, { route, env: { WETTEN_INDEX: "off" } });
    expect(out.regelingen).toHaveLength(2);
    expect(out).toMatchObject({ meer: true });
  });

  test("in_tekst reads past superseded versions until five remain", async () => {
    spawned = [];
    const id = (n: number) => `BWBR00000${String(n).padStart(2, "0")}`;
    const ids = Array.from({ length: 30 }, (_, n) => n);
    const out = await runDriven(
      Effect.gen(function* () {
        const db = yield* seed(ids.map((n) => version(id(n), `Wet ${n}`, { geldigVanaf: n < 20 ? "2025-01-01" : "2020-01-01" })));
        for (const n of ids) {
          const artikel = { nr: "1", label: "Artikel 1", pad: "", inBijlage: false, status: "geldend" as const, leden: [], tekst: "naald" };
          yield* db.putLaw(version(id(n), `Wet ${n}`, { xmlUrl: `${REPO}/${id(n)}/x.xml` }), { artikelen: [artikel] });
        }
        return yield* callE("wetten_search", { query: "naald" });
      }),
      { route: routes() },
    );
    expect(out.in_tekst.map((h: { bwb_id: string }) => h.bwb_id)).toEqual([20, 21, 22, 23, 24].map(id));
  });
});

// ---------- opgehaald_op: when the version was last checked at the source ----------

describe("opgehaald_op", () => {
  const HOUR = 3_600_000;
  // both after the wall clock, so the driven clock is not moved forward from them
  // ahead of the wall clock: the driven clock is moved forward to it
  const WINTER = Date.parse("2099-01-15T12:00:00Z");
  const SUMMER = Date.parse("2099-07-15T12:00:00Z");

  function read() {
    return drive(callE("wetten_text", { wet: AWB, artikel: "3:4" }));
  }

  /** Between the two clock readings, at whole seconds as `amsterdamIso` writes it. */
  function expectBetween(iso: string, from: number, to: number): void {
    expect(Date.parse(iso)).toBeGreaterThanOrEqual(Math.floor(from / 1000) * 1000);
    expect(Date.parse(iso)).toBeLessThanOrEqual(to);
  }

  test.each([
    ["winter", WINTER, "+01:00"],
    ["summer", SUMMER, "+02:00"],
  ])("Amsterdam time in %s", async (_name, at, offset) => {
    const out = await runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(at);
        const first = yield* read();
        return { first, to: yield* Clock.currentTimeMillis };
      }),
      { route: routes(), clock: "test" },
    );
    expect(out.first.opgehaald_op).toEndWith(offset);
    expect(out.first.opgehaald_op).toStartWith(amsterdamIso(at).slice(0, 14));
    expectBetween(out.first.opgehaald_op, at, out.to);
  });

  test("the first answer's moment as long as it is cached, a new one after 6 h, the old one when the SRU is down", async () => {
    let down = false;
    const up = routes();
    const route: Route = (u, c) => (down && u.hostname === "zoekservice.overheid.nl" ? text("Service Unavailable", 503) : up(u, c));
    const out = await runTest(
      Effect.gen(function* () {
        // early in the day: all reads fall on one date, so on one cached request
        yield* TestClock.setTime(WINTER - 6 * HOUR);
        const first = yield* read();
        yield* TestClock.adjust(2 * HOUR);
        const cached = yield* read();
        yield* TestClock.adjust(5 * HOUR);
        const from = yield* Clock.currentTimeMillis;
        const refreshed = yield* read();
        const to = yield* Clock.currentTimeMillis;
        yield* TestClock.adjust(7 * HOUR);
        down = true;
        const notes = yield* Ref.make<StaleNote[]>([]);
        const stale = yield* read().pipe(Effect.provideService(StaleNotes, notes));
        return { first, cached, from, refreshed, to, stale, notes: yield* Ref.get(notes) };
      }),
      { route, clock: "test" },
    );
    expect(out.cached.opgehaald_op).toBe(out.first.opgehaald_op);
    expectBetween(out.refreshed.opgehaald_op, out.from, out.to);
    expect(out.stale.opgehaald_op).toBe(out.refreshed.opgehaald_op);
    expect(out.notes.map((n) => n.source)).toContain("wetten");
  });

  test.each([WINTER, SUMMER])("from the local index: the index's own moment, not now, and the note names it (%p)", async (now) => {
    const caughtUp = now - 30 * 24 * HOUR;
    const out = await runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const db = yield* seed([version(AWB, "Algemene wet bestuursrecht", { geldigVanaf: "2026-12-11", xmlUrl: AWB_NOW.xml })]);
        yield* db.markCaughtUp(caughtUp, dayAt(caughtUp));
        return yield* read();
      }),
      { route: routes({ sruDown: "dcterms.identifier" }), env: { WETTEN_INDEX: "off" }, clock: "test" },
    );
    expect(out.opgehaald_op).toBe(amsterdamIso(caughtUp));
    expect(out.let.join(" ")).toContain(`uit de lokale index van ${amsterdamIso(caughtUp)}`);
    expect(out.versie).toBe("2026-12-11_0");
  });

  test("from an index refreshed while this call waited for the SRU: the moment of that refresh", async () => {
    const out = await runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(WINTER);
        const db = yield* seed([version(AWB, "Algemene wet bestuursrecht", { geldigVanaf: "2026-12-11", xmlUrl: AWB_NOW.xml })]);
        yield* db.markCaughtUp(WINTER - 48 * HOUR, dayAt(WINTER - 48 * HOUR));
        const reading = yield* Effect.forkChild(read());
        // the call has begun and is in its retries: now the refresh ends
        while (world().calls.length === 0) yield* Effect.promise(() => new Promise<void>((done) => setImmediate(done)));
        yield* db.markCaughtUp(WINTER - HOUR, dayAt(WINTER));
        return yield* Fiber.join(reading);
      }),
      { route: routes({ sruDown: "dcterms.identifier" }), env: { WETTEN_INDEX: "off" }, clock: "test" },
    );
    expect(out.opgehaald_op).toBe(amsterdamIso(WINTER - HOUR));
  });

  test("no version on the date: that claim carries its moment too", async () => {
    const out = await call("wetten_text", { wet: AWB, artikel: "1" }, { route: (u) => (u.hostname === "zoekservice.overheid.nl" ? text(sru([])) : undefined) });
    expect(out.let.join(" ")).toContain("Geen versie");
    expect(Date.parse(out.opgehaald_op)).toBeGreaterThan(0);
  });

  test("CACHE_DISABLED: the moment of this call", async () => {
    const out = await runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(SUMMER);
        yield* read();
        yield* TestClock.adjust(HOUR);
        const from = yield* Clock.currentTimeMillis;
        const second = yield* read();
        return { from, second, to: yield* Clock.currentTimeMillis };
      }),
      { route: routes(), env: { CACHE_DISABLED: "true" }, clock: "test" },
    );
    expectBetween(out.second.opgehaald_op, out.from, out.to);
  });
});

// ---------- the version a link names ----------

describe("a Juriconnect id with &z= keeps its version", () => {
  const JCI = `jci1.3:c:${AWB}&artikel=3:4&z=2026-12-11&g=2026-12-11`;

  /** Asked as seen on the 11th the SRU gives `seen`; asked without, the correction. */
  function corrected(seen: Rec[] = [AWB_NOW]): TestOptions {
    const up = routes();
    const route: Route = (u, c) => {
      const q = u.searchParams.get("query") ?? "";
      if (!q.startsWith("dcterms.identifier=")) return up(u, c);
      return text(sru(q.includes("zichtdatum=2026-12-11") ? seen : [AWB_CORRECTED]));
    };
    return { route };
  }

  test("without z the newest correction answers, its link fixed to it", async () => {
    const out = await call("wetten_text", { wet: AWB, artikel: "3:4" }, corrected());
    expect(out.versie).toBe("2026-12-11_1");
    expect(out.artikelen[0].url).toBe(`https://wetten.overheid.nl/jci1.3:c:${AWB}&artikel=3:4&z=2026-12-20&g=2026-12-11`);
  });

  test.each([
    ["no peildatum", {}],
    ["the id's own date as peildatum", { peildatum: "2026-12-11" }],
  ])("read back with %s: the version the link was made from, and the same link", async (_name, extra) => {
    const out = await call("wetten_text", { wet: JCI, ...extra }, corrected());
    expect(out.versie).toBe("2026-12-11_0");
    expect(out.artikelen[0].url).toBe(`https://wetten.overheid.nl/${JCI}`);
    expect((out.let ?? []).join(" ")).not.toContain("zichtbaar");
  });

  test("another peildatum: z is not used", async () => {
    const out = await call("wetten_text", { wet: JCI, peildatum: "2026-12-15" }, corrected());
    expect(out.versie).toBe("2026-12-11_1");
    expect(sruQueries().join(" ")).not.toContain("zichtdatum");
  });

  test("a z that is no day is ignored, and said", async () => {
    const out = await call("wetten_text", { wet: JCI.replace("z=2026-12-11", "z=2026-02-30") }, corrected());
    expect(out.versie).toBe("2026-12-11_1");
    expect(out.let.join(" ")).toContain("z=2026-02-30");
    expect(sruQueries().join(" ")).not.toContain("zichtdatum");
  });

  test("a z before g: the first day of the version, so the link made from it opens the text returned", async () => {
    const out = await call("wetten_text", { wet: JCI.replace("z=2026-12-11", "z=2026-12-01") }, corrected());
    expect(sruQueries()[0]).toContain("overheidbwb.zichtdatum=2026-12-11");
    expect(out.versie).toBe("2026-12-11_0");
    expect(out.artikelen[0].url).toBe(`https://wetten.overheid.nl/${JCI}`);
  });

  test("no version seen on z: the current reading, with a note", async () => {
    const out = await call("wetten_text", { wet: JCI }, corrected([]));
    expect(out.versie).toBe("2026-12-11_1");
    expect(out.let.join(" ")).toContain("zichtbaar op 2026-12-11 is niet gevonden");
    expect(sruQueries()).toHaveLength(2);
  });

  test("from the index with a later correction: said too", async () => {
    const out = await runTest(
      Effect.gen(function* () {
        yield* seed([version(AWB, "Algemene wet bestuursrecht", { geldigVanaf: "2026-12-11", zichtVanaf: "2026-12-20", xmlUrl: AWB_CORRECTED.xml })]);
        return yield* drive(callE("wetten_text", { wet: JCI }));
      }),
      { route: routes({ sruDown: "dcterms.identifier" }), env: { WETTEN_INDEX: "off" }, clock: "test" },
    );
    expect(out.versie).toBe("2026-12-11_1");
    expect(out.let.join(" ")).toContain("zichtbaar op 2026-12-11 is niet gevonden");
  });
});

test("kandidaten link the versions found", async () => {
  const out = await call("wetten_text", { wet: "Ow" });
  expect(out.kandidaten.map((k: { url: string }) => k.url).sort()).toEqual([
    `https://wetten.overheid.nl/jci1.3:c:BWBR0001848${dated("2024-01-01")}`,
    `https://wetten.overheid.nl/jci1.3:c:BWBR0037885${dated("2026-01-01")}`,
  ]);
  expect(out.opgehaald_op).toBeUndefined();
});
