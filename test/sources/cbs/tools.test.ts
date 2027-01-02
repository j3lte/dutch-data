/**
 * Every cbs_* tool end to end against a fake CBS (test/fixtures/cbs): input schema accepts the documented examples,
 * handler output shape, request counts, ToolInputError on bad input, upstream errors → isError. Each test runs in one
 * session (one cache, one fake fetch), so a second call sees what the first stored.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { BUDGETS, wireToolsOf } from "../../../scripts/tool-size.ts";
import { Cache } from "../../../src/core/cache/cache.ts";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { runTool } from "../../../src/core/runner.ts";
import { inputJsonSchema } from "../../../src/core/schema.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { formatResult } from "../../../src/format.ts";
import { CBS_MAX_BYTES, CBS_TIMEOUT_MS } from "../../../src/sources/cbs/http.ts";
import { source } from "../../../src/sources/cbs/index.ts";
import { getMeta } from "../../../src/sources/cbs/meta.ts";
import * as queryModule from "../../../src/sources/cbs/query.ts";
import { buildQuery, plan, run } from "../../../src/sources/cbs/query.ts";
import type { Result } from "../../../src/sources/cbs/types.ts";
import { GEBIEDEN_REQUESTS_PER_YEAR, GEBIEDEN_V3_REQUESTS } from "../../../src/sources/cbs/aggregate.ts";
import { type FakeTable, fakeCbs } from "../../fixtures/cbs/fake.ts";
import { ALL_TABLES, KWB_2025, GEBIEDEN_2012, GEBIEDEN_ROWS, gebiedenTable, MISDRIJVEN, POLITIE } from "../../fixtures/cbs/tables.ts";
import { drive, json, testSession, type FetchCall, type Route, type TestSession } from "../../support/effect.ts";
import { expectParity } from "../../support/parity.ts";

let session: TestSession;
let route: Route;
let calls: FetchCall[];

beforeEach(() => {
  route = fakeCbs(ALL_TABLES);
  session = testSession({ route: (u, c) => route(u, c), clock: "test" });
  calls = session.world.calls;
});
afterEach(() => session.dispose());

function tool(name: string): ToolDef {
  const t = source.tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

/** Backoff of 1 ms: the retry tests don't wait for real backoff. */
const fastRetry = Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 });

/** Decode like the CLI, then run the handler. */
function callE(name: string, input: Record<string, unknown>): Effect.Effect<unknown, unknown, ToolServices> {
  const t = tool(name);
  // the helpers in schema.ts build schemas without decoding services
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => t.handler(i)).pipe(fastRetry);
}

function call<T = Result>(name: string, input: Record<string, unknown> = {}): Promise<T> {
  return session.run(drive(callE(name, input))) as Promise<T>;
}

/** The tool call as the MCP server runs it: decoded, the result or error as text. */
function outcome(name: string, input: Record<string, unknown>) {
  return session.run(drive(runTool(tool(name), input, { decode: true, deadline: false, format: "json" }).pipe(fastRetry)));
}

function observationCalls(): FetchCall[] {
  return calls.filter((c) => c.url.includes("/Observations") || c.url.includes("/TypedDataSet"));
}

/** Every row of every array has the same keys (TOON tabulates them). */
function uniform(rows: readonly Record<string, unknown>[]): boolean {
  const first = JSON.stringify(Object.keys(rows[0] ?? {}).sort());
  return rows.every((r) => JSON.stringify(Object.keys(r).sort()) === first);
}

describe("registry", () => {
  test("tool names, read-only, described fields", () => {
    expect(source.tools.map((t) => t.name)).toEqual([
      "cbs_search_tables",
      "cbs_table_info",
      "cbs_codes",
      "cbs_methodology",
      "cbs_query",
      "cbs_raw",
      "cbs_population",
      "cbs_age_pyramid",
      "cbs_origin",
      "cbs_migration",
      "cbs_migration_by_country",
      "cbs_neighbourhood",
      "cbs_region",
    ]);
    for (const t of source.tools) {
      expect(t.readOnly).toBe(true);
      expect(t.name).toMatch(/^cbs_[a-z_]+$/);
      const props = (inputJsonSchema(t.parameters).properties ?? {}) as Record<string, { description?: string }>;
      for (const [k, v] of Object.entries(props)) expect([t.name, k, v.description?.length ?? 0]).not.toEqual([t.name, k, 0]);
    }
    expect(source.cacheMaxMb).toBe(100);
  });
});

describe("cbs_search_tables", () => {
  test("title search, ranked, uniform rows; catalog cached (warm search = 0 calls)", async () => {
    const hits = await call<Record<string, unknown>[]>("cbs_search_tables", { query: "bevolking regio" });
    expect(hits.map((h) => h.id)).toEqual(["03759ned", "85458NED", "37259ned"]);
    expect(hits[0]).toEqual({
      id: "03759ned",
      titel: "Bevolking op 1 januari en gemiddeld; geslacht, leeftijd en regio",
      periode: "2020-2026",
      frequentie: "Perjaar",
      gewijzigd: "2026-06-01",
      status: "Regulier",
      rijen: 100,
      catalogus: "CBS",
      api: "v4",
    });
    expect(uniform(hits)).toBe(true);
    const n = calls.length;
    await call("cbs_search_tables", { query: "bevolking leeftijd" });
    expect(calls.length).toBe(n);
  });
  test("a cut list says how many title matches there are", async () => {
    const r = await call<{ totaal: number; let: string; tabellen: { id: string }[] }>("cbs_search_tables", { query: "bevolking regio", limit: 2 });
    expect(r.totaal).toBe(3);
    expect(r.tabellen.map((h) => h.id)).toEqual(["03759ned", "85458NED"]);
    expect(r.let).toContain("2 of 3");
  });
  test("no title hit → description search (1 call); discontinued only when asked", async () => {
    const hits = await call<{ id: string }[]>("cbs_search_tables", { query: "werkloosheid" });
    expect(hits.map((h) => h.id)).toEqual(["80590ned"]);
    expect(calls.some((c) => c.url.includes("contains(tolower(Description)"))).toBe(true);
    const all = await call<{ id: string }[]>("cbs_search_tables", { query: "werkloosheid", includeDiscontinued: true });
    expect(all.map((h) => h.id).sort()).toEqual(["37296ned", "80590ned"]);
  });
  test("English tables and third-party catalogs", async () => {
    expect((await call<{ id: string }[]>("cbs_search_tables", { query: "population nationality", english: true })).map((h) => h.id)).toEqual(["85510ENG"]);
    const pol = await call<{ id: string; catalogus: string; api: string }[]>("cbs_search_tables", { query: "misdrijven", catalog: "Politie" });
    expect(pol).toMatchObject([{ id: "47013NED", catalogus: "Politie", api: "v3" }]);
    await expect(call("cbs_search_tables", { query: "x", catalog: "Nope" })).rejects.toThrow(ToolInputError);
  });
});

describe("cbs_table_info / cbs_codes / cbs_methodology", () => {
  test("info: dimensions with code counts, periods, geo levels, groups; measures", async () => {
    const info = await call<Record<string, unknown> & { dimensies: Record<string, unknown>[]; measures: Record<string, unknown>[] }>("cbs_table_info", { table: "03759NED" });
    expect(info).toMatchObject({ id: "03759ned", api: "v4", onderwerpen: 2, bron: "https://opendata.cbs.nl/statline/#/CBS/nl/dataset/03759ned/table" });
    const byId = Object.fromEntries(info.dimensies.map((d) => [d.id, d]));
    expect(byId.Perioden).toMatchObject({ van: "2024JJ00", tot: "2026JJ00", nietDefinitief: ["2026JJ00:Voorlopig"] });
    expect(byId.RegioS).toMatchObject({ niveaus: { NL: 1, PV: 2, CR: 1, GM: 7 } });
    expect(byId.Leeftijd).toMatchObject({ codes: 108 });
    expect(info.measures[0]).toEqual({ id: "M000352", key: "bevolking_op_1_januari", titel: "Bevolking op 1 januari", eenheid: "aantal", groep: null });
    expect(Object.keys(info).slice(0, 4)).toEqual(["id", "titel", "samenvatting", "periode"]);
  });
  test("info on an unknown table → ToolInputError pointing at search", async () => {
    const r = await outcome("cbs_table_info", { table: "00000xyz" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("cbs_search_tables");
  });
  test("codes: search, group, measures; metadata cached (second call 0 requests)", async () => {
    const c = await call<Record<string, unknown>>("cbs_codes", { table: "85458NED", dimension: "herkomstland", search: "turk" });
    expect(c).toEqual({
      tabel: "85458NED",
      bron: "https://opendata.cbs.nl/statline/#/CBS/nl/dataset/85458NED/table",
      gewijzigd: "2026-06-01",
      dimensie: "Herkomstland",
      totaal: 1,
      codes: [{ id: "H008766", titel: "Turkije", groep: "3=Buiten Europa: 5 grote groepen", status: null }],
    });
    const g = await call<{ codes: { id: string }[] }>("cbs_codes", { table: "03759ned", dimension: "RegioS", group: "GMPV26" });
    expect(g.codes.map((x) => x.id)).toEqual(["GM0344", "GM0307"]);
    const n = calls.length;
    const ms = await call<{ tabel: string; dimensie: string; totaal: number; codes: { id: string }[] }>("cbs_codes", { table: "37259ned", dimension: "Measure", search: "migratie" });
    expect(ms).toMatchObject({ tabel: "37259ned", dimensie: "Measure", totaal: 2 });
    expect(ms.codes.map((m) => m.id)).toEqual(["M000167", "M000168"]);
    // measures are capped like any code list
    const one = await call<{ totaal: number; codes: unknown[]; let?: string }>("cbs_codes", { table: "37259ned", dimension: "Measure", limit: 1 });
    expect(one.codes.length).toBe(1);
    expect(one.totaal).toBeGreaterThan(1);
    expect(one.let).toContain("more");
    await call("cbs_codes", { table: "03759ned", dimension: "RegioS" });
    expect(calls.length).toBe(n + 4); // 37259ned metadata only (Properties, Dimensions, MeasureCodes, MeasureGroups)
    await expect(call("cbs_codes", { table: "03759ned", dimension: "Nope" })).rejects.toThrow(ToolInputError);
  });
  test("methodology: plain text, sections, one section", async () => {
    const all = await call<{ secties: string[]; tekst: string }>("cbs_methodology", { table: "03759ned" });
    expect(all.secties).toEqual(["1. TOELICHTING", "2. DEFINITIES EN VERKLARING VAN SYMBOLEN"]);
    expect(all.tekst).not.toContain("<");
    const one = await call<{ sectie: string; tekst: string }>("cbs_methodology", { table: "03759ned", section: 1 });
    expect(one.sectie).toBe("1");
    expect(one.tekst).toBe("1. TOELICHTING\nBevolking naar geslacht & leeftijd. Zie CBS (https://www.cbs.nl/x).");
    const missing = await call<{ let?: string }>("cbs_methodology", { table: "03759ned", section: "9" });
    expect(missing.let).toContain("not found");
  });
});

describe("cbs_query", () => {
  test("regions × periods in one request; defaults go to vast; uniform rows with trend columns per region", async () => {
    await call("cbs_table_info", { table: "03759ned" }); // warm the metadata
    const before = calls.length;
    const r = await call("cbs_query", { table: "03759ned", region: "Utrecht,Den Haag", period: "2024..2025", measures: "Bevolking op 1 januari" });
    expect(calls.length - before).toBe(1); // warm: one data request
    expect(r.vast).toEqual({ BurgerlijkeStaat: "Totaal burgerlijke staat (T001019)", Geslacht: "Totaal mannen en vrouwen (T001038)", Leeftijd: "Totaal (10000)" });
    expect(r.rijen).toEqual([
      { RegioS: "GM0344", RegioS_titel: "Utrecht (gemeente)", Perioden: "2024JJ00", Perioden_titel: "2024", bevolking_op_1_januari: 4 * 2 * 106 * 1, verschil: null, verschil_pct: null },
      { RegioS: "GM0344", RegioS_titel: "Utrecht (gemeente)", Perioden: "2025JJ00", Perioden_titel: "2025", bevolking_op_1_januari: 4 * 2 * 106 * 2, verschil: 848, verschil_pct: 100 },
      { RegioS: "GM0518", RegioS_titel: "'s-Gravenhage (gemeente)", Perioden: "2024JJ00", Perioden_titel: "2024", bevolking_op_1_januari: 6 * 2 * 106 * 1, verschil: null, verschil_pct: null },
      { RegioS: "GM0518", RegioS_titel: "'s-Gravenhage (gemeente)", Perioden: "2025JJ00", Perioden_titel: "2025", bevolking_op_1_januari: 6 * 2 * 106 * 2, verschil: 1272, verschil_pct: 100 },
    ]);
    expect(r.voorlopig).toEqual([]);
    expect(r.kolommen).toEqual({
      bevolking_op_1_januari: { id: "M000352", titel: "Bevolking op 1 januari", eenheid: "aantal" },
      verschil: { id: "berekend", titel: "bevolking_op_1_januari min die van de vorige periode in deze rijen (zelfde reeks)", eenheid: "aantal" },
      verschil_pct: { id: "berekend", titel: "verschil in % van de vorige |waarde|", eenheid: "%" },
    });
    expect(formatResult(r, "toon")).toContain("rijen[4]{RegioS,RegioS_titel,Perioden,Perioden_titel,bevolking_op_1_januari,verschil,verschil_pct}:");
  });
  test("no trend columns on several measures or a fixed period", async () => {
    const wide = await call("cbs_query", { table: "03759ned", region: "NL01", period: "2024..2025" });
    expect(Object.keys(wide.kolommen)).toEqual(["bevolking_op_1_januari", "gemiddelde_bevolking"]);
    expect(wide.rijen.every((x) => !("verschil" in x))).toBe(true);
    const fixed = await call("cbs_query", { table: "03759ned", region: "Utrecht,Den Haag", period: "2025", measures: "M000352" });
    expect(fixed.rijen.every((x) => !("verschil" in x))).toBe(true);
  });
  test("server-side top on all gemeenten; provisional period listed", async () => {
    const r = await call("cbs_query", { table: "03759ned", filters: { RegioS: "gemeenten" }, measures: "M000352", top: 2 });
    expect(r.rijen.map((x) => x.RegioS)).toEqual(["GM0363", "GM0518"]);
    expect(r.voorlopig).toEqual(["2026JJ00"]);
    const u = new URL(observationCalls().at(-1)?.url ?? "");
    expect(u.searchParams.get("$orderby")).toBe("Value desc");
  });
  test("level + within a provincie uses the table's group; historical codes without values are dropped", async () => {
    const r = await call("cbs_query", { table: "03759ned", level: "gemeente", within: "Zeeland", period: "2025", measures: "M000352" });
    expect(r.rijen.map((x) => x.RegioS)).toEqual(["GM1695", "GM1714"]);
    expect(r.legeRijenWeggelaten).toBe(1);
    // Effect's HttpClient sends ' as %27: compare decoded
    expect(decodeURIComponent(observationCalls().at(-1)?.url ?? "")).toContain("RegioS in ('GM1695','GM1714','GM0001')");
  });
  test("within a region the table doesn't carry (veiligheidsregio) → Gebieden in Nederland members", async () => {
    const r = await call("cbs_query", { table: "03759ned", level: "gemeente", within: "VR13", period: "2025", measures: "M000352" });
    // GM0362 is not in the fake 03759ned: one gemeente left, so RegioS is fixed (vast) and the row has only the value
    expect(r.vast.RegioS).toBe("Amsterdam (GM0363)");
    expect(r.rijen).toEqual([{ bevolking_op_1_januari: 8 * 2 * 106 * 2 }]);
  });
  test.each([
    ["2025", ["GM0307", "GM0344", "GM0999"], false],
    ["2026", ["GM0307", "GM0344"], false],
    ["2025..2026", ["GM0307", "GM0344", "GM0999"], true],
  ])("within a region takes the gemeenten of the period's year: %s", async (period, codes, combined) => {
    const r = await call("cbs_query", { table: "85999NED", within: "VR09", period, measures: "M1" });
    expect([...new Set(r.rijen.map((x) => x.RegioS as string))].sort()).toEqual(codes);
    expect((r.let ?? "").includes("combined")).toBe(combined);
  });
  test.each(["__proto__=1", '{"__proto__":"1"}', "constructor=1"])("filters %s is refused as an unknown dimension", async (filters) => {
    // a plain object would drop "__proto__" (or match "constructor") and query the whole table instead
    await expect(call("cbs_query", { table: "03759ned", filters })).rejects.toThrow(/has no dimension (__proto__|constructor)/);
  });

  test("filters as object, string and JSON; several measures; countOnly makes no data request", async () => {
    const a = await call("cbs_query", { table: "03759ned", region: "NL01", filters: { Geslacht: "3000,4000" }, period: "2026" });
    const b = await call("cbs_query", { table: "03759ned", region: "NL01", filters: "Geslacht=Mannen,Vrouwen", period: "2026" });
    const c = await call("cbs_query", { table: "03759ned", region: "NL01", filters: '{"Geslacht":"3000,4000"}', period: "2026" });
    expect(a.rijen).toEqual(b.rijen);
    expect(a.rijen).toEqual(c.rijen);
    expect(a.rijen).toEqual([
      { Geslacht: "3000", Geslacht_titel: "Mannen", bevolking_op_1_januari: 100 * 106 * 3, gemiddelde_bevolking: 100 * 106 * 3 + 0.5 },
      { Geslacht: "4000", Geslacht_titel: "Vrouwen", bevolking_op_1_januari: 100 * 106 * 3, gemiddelde_bevolking: 100 * 106 * 3 + 0.5 },
    ]);
    const n = observationCalls().length;
    const est = await call<Record<string, unknown>>("cbs_query", { table: "03759ned", filters: { RegioS: "*", Leeftijd: "*" }, countOnly: true });
    expect(est).toMatchObject({ schatting: 11 * 108 * 2, eenheid: "observaties", requests: 1 });
    expect(observationCalls().length).toBe(n);
  });
  test("maxRows refuses an oversized selection before fetching", async () => {
    const n = observationCalls().length;
    await expect(call("cbs_query", { table: "03759ned", filters: { RegioS: "*", Leeftijd: "*" }, measures: "M000352", maxRows: 100 })).rejects.toThrow(/maxRows/);
    expect(observationCalls().length).toBe(n);
    const r = await call("cbs_query", { table: "03759ned", filters: { RegioS: "*", Leeftijd: "*" }, measures: "M000352", maxRows: 2000 });
    expect(r.rijen.length).toBe(10 * 108); // GM0001 has no values: dropped
  });
  test("v3 `top` ranks after fetching every row: maxRows still counts the full selection", async () => {
    const n = observationCalls().length;
    const args = { table: "47013NED", filters: { SoortMisdrijf: "*", RegioS: "*", Perioden: "*" }, measures: "Aangiften", top: 1 };
    const err = await call("cbs_query", { ...args, maxRows: 10 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolInputError);
    expect((err as ToolInputError).message).toContain("up to 18 rows");
    expect((err as ToolInputError).hint).toContain("v3 table");
    expect(observationCalls().length).toBe(n);
    // v4 ranks server-side: top bounds the rows
    const v4 = await call("cbs_query", { table: "03759ned", filters: { RegioS: "*", Leeftijd: "*" }, measures: "M000352", top: 5, maxRows: 10 });
    expect(v4.rijen.length).toBe(5);
  });
  test("a month the yearly table lacks is refused with the available periods", async () => {
    const err = await call("cbs_query", { table: "03759ned", period: "2024-03" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolInputError);
    expect((err as ToolInputError).hint).toBe("Available periods: years 2024JJ00 … 2026JJ00.");
  });
  test("bad input → ToolInputError with a hint", async () => {
    await expect(call("cbs_query", { table: "03759ned", filters: { Nope: "x" } })).rejects.toThrow(/no dimension nope/);
    await expect(call("cbs_query", { table: "03759ned", top: 3 })).rejects.toThrow(/one measure/);
    await expect(call("cbs_query", { table: "03759ned", filters: { RegioS: "@Utrecht (PV)" } })).rejects.toThrow(/ambiguous/);
    await expect(call("cbs_query", { table: "03759ned", period: "1990" })).rejects.toThrow(ToolInputError);
    await expect(call("cbs_query", { table: "03759ned", filters: "Geslacht" })).rejects.toThrow(/Dim=values/);
    const r = await outcome("cbs_query", { table: "03759ned", region: "Centrum-Noord" });
    expect(r.isError).toBe(true);
  });
  test("v3 (dataderden): padded keys, OR-ed eq, provisional periods, Feed paging over the row cap", async () => {
    const r = await call("cbs_query", { table: "47013NED", region: "Amsterdam", period: "2025-01,2025-02,2025", filters: { SoortMisdrijf: "1.1.1" } });
    expect(r.api).toBe("v3");
    expect(r.bron).toBe("https://dataderden.cbs.nl/ODataApi/OData/47013NED");
    expect(r.rijen.map((x) => [x.Perioden, x.geregistreerde_misdrijven])).toEqual([
      ["2025MM01", 100],
      ["2025MM02", 100],
      ["2025JJ00", 1200],
    ]);
    expect(r.voorlopig).toEqual(["2025JJ00"]);
    expect(decodeURIComponent(observationCalls().at(-1)?.url ?? "")).toContain("RegioS eq 'GM0363'"); // width 6: no padding needed
    const nl = await call("cbs_query", { table: "47013NED", region: "NL01", period: "2025-01", measures: "Aangiften" });
    expect(nl.vast.SoortMisdrijf).toBe("Totaal misdrijven (0.0.0)"); // default: the total code
    expect(nl.rijen).toEqual([{ aangiften: 5000 }]);
    expect(decodeURIComponent(observationCalls().at(-1)?.url ?? "")).toContain("RegioS eq 'NL01  '"); // padded
    // 2 kinds × 3 regions × 3 periods = 18 rows > fake cap 4 → ODataApi 500 → ODataFeed pages
    const big = await call("cbs_query", { table: "47013NED", filters: { SoortMisdrijf: "*", RegioS: "*", Perioden: "*" }, measures: "Aangiften" });
    expect(big.rijen.length).toBe(18);
    expect(calls.some((c) => c.url.includes("/ODataFeed/") && c.url.includes("%24skip=16"))).toBe(true);
  });
  test("a table where v4 lags v3 is served from v3 with a note", async () => {
    const r = await call("cbs_query", { table: "85322NED", filters: { Marges: "MW00000" }, measures: "Totaal slachtoffers" });
    expect(r.api).toBe("v3");
    expect(r.vast.Perioden).toBe("2025 (2025JJ00)");
    expect(r.let).toContain("lags");
    expect(r.rijen).toEqual([{ totaal_slachtoffers: 15 }]);
    expect(r.vast.RegioS).toBe("Nederland (NL01)");
  });
  test("upstream HTTP errors become isError results with the OData message", async () => {
    route = (url) => (url.hostname === "opendata.cbs.nl" ? json({ error: { message: "boom" } }, 400) : undefined);
    const r = await outcome("cbs_search_tables", { query: "x" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("upstream error");
  });
});

describe("cbs_raw", () => {
  test("v4 path with params; rows capped; only CBS hosts", async () => {
    const r = await call<{ url: string; aantal: number; rijen: unknown[] }>("cbs_raw", { path: "CBS/03759ned/Dimensions", params: { $select: "Identifier" } });
    expect(r.aantal).toBe(5);
    expect(r.url).toBe("https://datasets.cbs.nl/odata/v1/CBS/03759ned/Dimensions?$select=Identifier&$top=501");
    const p = await call<{ waarde: { Title: string } }>("cbs_raw", { path: "CBS/03759ned/Properties" });
    expect(p.waarde.Title).toContain("Bevolking");
    expect(calls.at(-1)?.url).not.toContain("top"); // not a collection: v4 answers 400 on $top
    // without $top the server is asked for one row beyond the limit, not a whole page
    const capped = await call<{ url: string; rijen: unknown[]; afgekapt?: boolean; let: string }>("cbs_raw", { path: "CBS/03759ned/LeeftijdCodes", limit: 10 });
    expect(capped.url).toEndWith("/LeeftijdCodes?$top=11");
    expect(capped.rijen.length).toBe(10);
    expect(capped.afgekapt).toBe(true);
    expect(capped.let).toContain("first 10 rows");
    // the caller's own $top is kept up to limit + 1, and cut to it above
    const own = await call<{ url: string; rijen: unknown[]; afgekapt?: boolean; let: string }>("cbs_raw", { path: "CBS/03759ned/LeeftijdCodes", params: { $top: 11 }, limit: 10 });
    expect(own.url).toEndWith("?$top=11");
    expect(own.afgekapt).toBe(true);
    expect(own.let).toContain("showing 10 of 11");
    const above = await call<{ url: string; let: string }>("cbs_raw", { path: "CBS/03759ned/LeeftijdCodes", params: { $top: 20 }, limit: 10 });
    expect(above.url).toEndWith("?$top=11");
    expect(above.let).toContain("first 10 rows");
    const all = await call<{ rijen: unknown[]; afgekapt?: boolean }>("cbs_raw", { path: "CBS/03759ned/GeslachtCodes" });
    expect(all.afgekapt).toBeUndefined();
    const q = await call<{ rijen: { Value: number }[] }>("cbs_raw", {
      path: "CBS/03759ned/Observations",
      params: "$filter=Measure eq 'M000352' and RegioS eq 'GM0363' and Geslacht eq 'T001038' and Leeftijd eq '10000' and BurgerlijkeStaat eq 'T001019' and Perioden eq '2026JJ00'&$select=Value",
    });
    expect(q.rijen).toEqual([{ Value: 8 * 2 * 106 * 3 }]);
    await expect(call("cbs_raw", { path: "https://example.com/x" })).rejects.toThrow(ToolInputError);
    await expect(call("cbs_raw", { path: "http://datasets.cbs.nl/odata/v1/CBS/x" })).rejects.toThrow(ToolInputError);
  });
  test("v3 URLs get $format=json; $top stays within the ODataApi row cap", async () => {
    await call("cbs_raw", { path: "https://dataderden.cbs.nl/ODataApi/OData/47013NED/TableInfos" });
    expect(calls.at(-1)?.url).toContain("$format=json");
    await call("cbs_raw", { path: "https://dataderden.cbs.nl/ODataApi/OData/47013NED/TypedDataSet", limit: 2 });
    expect(calls.at(-1)?.url).toContain("$top=3");
    // over the row cap (the fake caps 47013NED at 4): a ToolInputError pointing at $top/$filter or the ODataFeed
    const err = await call("cbs_raw", { path: "https://dataderden.cbs.nl/ODataApi/OData/47013NED/TypedDataSet", limit: 10_000 }).catch((e: unknown) => e);
    expect(calls.at(-1)?.url).toContain("$top=10000");
    expect(err).toBeInstanceOf(ToolInputError);
    expect((err as ToolInputError).hint).toContain("/ODataFeed/");
  });
  test("v3 limit at the row cap still detects a cut: $top stays at the cap, one row fewer is shown", async () => {
    route = () => json({ value: Array.from({ length: 10_000 }, (_, i) => ({ i })) });
    const page = calls;
    const r = await call<{ aantal: number; rijen: unknown[]; afgekapt?: boolean; let?: string }>("cbs_raw", {
      path: "https://opendata.cbs.nl/ODataApi/OData/03759ned/TypedDataSet",
      limit: 10_000,
    });
    expect(page.at(-1)?.url).toContain("$top=10000");
    expect(r.afgekapt).toBe(true);
    expect(r.aantal).toBe(9_999);
    expect(r.rijen.length).toBe(9_999);
    expect(r.let).toContain("the host gives no count");
  });
  describe("totals", () => {
    // cbs_raw reads through getJson without `cache:`: nothing is stored, so there is no cache key to migrate (a URL
    // that gained `$count=true` is simply a different request); the count rides on the same request
    type Raw = { url: string; aantal: number; rijen: unknown[]; afgekapt?: boolean; totaal?: number; let?: string };
    const OBS = "CBS/03759ned/Observations";
    const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ i }));
    const countOf = (url: string) => decodeURIComponent(url).split("$count=").length - 1;

    test("a cut v4 filtered Observations result carries totaal from the count; $count=true is sent once", async () => {
      route = () => json({ value: rows(4), "@odata.count": 108_210 });
      const r = await call<Raw>("cbs_raw", { path: OBS, params: { $filter: "RegioS eq 'GM0363'" }, limit: 3 });
      expect(calls.length).toBe(1);
      expect(countOf(calls[0]?.url ?? "")).toBe(1);
      expect(r.afgekapt).toBe(true);
      expect(r.totaal).toBe(108_210);
      expect(r.let).toBe("first 3 of 108210 rows: page with $skip=3 in params and a fixed $orderby (Id on Observations), or narrow with $filter/$select (or use cbs_query)");
    });
    test("an error beside the rows is an error, not a short list", async () => {
      route = () => json({ value: rows(2), error: { message: "time limit" } });
      await expect(call("cbs_raw", { path: OBS, limit: 3 })).rejects.toThrow("error in the answer from datasets.cbs.nl: time limit");
    });
    test("an uncut result keeps today's shape: no totaal from our count, one request", async () => {
      route = () => json({ value: rows(2), "@odata.count": 2 });
      const r = await call<Raw>("cbs_raw", { path: OBS, params: { $filter: "x eq 1" }, limit: 3 });
      expect(calls.length).toBe(1);
      expect(Object.keys(r)).toEqual(["url", "aantal", "rijen"]);
    });
    test("the caller's own $count=true is respected, not doubled, and its totaal shows even uncut", async () => {
      route = () => json({ value: rows(2), "@odata.count": 77 });
      const r = await call<Raw>("cbs_raw", { path: OBS, params: { $filter: "x eq 1", $count: "true" }, limit: 3 });
      expect(countOf(calls[0]?.url ?? "")).toBe(1);
      expect(r.totaal).toBe(77);
      expect(r.afgekapt).toBeUndefined();
    });
    test("the caller's $count=false: we add nothing", async () => {
      route = () => json({ value: rows(4) });
      const r = await call<Raw>("cbs_raw", { path: OBS, params: "$filter=x eq 1&$count=false", limit: 3 });
      expect(countOf(calls[0]?.url ?? "")).toBe(1);
      expect(calls[0]?.url).toContain("$count=false");
      expect(r.totaal).toBeUndefined();
      expect(r.let).toBe("first 3 rows, no count: narrow with $filter/$select, or page with $skip=3 and a fixed $orderby");
    });
    test("unfiltered Observations: no $count, and the note says why", async () => {
      route = () => json({ value: rows(4) });
      const r = await call<Raw>("cbs_raw", { path: OBS, limit: 3 });
      expect(calls[0]?.url).not.toContain("count");
      expect(r.totaal).toBeUndefined();
      expect(r.let).toBe("first 3 rows, no count without $filter: narrow with $filter/$select, or page with $skip=3 and a fixed $orderby (table size: rijen in cbs_table_info)");
    });
    test.each(["CBS/03759ned/RegioSCodes", "CBS/03759ned/Dimensions", "CBS/03759ned/Properties", "CBS/03759ned/Observations/$count"])("%s: no $count added", async (path) => {
      route = () => json({ value: rows(1) });
      await call("cbs_raw", { path, params: { $filter: "x eq 1" } });
      expect(calls[0]?.url).not.toContain("count=true");
    });
    test.each(["https://opendata.cbs.nl/ODataApi/OData/03759ned/Observations", "https://dataderden.cbs.nl/ODataFeed/OData/47013NED/Observations"])("v3 host %s: no count option, no totaal, the v3 note", async (path) => {
      route = () => json({ value: rows(4) });
      const r = await call<Raw>("cbs_raw", { path, params: { $filter: "x eq 1" }, limit: 3 });
      expect(calls[0]?.url).not.toContain("count");
      expect(r.totaal).toBeUndefined();
      expect(r.let).toBe("first 3 rows, the host gives no count: narrow with $filter/$select, or page with $skip=3 on the /ODataFeed/ URL (or use cbs_query)");
    });
    test("the caller's $skip=500 with limit 100: the note points at $skip=600", async () => {
      route = () => json({ value: rows(101), "@odata.count": 9_000 });
      const r = await call<Raw>("cbs_raw", { path: OBS, params: { $filter: "x eq 1", $skip: 500 }, limit: 100 });
      expect(r.let).toContain("$skip=600");
    });
  });
  test("a malformed %-escape in the path is an input error with a hint, not a URIError", async () => {
    for (const path of ["CBS/03759ned/Dimensions%E0%A4%A", "https://opendata.cbs.nl/ODataApi/OData/03759ned/Typed%ZZDataSet"]) {
      const err = await call("cbs_raw", { path }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ToolInputError);
      expect((err as ToolInputError).hint).toContain("%25");
    }
  });
});

describe("demographic shortcuts", () => {
  test("cbs_population: age bands summed from single years with pct (overlapping 95+ code ignored)", async () => {
    const r = await call("cbs_population", { regions: "Utrecht (PV)", ageBands: "0-17,18-64,65+", period: "2025" });
    expect(r.rijen).toEqual([
      { leeftijd: "0-17", bevolking_op_1_januari: 10 * 2 * 18 * 2, pct: 16.98 },
      { leeftijd: "18-64", bevolking_op_1_januari: 10 * 2 * 47 * 2, pct: 44.34 },
      { leeftijd: "65+", bevolking_op_1_januari: 10 * 2 * 41 * 2, pct: 38.68 },
    ]);
    expect(r.kolommen.pct?.id).toBe("berekend");
    expect(observationCalls().length).toBe(1);
  });
  test("cbs_population: overlapping bands each count every age in them; `tot` excludes the upper age", async () => {
    const r = await call("cbs_population", { regions: "Utrecht (PV)", ageBands: "65+,80+", period: "2025" });
    expect(r.rijen).toEqual([
      { leeftijd: "65+", bevolking_op_1_januari: 10 * 2 * 41 * 2, pct: 38.68 },
      { leeftijd: "80+", bevolking_op_1_januari: 10 * 2 * 26 * 2, pct: 24.53 },
    ]);
    // the same band twice ("65+,65+", "0-14,0 tot 15") is one row with the single count, not two doubled rows
    const dup = await call("cbs_population", { regions: "Utrecht (PV)", ageBands: "65+,65+", period: "2025" });
    expect(dup.rijen).toEqual([{ leeftijd: "65+", bevolking_op_1_januari: 10 * 2 * 41 * 2, pct: 38.68 }]);
    const same = await call("cbs_population", { regions: "Utrecht (PV)", ageBands: "0-14,0 tot 15", period: "2025" });
    expect(same.rijen.map((x) => [x.leeftijd, x.bevolking_op_1_januari])).toEqual([["0-14", 10 * 2 * 15 * 2]]);
    const tot = await call("cbs_population", { regions: "Utrecht (PV)", ageBands: "0 tot 18,18 t/m 64", period: "2025" });
    expect(tot.rijen.map((x) => [x.leeftijd, x.bevolking_op_1_januari])).toEqual([
      ["0-17", 10 * 2 * 18 * 2],
      ["18-64", 10 * 2 * 47 * 2],
    ]);
  });
  test("shortcuts refuse an oversized selection before fetching (maxRows)", async () => {
    const n = observationCalls().length;
    // 7 gemeenten × 3 years = 21 rows
    await expect(call("cbs_population", { level: "gemeente", period: "2024..2026", maxRows: 10 })).rejects.toThrow(/up to 21 rows.*maxRows 10/);
    // with bands: rows per band, not per single year: 7 × 3 × 2 bands
    await expect(call("cbs_population", { level: "gemeente", period: "2024..2026", ageBands: "0-17,65+", maxRows: 41 })).rejects.toThrow(/up to 42 rows/);
    // pyramid: regions × periods × bands (20 five-year bands + 100+)
    await expect(call("cbs_age_pyramid", { regions: "NL01,PV26", period: "2024,2025", maxRows: 80 })).rejects.toThrow(/up to 84 rows/);
    await expect(call("cbs_migration", { level: "gemeente", period: "2023..2024", maxRows: 1 })).rejects.toThrow(/maxRows 1/);
    await expect(call("cbs_neighbourhood", { within: "Amsterdam", maxRows: 1 })).rejects.toThrow(/maxRows 1/);
    expect(observationCalls().length).toBe(n);
    // top cuts a band ranking after the download: it does not lift the refusal (7 gemeenten × 1 band)
    await expect(call("cbs_population", { level: "gemeente", ageBands: "65+", top: 2, sortBy: "pct", maxRows: 6 })).rejects.toThrow(/up to 7 rows/);
    const top = await call("cbs_population", { level: "gemeente", ageBands: "65+", top: 2, sortBy: "pct", maxRows: 7 });
    expect(top.rijen.length).toBe(2);
  });
  test("cbs_population: age bands over two measures are refused before any data request", async () => {
    const n = observationCalls().length;
    const err = await call("cbs_population", { regions: "NL01", ageBands: "65+", measures: "Bevolking op 1 januari,Gemiddelde bevolking" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolInputError);
    expect((err as ToolInputError).message).toBe("age bands sum one measure");
    expect(observationCalls().length).toBe(n);
  });
  test("level wijk on a table without wijken is refused, not an empty result", async () => {
    const err = await call("cbs_population", { level: "wijk", within: "Utrecht" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolInputError);
    expect((err as ToolInputError).message).toBe("03759ned has no wijk codes");
    expect((err as ToolInputError).hint).toContain("cbs_neighbourhood");
  });
  test("cbs_population: rank gemeenten of a provincie by share of 65-plussers", async () => {
    const r = await call("cbs_population", { level: "gemeente", within: "Zeeland", ageBands: "65+", top: 2, sortBy: "pct" });
    expect(r.rijen).toEqual([
      { RegioS: "GM1695", RegioS_titel: "Noord-Beveland", leeftijd: "65+", bevolking_op_1_januari: 2 * 82 * 3, pct: 55.78 },
      { RegioS: "GM1714", RegioS_titel: "Sluis", leeftijd: "65+", bevolking_op_1_januari: 2 * 2 * 41 * 3, pct: 38.68 },
    ]);
  });
  test("cbs_population: sex alle splits men and women, each with its own total", async () => {
    const r = await call("cbs_population", { regions: "NL01", ageBands: "80+", sex: "alle" });
    expect(r.rijen.map((x) => [x.Geslacht, x.pct])).toEqual([
      ["3000", 24.53],
      ["4000", 24.53],
    ]);
    expect(uniform(r.rijen)).toBe(true);
  });
  test("cbs_population gemiddeldeLeeftijd: one row per region with mean and median age, no age column", async () => {
    const r = await call("cbs_population", { regions: "Utrecht (PV)", gemiddeldeLeeftijd: true, period: "2025" });
    // one person per single year 0..104 and 105+ (counted as 105.5): mean 53.0
    expect(r.rijen).toEqual([{ bevolking_op_1_januari: 2 * 10 * 106 * 2, gemiddeldeLeeftijd: 53, mediaanLeeftijd: 53 }]);
    expect(r.kolommen.gemiddeldeLeeftijd?.id).toBe("berekend");
    expect(r.kolommen.gemiddeldeLeeftijd?.titel).toContain("105");
    expect(r.let).toContain("105.5");
    expect(observationCalls().length).toBe(1);
    // the single years with the total (to check the sum) and "95 jaar of ouder" (for years without 95..104), in one call
    const url = decodeURIComponent(observationCalls().at(-1)?.url ?? "");
    expect(url).toContain("'10000'");
    expect(url).toContain("'p95'");
  });
  test("cbs_population gemiddeldeLeeftijd: rows planned per region (every gemeente fits), ranked on the mean", async () => {
    // 7 gemeenten planned (1 period): 7 rows, not 7 × 106 ages; the abolished GM0001 has no observations
    const all = await call("cbs_population", { level: "gemeente", gemiddeldeLeeftijd: true, maxRows: 7 });
    expect(all.rijen.length).toBe(6);
    expect(uniform(all.rijen)).toBe(true);
    const oldest = await call("cbs_population", { level: "gemeente", gemiddeldeLeeftijd: true, top: 1 });
    expect(oldest.rijen).toEqual([{ RegioS: "GM1695", RegioS_titel: "Noord-Beveland", bevolking_op_1_januari: 3 * 147 * 2, gemiddeldeLeeftijd: 62.1, mediaanLeeftijd: 69.3 }]);
    const youngest = await call("cbs_population", { level: "gemeente", within: "Zeeland", gemiddeldeLeeftijd: true, top: 1, ascending: true });
    expect(youngest.rijen.map((x) => [x.RegioS, x.gemiddeldeLeeftijd])).toEqual([["GM1714", 53]]);
  });
  test("cbs_population gemiddeldeLeeftijd: a year with 95+ instead of single years 95..104 uses it, with a note for that year", async () => {
    const r = await call("cbs_population", { regions: "Utrecht (PV)", gemiddeldeLeeftijd: true, period: "2024..2025" });
    // 2024: 0..94 one unit each, 95+ 11 units at 97.5: (4512.5 + 1072.5) / 106 = 52.7; 2025 as before
    expect(r.rijen.map((x) => [x.Perioden, x.bevolking_op_1_januari, x.gemiddeldeLeeftijd, x.mediaanLeeftijd])).toEqual([
      ["2024JJ00", 10 * 2 * 106, 52.7, 53],
      ["2025JJ00", 10 * 2 * 106 * 2, 53, 53],
    ]);
    expect(r.let).toContain("95+ counted as 97.5");
    expect(r.let).toContain("2024");
    expect(r.let).not.toContain("2025");
    const only2025 = await call("cbs_population", { regions: "Utrecht (PV)", gemiddeldeLeeftijd: true, period: "2025" });
    expect(only2025.let ?? "").not.toContain("95+");
  });
  test("cbs_population gemiddeldeLeeftijd: a missing age cell (dropped as an empty row) gives null, not a mean over the rest", async () => {
    const r = await call("cbs_population", { level: "gemeente", gemiddeldeLeeftijd: true, period: "2025" });
    const haag = r.rijen.find((x) => x.RegioS === "GM0518");
    expect(haag?.gemiddeldeLeeftijd).toBeNull();
    expect(haag?.bevolking_op_1_januari).toBe(6 * 2 * 106 * 2);
    expect(r.legeRijenWeggelaten).toBeUndefined();
    // ranking leaves it out and says so
    const ranked = await call("cbs_population", { level: "gemeente", gemiddeldeLeeftijd: true, period: "2025", ascending: true });
    expect(ranked.rijen.map((x) => x.RegioS)).not.toContain("GM0518");
    expect(ranked.rijen.map((x) => x.gemiddeldeLeeftijd)).toEqual([53, 53, 53, 53, 62.1]);
    expect(ranked.let).toContain("1 region without a mean age left out");
  });
  test("cbs_population gemiddeldeLeeftijd: top does not lift the maxRows refusal; sortBy is refused", async () => {
    const n = observationCalls().length;
    // 7 gemeenten × 3 years = 21 rows, whatever top asks
    await expect(call("cbs_population", { level: "gemeente", period: "2024..2026", gemiddeldeLeeftijd: true, top: 3, maxRows: 20 })).rejects.toThrow(/up to 21 rows/);
    const err = await call("cbs_population", { regions: "NL01", gemiddeldeLeeftijd: true, sortBy: "pct" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolInputError);
    expect(observationCalls().length).toBe(n);
  });
  test("cbs_population gemiddeldeLeeftijd: refused with ageBands or two measures, before any data request", async () => {
    const n = observationCalls().length;
    const bands = await call("cbs_population", { regions: "NL01", gemiddeldeLeeftijd: true, ageBands: "65+" }).catch((e: unknown) => e);
    expect(bands).toBeInstanceOf(ToolInputError);
    const two = await call("cbs_population", { regions: "NL01", gemiddeldeLeeftijd: true, measures: "Bevolking op 1 januari,Gemiddelde bevolking" }).catch((e: unknown) => e);
    expect(two).toBeInstanceOf(ToolInputError);
    expect(observationCalls().length).toBe(n);
  });
  test("cbs_population without bands: plain query with server-side top", async () => {
    const r = await call("cbs_population", { level: "gemeente", top: 1 });
    expect(r.rijen.map((x) => x.RegioS)).toEqual(["GM0363"]);
  });
  test("cbs_age_pyramid in a year without single years above 94: 95+ counts in the total, 95-99 and 100+ have no count", async () => {
    type P = { let?: string; piramides: { totaal: number; groepen: { leeftijd: string; mannen: number | null; vrouwen: number | null; pct: number | null }[] }[] };
    const r = await call<P>("cbs_age_pyramid", { regions: "Utrecht (PV)", period: "2024" });
    const p = r.piramides[0];
    // 0..94 one unit each plus 95+ (11 units), × 10 (Utrecht) per sex
    expect(p?.totaal).toBe(2 * 10 * (95 + 11));
    expect(p?.groepen[0]).toEqual({ leeftijd: "0-4", mannen: 50, vrouwen: 50, pct: 4.72 });
    expect(p?.groepen.slice(-2)).toEqual([
      { leeftijd: "95-99", mannen: null, vrouwen: null, pct: null },
      { leeftijd: "100+", mannen: null, vrouwen: null, pct: null },
    ]);
    expect(r.let).toMatch(/^2024: /);
    expect(r.let).toContain("95+");
    const later = await call<P>("cbs_age_pyramid", { regions: "Utrecht (PV)", period: "2025" });
    expect(later.let).toBeUndefined();
  });
  test("cbs_population gemiddeldeLeeftijd with one period: the open-class note names that period", async () => {
    const r = await call("cbs_population", { regions: "Utrecht (PV)", gemiddeldeLeeftijd: true, period: "2024" });
    expect(r.let).toContain("2024: no single years above 94");
    expect(r.let).not.toContain("this period");
  });
  test("cbs_age_pyramid: men/women per band, shares of the total", async () => {
    const r = await call<{ tabel: string; periode: string; piramides: { regio: string; code: string; totaal: number; groepen: Record<string, unknown>[] }[] }>("cbs_age_pyramid", {
      regions: "Utrecht",
      bandWidth: 25,
    });
    expect(Object.keys(r)).toEqual(["tabel", "bron", "gewijzigd", "periode", "piramides", "voorlopig"]);
    expect(r.periode).toBe("2026 (2026JJ00)");
    const p = r.piramides[0];
    expect(p).toMatchObject({ regio: "Utrecht (gemeente)", code: "GM0344", totaal: 4 * 106 * 3 * 2 });
    expect(p?.groepen.map((g) => g.leeftijd)).toEqual(["0-24", "25-49", "50-74", "75-99", "100+"]);
    expect(p?.groepen[0]).toEqual({ leeftijd: "0-24", mannen: 4 * 25 * 3, vrouwen: 4 * 25 * 3, pct: 23.58 });
    expect(p?.groepen[4]).toEqual({ leeftijd: "100+", mannen: 4 * 6 * 3, vrouwen: 4 * 6 * 3, pct: 5.66 });
  });
  test("a name shared by an abolished gemeente and a provincie resolves to the current region", async () => {
    const r = await call<{ piramides: { code: string; totaal: number }[] }>("cbs_age_pyramid", { regions: "Zeeland", bandWidth: 50 });
    expect(r.piramides.map((p) => p.code)).toEqual(["PV29"]);
    expect(r.piramides[0]?.totaal).toBe(5 * 2 * 106 * 3);
    // the abolished code is still reachable by code
    const old = await call("cbs_query", { table: "03759ned", region: "GM0001", period: "2024", measures: "M000352" });
    expect(old.vast.RegioS).toBe("Zeeland (GM0001)");
  });
  test("cbs_age_pyramid: several periods give one pyramid each", async () => {
    const r = await call<{ periode?: string; piramides: { periode?: string }[] }>("cbs_age_pyramid", { regions: "NL01", period: "2024,2025" });
    expect(r.periode).toBeUndefined();
    expect(r.piramides.map((p) => p.periode)).toEqual(["2024 (2024JJ00)", "2025 (2025JJ00)"]);
  });
  test("cbs_origin: top of the herkomst hierarchy with pct of the total", async () => {
    const r = await call("cbs_origin", { regions: "Rotterdam,Amsterdam" });
    const rot = r.rijen.filter((x) => x.RegioS === "GM0599").map((x) => [x.Herkomstland, x.pct]);
    expect(rot).toEqual([
      ["T001040", 100],
      ["1012600", 40],
      ["2012605", 60],
      ["H007933", 15],
      ["H008859", 45],
    ]);
    expect(uniform(r.rijen)).toBe(true);
    const turk = await call("cbs_origin", { regions: "NL01", countries: "Turkije" }); // total added for pct
    expect(turk.rijen.map((x) => [x.Herkomstland, x.pct])).toEqual([
      ["T001040", 100],
      ["H008766", 5],
    ]);
    const all = await call("cbs_origin", { regions: "NL01", countries: "*" }); // like detail, not "T001040,*"
    const detail = await call("cbs_origin", { regions: "NL01", detail: true });
    expect(all.rijen).toEqual(detail.rijen);
    expect(all.kolommen.pct?.id).toBe("berekend");
    const ranked = await call("cbs_origin", { level: "gemeente", countries: "Turkije", top: 2 });
    expect(ranked.vast.Herkomstland).toBe("Turkije (H008766)");
    expect(ranked.kolommen.pct).toBeUndefined();
    expect(ranked.rijen.every((x) => !("pct" in x))).toBe(true);
  });
  test("cbs_migration: components + computed saldo's (null when a component is missing)", async () => {
    const r = await call("cbs_migration", { regions: "Amsterdam", period: "2023..2024" });
    expect(r.rijen.map((x) => [x.Perioden, x.saldo_buitenlandse_migratie, x.saldo_binnenlandse_verhuizingen])).toEqual([
      ["2023JJ00", null, -5000],
      ["2024JJ00", 10_000, -5000],
    ]);
    expect(r.kolommen.saldo_buitenlandse_migratie?.id).toBe("berekend");
    expect(uniform(r.rijen)).toBe(true);
    const one = await call("cbs_migration", { level: "gemeente", measures: "Immigratie", top: 1 });
    expect(one.kolommen.saldo_buitenlandse_migratie).toBeUndefined();
  });
  test("cbs_migration_by_country: totals + continents by default, nationality table, warning note", async () => {
    const r = await call("cbs_migration_by_country", { period: "2024" });
    expect(r.tabel).toBe("85468NED");
    expect(r.rijen.map((x) => x.Geboorteland)).toEqual(["T001175", "G008691", "G008806", "G2", "G3"]); // not G6 Nederlands-Nieuw-Guinea
    const every = await call("cbs_migration_by_country", { period: "2024", countries: "*", measures: "Immigratie" });
    expect(every.rijen.length).toBe(8);
    expect(r.rijen[0]).toMatchObject({ immigratie: 30_000, emigratie_inclusief_administratieve_c: 20_000, migratiesaldo_inclusief_administratie: 10_000 });
    expect(r.let).toContain("don't sum");
    const nat = await call("cbs_migration_by_country", { by: "nationaliteit", regions: "Amsterdam", countries: "Syrië", measures: "Immigratie" });
    expect(nat.tabel).toBe("85451NED");
    expect(nat.vast.Nationaliteit).toBe("Syrië (G5)");
    expect(nat.rijen).toEqual([{ immigratie: 240 }]);
  });
});

describe("cbs_search_tables deep", () => {
  const tables: FakeTable[] = [
    { ...KWB_2025, id: "11111NED", title: "Zonnestroom" },
    { ...KWB_2025, id: "22222NED", title: "Energie", description: "onder meer zonnestroom" },
  ];
  test("description matches added to title matches are said", async () => {
    route = fakeCbs(tables);
    const r = await call<{ let: string; tabellen: { id: string }[] }>("cbs_search_tables", { query: "zonnestroom", deep: true });
    expect(r.tabellen.map((x) => x.id)).toEqual(["11111NED", "22222NED"]);
    expect(r.let).toBe("1 title match, then 1 whose description matches.");
  });
  test("a plain title search has no note", async () => {
    route = fakeCbs(tables);
    expect(Array.isArray(await call("cbs_search_tables", { query: "zonnestroom" }))).toBe(true);
  });
});

describe("cells counted before reading", () => {
  /** The columns the size check counted for the call's own query, and the keys of the rows it answered. */
  async function columns(name: string, input: Record<string, unknown>): Promise<{ counted: number; answered: number }> {
    const original = queryModule.planWithin;
    let counted: number | undefined;
    const spy = spyOn(queryModule, "planWithin").mockImplementation((q, maxRows, shape = {}) =>
      Effect.tap(original(q, maxRows, shape), (p) => Effect.sync(() => (counted ??= queryModule.countedColumns(q, p, shape)))),
    );
    try {
      const r = await call<Result>(name, input);
      expect(r.rijen.length).toBeGreaterThan(0);
      let answered = 0;
      for (const row of r.rijen) answered = Math.max(answered, Object.keys(row).length);
      return { counted: counted ?? 0, answered };
    } finally {
      spy.mockRestore();
    }
  }

  const ZEELAND = { table: "03759ned", level: "gemeente", within: "Zeeland", measures: "M000352" };
  const UTRECHT = { regions: "Utrecht (PV)", level: "gemeente" };
  const SUMMED = { table: "85999NED", measures: "M1", aggregateTo: "veiligheidsregio" };

  test.each([
    ["a plain query", "cbs_query", { ...ZEELAND, period: "2025" }],
    ["a trend", "cbs_query", { ...ZEELAND, period: "2024..2025" }],
    ["rates with a trend", "cbs_query", { ...ZEELAND, period: "2024..2025", perInhabitant: true }],
    ["ranked rates", "cbs_query", { ...ZEELAND, period: "2025", perInhabitant: true, top: 2, minInhabitants: 0 }],
    ["summed regions", "cbs_query", { ...SUMMED, period: "2025,2026" }],
    ["summed regions of one gemeente", "cbs_query", { ...SUMMED, region: "GM0344", period: "2026" }],
    ["rates of summed regions", "cbs_query", { ...SUMMED, period: "2025,2026", perInhabitant: true }],
    ["a comparison", "cbs_query", { ...ZEELAND, period: "2025", compareTo: "2024" }],
    ["a comparison of rates", "cbs_query", { ...ZEELAND, period: "2025", compareTo: "2024", perInhabitant: true }],
    ["a comparison of summed regions", "cbs_query", { ...SUMMED, period: "2026", compareTo: "2025" }],
    ["age bands", "cbs_population", { ...UTRECHT, ageBands: "0-17,65+", period: "2024..2025" }],
    ["age bands compared", "cbs_population", { ...UTRECHT, ageBands: "65+", period: "2025", compareTo: "2024" }],
    ["a mean age", "cbs_population", { ...UTRECHT, gemiddeldeLeeftijd: true, period: "2024..2025" }],
    ["a mean age compared", "cbs_population", { ...UTRECHT, gemiddeldeLeeftijd: true, period: "2025", compareTo: "2024" }],
    ["population compared", "cbs_population", { ...UTRECHT, period: "2025", compareTo: "2024" }],
    ["shares by origin", "cbs_origin", { regions: "Rotterdam,Amsterdam" }],
    ["migration saldos", "cbs_migration", { level: "gemeente", period: "2023..2024", measures: "Immigratie,Emigratie" }],
    ["migration by country", "cbs_migration_by_country", { level: "gemeente" }],
    // the gemeente name of a wijk is a measure of the table, so it is counted with the others
    ["wijken of a gemeente with their gemeente name", "cbs_neighbourhood", { within: "Amsterdam", year: "2026" }],
  ])("%s: a row has no more columns than were counted", async (_n, name, input) => {
    const { counted, answered } = await columns(name, input);
    expect(answered).toBeLessThanOrEqual(counted);
  });
});

describe("cbs_neighbourhood", () => {
  test("profile from the newest table, WOZ and income filled from the previous year", async () => {
    const r = await call<Result & { jaar: string; aangevuld?: string }>("cbs_neighbourhood", { areas: "Jordaan" });
    expect(r.tabel).toBe("86358NED");
    expect(r.jaar).toBe("2026");
    expect(r.vast.WijkenEnBuurten).toBe("Jordaan (WK0363AB)");
    expect(r.rijen).toEqual([
      { gemeentenaam: "Amsterdam", aantal_inwoners: 19_355, gemiddelde_woz_waarde_van_woningen: 556, gemiddeld_inkomen_per_inwoner: 45.8 },
    ]);
    expect(r.kolommen.aantal_inwoners?.jaar).toBe("2026");
    expect(r.kolommen.gemiddelde_woz_waarde_van_woningen?.jaar).toBe("2025");
    expect(r.aangevuld).toContain("86165NED (2025)");
  });
  test.each([
    ["filling from an older table", { areas: "Jordaan" }],
    ["ranking on an older table", { within: "Utrecht", level: "buurt", rankBy: "Gemiddelde WOZ-waarde van woningen", top: 2 }],
  ])("%s reads each code list and that table's metadata once", async (_n, input) => {
    const keys: string[] = [];
    const spy = Effect.flatMap(Cache, (real) => Effect.provideService(callE("cbs_neighbourhood", input), Cache, { cached: (r, f) => (keys.push(r.key), real.cached(r, f)), peek: real.peek }));
    await session.run(drive(spy));
    const older = keys.filter((k) => k.includes("86165NED"));
    expect(older.length).toBeGreaterThan(0);
    expect(older).toEqual([...new Set(older)]);
  });
  test("ambiguous name → ToolInputError; within a gemeente resolves it", async () => {
    await expect(call("cbs_neighbourhood", { areas: "Binnenstad" })).rejects.toThrow(/ambiguous/);
    const r = await call<Result>("cbs_neighbourhood", { areas: "Binnenstad", within: "Utrecht", measures: "Aantal inwoners" });
    expect(r.vast.WijkenEnBuurten).toBe("Binnenstad (WK034401)");
  });
  test("ranking falls back to the newest table with values", async () => {
    const r = await call<Result & { jaar: string }>("cbs_neighbourhood", { within: "Utrecht", level: "buurt", rankBy: "Gemiddelde WOZ-waarde van woningen", top: 2 });
    expect(r.tabel).toBe("86165NED");
    expect(r.jaar).toBe("2025");
    expect(r.rijen.map((x) => [x.WijkenEnBuurten, x.gemiddelde_woz_waarde_van_woningen])).toEqual([
      ["BU03440532", 1136],
      ["BU03441041", 1093],
    ]);
    expect(r.let).toContain("no values for this yet");
  });
  test.each([
    ["one still empty", "Aantal inwoners,Gemiddelde WOZ-waarde van woningen", { aantal_inwoners: 19_355, gemiddelde_woz_waarde_van_woningen: 556 }],
    ["one not in the newest table", "Aantal inwoners,Gemiddeld inkomen per inwoner", { aantal_inwoners: 19_355, gemiddeld_inkomen_per_inwoner: 45.8 }],
    ["none in the newest table", "Gemiddeld inkomen per inwoner", { gemiddeld_inkomen_per_inwoner: 45.8 }],
  ])("explicit measures are filled from the older table: %s", async (_n, measures, row) => {
    const r = await call<Result & { jaar: string; aangevuld?: string; let?: string }>("cbs_neighbourhood", { areas: "Jordaan", measures });
    expect(r.rijen).toEqual([row]);
    const older = Object.keys(row).at(-1) as string;
    expect(r.kolommen[older]?.jaar).toBe("2025");
    expect(`${r.aangevuld ?? ""} ${r.let ?? ""}`).toContain("86165NED");
  });
  test("a measure only two tables back is found when the table in between has nothing to add", async () => {
    const older: FakeTable = {
      ...KWB_2025,
      id: "85984NED",
      title: "Kerncijfers wijken en buurten 2024",
      measures: [{ id: "M000300", title: "Personen per soort uitkering; Bijstand", group: "Sociale zekerheid" }],
      value: () => 1_200,
    };
    route = fakeCbs([...ALL_TABLES, older]);
    const r = await call<Result & { aangevuld?: string }>("cbs_neighbourhood", { areas: "Jordaan", measures: "Aantal inwoners,Personen per soort uitkering; Bijstand" });
    expect(r.rijen).toEqual([{ aantal_inwoners: 19_355, personen_per_soort_uitkering_bijstand: 1_200 }]);
    expect(r.aangevuld).toContain("85984NED (2024)");
  });
  test("measures the newest table answers cost no older metadata", async () => {
    await call("cbs_neighbourhood", { areas: "Jordaan", measures: "Aantal inwoners" });
    expect(calls.filter((c) => c.url.includes("86165NED"))).toEqual([]);
  });
  test("maxRows also holds for measures that only an older table has", async () => {
    const input = { within: "Amsterdam", measures: "Gemiddeld inkomen per inwoner", maxRows: 1 };
    await expect(call("cbs_neighbourhood", input)).rejects.toThrow(/2 rows \(more than maxRows 1\)/);
  });
  /** The ranking with every read of the older table's values failing for `reason`. */
  function olderFails(reason: "overloaded" | "status"): Promise<Result & { jaar: string }> {
    const failure = new UpstreamError({ source: "cbs", status: 500, message: `older values: ${reason}`, reason });
    const input = { within: "Utrecht", level: "buurt", rankBy: "Gemiddelde WOZ-waarde van woningen", top: 2 };
    const spy = Effect.flatMap(Cache, (real) =>
      Effect.provideService(callE("cbs_neighbourhood", input), Cache, {
        cached: (r, f) => (r.key.includes("86165NED/Observations") ? Effect.fail(failure) : real.cached(r, f)),
        peek: real.peek,
      }),
    );
    return session.run(drive(spy)) as Promise<Result & { jaar: string }>;
  }
  test("a busy answer for an older table reaches the caller", async () => {
    await expect(olderFails("overloaded")).rejects.toThrow("older values: overloaded");
  });
  test("an older table that the source does not answer is skipped", async () => {
    const r = await olderFails("status");
    expect(r.tabel).toBe("86358NED");
  });
  test("a measure no table has is still refused", async () => {
    await expect(call("cbs_neighbourhood", { areas: "Jordaan", measures: "Aantal inwoners,Zonnepanelen" })).rejects.toThrow(/no measure matches "Zonnepanelen" in 86358NED/);
  });
  test("listing wijken of a gemeente; top without rankBy is refused", async () => {
    const r = await call<Result>("cbs_neighbourhood", { within: "Amsterdam", measures: "Aantal inwoners" });
    expect(r.rijen.map((x) => x.WijkenEnBuurten)).toEqual(["WK0363AB", "WK036301"]);
    await expect(call("cbs_neighbourhood", { within: "Amsterdam", top: 3 })).rejects.toThrow(/rankBy/);
    await expect(call("cbs_neighbourhood", {})).rejects.toThrow(ToolInputError);
  });
});

describe("cbs_region", () => {
  test("a gemeente's regions; the future-year table is ignored", async () => {
    const r = await call<Record<string, unknown>>("cbs_region", { name: "Utrecht" });
    expect(r).toMatchObject({
      code: "GM0344",
      naam: "Utrecht (gemeente)",
      provincies: { code: "PV26", naam: "Utrecht" },
      veiligheidsregio_s: { code: "VR09", naam: "Utrecht" },
      ggd_regio_s: { code: "GG2514", naam: "GGD Regio Utrecht" },
      inwonertal: 378_000,
      tabel: "86247NED",
    });
    expect(calls.some((c) => c.url.includes("99999NED"))).toBe(false);
  });
  test("members of a veiligheidsregio / GGD with summed inwoners", async () => {
    const vr = await call<Record<string, unknown>>("cbs_region", { name: "VR13" });
    expect(vr).toMatchObject({ soort: "veiligheidsregio's", code: "VR13", naam: "Amsterdam-Amstelland", aantal: 2, inwoners: 1_035_000 });
    const ggd = await call<Record<string, unknown>>("cbs_region", { name: "GGD Regio Utrecht" });
    expect(ggd).toMatchObject({ code: "GG2514", gemeenten: [{ code: "GM0344", naam: "Utrecht (gemeente)" }, { code: "GM0307", naam: "Amersfoort" }] });
    const pv = await call<Record<string, unknown>>("cbs_region", { name: "Utrecht (PV)" });
    expect(pv).toMatchObject({ soort: "provincies", code: "PV26", aantal: 2 });
    // the suffix picks the region type: the veiligheidsregio, not the provincie of the same name
    const vrU = await call<Record<string, unknown>>("cbs_region", { name: "Utrecht (VR)" });
    expect(vrU).toMatchObject({ soort: "veiligheidsregio's", code: "VR09", aantal: 2 });
    expect(vrU.ookGevonden).toBeUndefined();
    await expect(call("cbs_region", { name: "Utrecht (CR)" })).rejects.toThrow(ToolInputError);
    await expect(call("cbs_region", { name: "Atlantis" })).rejects.toThrow(ToolInputError);
  });
  test("place-name variants resolve through base(): 's-Hertogenbosch typed without apostrophe, Ljouwert for Leeuwarden (issue #72)", async () => {
    const row = { PV0001: "PV30", PV0002: "Noord-Brabant", VR0001: "VR19", VR0002: "Brabant-Noord", GG0001: "GG2001", GG0002: "GGD Hart voor Brabant", INW: 160_000 };
    const fryslan = { PV0001: "PV21", PV0002: "Fryslân", VR0001: "VR01", VR0002: "Fryslân", GG0001: "GG2101", GG0002: "GGD Fryslân", INW: 125_000 };
    const table = gebiedenTable("85000NED", "2024", { ...GEBIEDEN_ROWS, GM0796: row, GM0080: fryslan }, [
      { id: "GM0796", title: "'s-Hertogenbosch" },
      { id: "GM0080", title: "Leeuwarden" },
    ]);
    route = fakeCbs([...ALL_TABLES, table]);
    const bosch = await call<Record<string, unknown>>("cbs_region", { name: "s Hertogenbosch", year: "2024" });
    expect(bosch).toMatchObject({ code: "GM0796", naam: "'s-Hertogenbosch", provincies: { code: "PV30", naam: "Noord-Brabant" } });
    const lwd = await call<Record<string, unknown>>("cbs_region", { name: "Ljouwert", year: "2024" });
    expect(lwd).toMatchObject({ code: "GM0080", naam: "Leeuwarden", provincies: { code: "PV21" } });
  });
  describe("gemeenten of one name", () => {
    const BERGENS: [string, [string, string][]][] = [
      ["2026", [["GM0373", "Bergen (NH.)"], ["GM0893", "Bergen (L.)"]]],
      ["2027", [["GM0373", "Bergen (NH)"], ["GM0893", "Bergen (LI)"]]],
    ];
    const withBergens = (gemeenten: [string, string][]) => {
      const row = { PV0001: "PV27", PV0002: "Noord-Holland", INW: 30_000 };
      const rows = Object.fromEntries(gemeenten.map(([code]) => [code, row]));
      route = fakeCbs([...ALL_TABLES, gebiedenTable("85000NED", "2024", { ...GEBIEDEN_ROWS, ...rows }, gemeenten.map(([id, title]) => ({ id, title })))]);
    };
    test.each(BERGENS)("in the spelling of %s, the suffix picks one with or without its dots", async (_year, gemeenten) => {
      withBergens(gemeenten);
      for (const [name, code] of [["Bergen (NH)", "GM0373"], ["Bergen (NH.)", "GM0373"], ["Bergen (L)", "GM0893"], ["Bergen (L.)", "GM0893"], ["Bergen (LI)", "GM0893"]])
        expect(await call<Record<string, unknown>>("cbs_region", { name, year: "2024" })).toMatchObject({ code });
      const both = await call<{ gemeenten: { code: string }[] }>("cbs_region", { name: "Bergen", year: "2024" });
      expect(both.gemeenten.map((g) => g.code)).toEqual(["GM0373", "GM0893"]);
    });
    test("cbs_codes finds the suffix with or without its dots, and a dot outside brackets still counts", async () => {
      withBergens(BERGENS[0]![1]);
      const found = async (search: string) => (await call<{ codes: { id: string }[] }>("cbs_codes", { table: "85000NED", dimension: "RegioS", search })).codes.map((c) => c.id);
      for (const search of ["Bergen (NH)", "Bergen (NH.)", "NH."]) expect(await found(search)).toEqual(["GM0373"]);
      expect(await found("Bergen (LI)")).toEqual(["GM0893"]);
      expect(await found("Bergen")).toEqual(["GM0373", "GM0893"]);
    });
  });
  test("no name: every gemeente with its provincie; cached (second call 0 requests)", async () => {
    const r = await call<{ gemeenten: Record<string, unknown>[] }>("cbs_region", {});
    expect(r.gemeenten[0]).toEqual({ code: "GM0344", naam: "Utrecht (gemeente)", provincie: "Utrecht" });
    const n = calls.length;
    await call("cbs_region", { name: "Amsterdam" });
    expect(calls.length).toBe(n);
  });
});

describe("cbs_region: Gebieden in Nederland before 2013 (v3)", () => {
  test.each([
    ["2012", "81498NED"],
    ["2002", "60049GIN"],
    ["1996", "GIR96"],
  ])("%s (%s): gemeenten with GM, PV and CR codes", async (year, id) => {
    const r = await call<Record<string, unknown>>("cbs_region", { name: "Utrecht (PV)", year });
    expect(r).toMatchObject({ soort: "provincies", code: "PV26", naam: "Utrecht", aantal: 2, inwoners: 400_000 });
    expect(r.gemeenten).toEqual([{ code: "GM0344", naam: "Utrecht" }, { code: "GM0307", naam: "Amersfoort" }]);
    const cr = await call<Record<string, unknown>>("cbs_region", { name: "CR23", year });
    expect(cr).toMatchObject({ soort: "corop gebieden", code: "CR23", aantal: 1 });
    expect(JSON.stringify(r)).toContain(id);
  });
  test("a v4 500 on Observations is an error, not a fallback to v3", async () => {
    const inner = route;
    route = (u, c) => (u.hostname === "datasets.cbs.nl" && u.pathname.endsWith("/86059NED/Observations") ? new Response("{}", { status: 500 }) : inner(u, c));
    const e = await call("cbs_region", { year: "2025" }).catch((x: unknown) => x);
    expect(e).toMatchObject({ _tag: "UpstreamError", status: 500 });
    expect(calls.some((c) => c.url.includes("/TypedDataSet"))).toBe(false);
  });
  test("safety net: a 2013+ table whose v4 Observations 404 is read through v3, rows normalised", async () => {
    // 2025 served like an old table: v4 metadata fine, Observations 404, the data on v3
    route = fakeCbs(ALL_TABLES.map((t) => (t.id === "86059NED" ? { ...GEBIEDEN_2012, id: t.id, title: t.title } : t)));
    const r = await call<Record<string, unknown>>("cbs_region", { name: "Utrecht (PV)", year: "2025" });
    expect(r).toMatchObject({ code: "PV26", aantal: 2 });
    expect(r.gemeenten).toEqual([{ code: "GM0344", naam: "Utrecht" }, { code: "GM0307", naam: "Amersfoort" }]);
    expect(calls.some((c) => c.url.includes("opendata.cbs.nl") && c.url.includes("86059NED") && c.url.includes("TypedDataSet"))).toBe(true);
  });
  test("cached under the same key as the 2013+ years: the second call makes no request", async () => {
    await call("cbs_region", { year: "2012" });
    expect(await session.run(Effect.flatMap(CacheStore, (st) => st.get("cbs", "gebieden:81498NED")))).not.toBeNull();
    const n = calls.length;
    await call("cbs_region", { name: "Amersfoort", year: "2012" });
    expect(calls.length).toBe(n);
  });
});

describe("Effect port", () => {
  test.each(source.tools.map((t) => [t.name, t] as const))("%s: input schema parity with 0.2.0", (_name, t) => {
    expectParity(t);
  });
  test("filters and params are records whose values are checked", () => {
    function decodes(name: string, input: unknown): boolean {
      return Schema.decodeUnknownExit(tool(name).parameters as unknown as Schema.Decoder<unknown>)(input)._tag === "Success";
    }
    expect(decodes("cbs_query", { table: "x", filters: { Geslacht: "3000" } })).toBe(true);
    expect(decodes("cbs_query", { table: "x", filters: "Geslacht=3000" })).toBe(true);
    expect(decodes("cbs_query", { table: "x", filters: { Geslacht: 3000 } })).toBe(false);
    expect(decodes("cbs_raw", { path: "x", params: { $top: 5, $filter: "a" } })).toBe(true);
    expect(decodes("cbs_raw", { path: "x", params: { $top: true } })).toBe(false);
    expect(decodes("cbs_raw", { path: "x", params: { $top: Number.NaN } })).toBe(false);
    expect(decodes("cbs_methodology", { table: "x", section: 2 })).toBe(true);
    expect(decodes("cbs_methodology", { table: "x", section: Number.POSITIVE_INFINITY })).toBe(false);
    expect(decodes("cbs_region", { year: "24" })).toBe(false);
  });
  test("tools/list bytes on the wire stay within the source's tool-size budget", async () => {
    const { names, bytes } = await wireToolsOf("cbs");
    expect(names).toEqual(source.tools.map((t) => t.name));
    expect(bytes).toBeLessThanOrEqual(BUDGETS.cbs as number);
  });
  /**
   * Every tool and whether one of its handler's code paths can run an observation query (query.ts `run` →
   * Observations / TypedDataSet, or cbs_raw's GET of any CBS path) on the CBS route (http.ts: 120 s, 64 MiB).
   */
  const REACHES_OBSERVATIONS: Record<string, boolean> = {
    cbs_search_tables: false, // catalog and v4 descriptions
    cbs_table_info: false, // metadata and code lists
    cbs_codes: false, // metadata and code lists
    cbs_methodology: false, // Properties / TableInfos
    cbs_query: true,
    cbs_raw: true, // any path, Observations included
    cbs_population: true,
    cbs_age_pyramid: true,
    cbs_origin: true,
    cbs_migration: true,
    cbs_migration_by_country: true,
    cbs_neighbourhood: true,
    cbs_region: true, // Gebieden in Nederland is read with run()
  };
  test("deadline: 180 s exactly for the tools that can run an observation query, the default 60 s for the rest", () => {
    expect(Object.keys(REACHES_OBSERVATIONS).sort()).toEqual(source.tools.map((t) => t.name).sort());
    for (const t of source.tools) {
      if (REACHES_OBSERVATIONS[t.name]) expect(t.deadlineSeconds, t.name).toBe(180);
      else expect(t.deadlineSeconds, t.name).toBeUndefined();
    }
    expect(CBS_TIMEOUT_MS).toBe(120_000);
    expect(CBS_MAX_BYTES).toBe(64 * 1024 * 1024);
  });
  test("metadata is used only while its Modified matches the catalog's (CacheRoute.valid)", async () => {
    const title = (await call<{ titel: string }>("cbs_table_info", { table: "03759ned" })).titel;
    const metaCalls = () => calls.filter((c) => c.url.includes("/03759ned/Properties")).length;
    expect(metaCalls()).toBe(1);
    const stored = await session.run(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        const row = yield* store.get("cbs", "meta:v4:03759ned");
        expect(row).toBeDefined();
        return row!;
      }),
    );
    // same Modified, other title: the stored row is used as is
    const same = { ...JSON.parse(stored.read()!), title: "Stored copy" };
    await session.run(Effect.flatMap(CacheStore, (s) => s.put("cbs", { ...stored, body: JSON.stringify(same) })));
    expect((await call<{ titel: string }>("cbs_table_info", { table: "03759ned" })).titel).toBe("Stored copy");
    expect(metaCalls()).toBe(1);
    // an older Modified (the table changed upstream): refetched although still fresh
    const old = { ...same, stamp: "2000-01-01T00:00:00" };
    await session.run(Effect.flatMap(CacheStore, (s) => s.put("cbs", { ...stored, body: JSON.stringify(old) })));
    expect((await call<{ titel: string }>("cbs_table_info", { table: "03759ned" })).titel).toBe(title);
    expect(metaCalls()).toBe(2);
  });
  test("a second publication on the same day invalidates the stored metadata", async () => {
    // the catalog says 12:30 on the day the stored row was made at 00:00
    route = fakeCbs(ALL_TABLES.map((t) => (t.id === "03759ned" ? { ...t, time: "12:30:00" } : t)));
    await call("cbs_table_info", { table: "03759ned" });
    const metaCalls = () => calls.filter((c) => c.url.includes("/03759ned/Properties")).length;
    expect(metaCalls()).toBe(1);
    const stored = await session.run(Effect.flatMap(CacheStore, (st) => st.get("cbs", "meta:v4:03759ned")));
    const body = JSON.parse(stored!.read()!) as { stamp: string; modified: string };
    expect(body.stamp).toMatch(/^2026-06-01T12:30:00/);
    expect(body.modified).toBe("2026-06-01");
    await call("cbs_table_info", { table: "03759ned" });
    expect(metaCalls()).toBe(1);
    const earlier = { ...body, stamp: "2026-06-01T00:00:00+01:00" };
    await session.run(Effect.flatMap(CacheStore, (st) => st.put("cbs", { ...stored!, body: JSON.stringify(earlier) })));
    await call("cbs_table_info", { table: "03759ned" });
    expect(metaCalls()).toBe(2);
  });
  test("a stored code list past its TTL answers an upstream 503, with a stale line", async () => {
    const input = { table: "85458NED", dimension: "Herkomstland", search: "turk" };
    const first = await outcome("cbs_codes", input);
    expect(first.isError).toBe(false);
    await session.run(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        const row = yield* store.get("cbs", "codes2:v4:85458NED:Herkomstland");
        expect(row).toBeDefined();
        const now = Date.now();
        yield* store.put("cbs", { ...row!, body: row!.read()!, fetchedAt: now - 40 * 86_400_000, freshUntil: now - 10 * 86_400_000, staleUntil: now + 86_400_000 });
      }),
    );
    route = () => new Response("down", { status: 503 });
    const second = await outcome("cbs_codes", input);
    expect(second.isError).toBe(false);
    expect(second.text).toBe(first.text);
    expect(second.stale).toHaveLength(1);
    expect(second.stale[0]).toMatch(/^stale: cbs data from .*HTTP 503/);
  });
  test("the parsed catalog is kept in memory: a second tool call reads no catalog", async () => {
    await call("cbs_search_tables", { query: "bevolking" });
    const n = calls.length;
    await call("cbs_table_info", { table: "03759ned" });
    expect(calls.slice(n).some((c) => c.url.includes("ODataCatalog") || c.url.endsWith("/CBS/Datasets?$select=Identifier%2CModified%2CStatus%2CObservationCount"))).toBe(false);
  });
});

describe("degraded metadata is never stored", () => {
  /** One attempt per request: the failing part costs no backoff. */
  const once = Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), retries: 0, backoffMs: 1 });
  /** The handler under `once` (callE's own fastRetry would win over an outer provide). */
  const run = (name: string, input: Record<string, unknown>) =>
    session.run(Effect.flatMap(Schema.decodeUnknownEffect(tool(name).parameters as never)(input) as Effect.Effect<never>, (i) => tool(name).handler(i)).pipe(once));
  const info = () => run("cbs_table_info", { table: "37259ned" }) as Promise<{ measures: { groep: string | null }[] }>;
  const groupCalls = (part: string) => calls.filter((c) => c.url.includes(`/${part}`)).length;
  const fakeRoute = (): Route => fakeCbs(ALL_TABLES);

  test("a MeasureGroups request that fails is answered, not stored: the next call asks again", async () => {
    const healthy = fakeRoute();
    route = (u, c) => (u.href.includes("/MeasureGroups") ? new Response("down", { status: 503 }) : healthy(u, c));
    const degraded = await info();
    expect(degraded.measures.every((m) => m.groep === null)).toBe(true);
    expect(groupCalls("MeasureGroups")).toBe(1);
    expect(JSON.stringify(degraded)).not.toContain("partial");
    route = healthy;
    const whole = await info();
    expect(groupCalls("MeasureGroups")).toBe(2);
    expect(whole.measures.some((m) => m.groep !== null)).toBe(true);
    await info();
    expect(groupCalls("MeasureGroups")).toBe(2); // the complete value is stored
  });
  test("a 404 on an optional part is stored as empty: no second request", async () => {
    const healthy = fakeRoute();
    route = (u, c) => (u.href.includes("/MeasureGroups") ? new Response("no", { status: 404 }) : healthy(u, c));
    const first = await info();
    expect(first.measures.every((m) => m.groep === null)).toBe(true);
    await info();
    expect(groupCalls("MeasureGroups")).toBe(1);
  });
  const codes = () => run("cbs_codes", { table: "03759ned", dimension: "RegioS" });
  const abolishedCalls = () => calls.filter((c) => c.url.includes("Opgeheven")).length;

  test("a refused abolished filter (500 not supported) is definitive: the code list is stored", async () => {
    const healthy = fakeRoute();
    route = (u, c) => (u.href.includes("Opgeheven") ? json({ error: { message: "Filter not supported" } }, 500) : healthy(u, c));
    await codes();
    expect(abolishedCalls()).toBe(1);
    const n = calls.length;
    await codes();
    expect(calls.length).toBe(n);
  });
  test("an abolished filter that fails with a 503 is not stored: the next call asks again", async () => {
    const healthy = fakeRoute();
    route = (u, c) => (u.href.includes("Opgeheven") ? new Response("down", { status: 503 }) : healthy(u, c));
    await codes();
    expect(abolishedCalls()).toBe(1);
    route = healthy;
    await codes();
    expect(abolishedCalls()).toBe(2);
    await codes();
    expect(abolishedCalls()).toBe(2);
  });
  test.each([
    ["that is not JSON", "<html>maintenance</html>"],
    ["with an error", JSON.stringify({ error: { message: "time limit" } })],
    ["without its rows", "{}"],
  ])("a body %s on an optional part is partial, not stored", async (_name, body) => {
    const healthy = fakeRoute();
    route = (u, c) => (u.href.includes("/MeasureGroups") ? new Response(body, { status: 200 }) : healthy(u, c));
    expect((await info()).measures.every((m) => m.groep === null)).toBe(true);
    route = healthy;
    await info();
    expect(groupCalls("MeasureGroups")).toBe(2);
  });
  test("getMeta hands callers a Meta without the partial marker", async () => {
    const healthy = fakeRoute();
    route = (u, c) => (u.href.includes("/MeasureGroups") ? new Response("down", { status: 503 }) : healthy(u, c));
    const meta = await session.run(getMeta("37259ned").pipe(once));
    expect(meta.id).toBe("37259ned");
    expect("partial" in meta).toBe(false);
  });
  test("a v3 CategoryGroups request that fails keeps the code list out of the cache", async () => {
    const healthy = fakeRoute();
    route = (u, c) => (u.href.includes("/CategoryGroups") ? new Response("down", { status: 503 }) : healthy(u, c));
    const v3Table = ALL_TABLES.find((t) => t.backend === "v3")!;
    const v3 = () => run("cbs_codes", { table: v3Table.id, dimension: v3Table.dims[0]!.id });
    await v3();
    expect(groupCalls("CategoryGroups")).toBe(1);
    route = healthy;
    await v3();
    expect(groupCalls("CategoryGroups")).toBe(2);
    await v3();
    expect(groupCalls("CategoryGroups")).toBe(2);
  });
});

describe("blank text inputs", () => {
  // 0.2.0 trimmed these with zod (`.trim().min(1)`): blank input was refused with zod's message before any request
  const MSG = "Too small: expected string to have >=1 characters";
  test.each([
    ["cbs_search_tables", { query: "  " }, "query"],
    ["cbs_table_info", { table: "  " }, "table"],
    ["cbs_query", { table: " \t" }, "table"],
    ["cbs_codes", { table: "03759ned", dimension: "  " }, "dimension"],
    ["cbs_raw", { path: "  " }, "path"],
    ["cbs_table_info", { table: "" }, "table"],
  ] as const)("%s %j is refused as in 0.2.0", async (name, input, field) => {
    const r = await outcome(name, input);
    expect(r.isError).toBe(true);
    expect(r.text).toBe(`invalid input:\n  ${field}: ${MSG}`);
    expect(calls).toHaveLength(0);
  });
});

describe("compareTo", () => {
  const CHANGE_KEYS = ["RegioS", "RegioS_titel", "waarde", "vorige_waarde", "verschil", "verschil_pct"];
  test("cbs_query: all gemeenten ranked on the change, top 3 by verschil, one data request", async () => {
    await call("cbs_table_info", { table: "03759ned" });
    const n = observationCalls().length;
    const r = await call("cbs_query", { table: "03759ned", level: "gemeente", period: "2025", compareTo: "2024", measures: "M000352", top: 3, sortBy: "verschil" });
    expect(observationCalls().length - n).toBe(1);
    expect(r.rijen).toEqual([
      { RegioS: "GM0363", RegioS_titel: "Amsterdam", waarde: 3392, vorige_waarde: 1696, verschil: 1696, verschil_pct: 100 },
      { RegioS: "GM0518", RegioS_titel: "'s-Gravenhage (gemeente)", waarde: 2544, vorige_waarde: 1272, verschil: 1272, verschil_pct: 100 },
      { RegioS: "GM0344", RegioS_titel: "Utrecht (gemeente)", waarde: 1696, vorige_waarde: 848, verschil: 848, verschil_pct: 100 },
    ]);
    expect(r.vast.Perioden).toBe("2025 (2025JJ00)");
    expect(r.vergelekenMet).toBe("2024 (2024JJ00)");
    expect(Object.keys(r.kolommen)).toEqual(["waarde", "vorige_waarde", "verschil", "verschil_pct"]);
    expect(r.let).toContain("herindelingen");
    // both periods in one request, no server-side ranking ($top would rank the values, not the change)
    const u = new URL(observationCalls().at(-1)?.url ?? "");
    expect(decodeURIComponent(u.searchParams.get("$filter") ?? "")).toContain("Perioden in ('2024JJ00','2025JJ00')");
    expect(u.searchParams.get("$top")).toBeNull();
    const low = await call("cbs_query", { table: "03759ned", level: "gemeente", period: "2025", compareTo: "2024", measures: "M000352", top: 1, sortBy: "verschil", ascending: true });
    expect(low.rijen.map((x) => x.RegioS)).toEqual(["GM1695"]);
  });
  test("cbs_query: rows planned as regions × 2 periods; top does not lift the refusal; countOnly counts both periods", async () => {
    // 7 gemeente codes (GM0001 abolished) × 2 periods = 14
    await expect(call("cbs_query", { table: "03759ned", level: "gemeente", period: "2025", compareTo: "2024", measures: "M000352", top: 1, maxRows: 13 })).rejects.toThrow(/up to 14 rows/);
    const ok = await call("cbs_query", { table: "03759ned", level: "gemeente", period: "2025", compareTo: "2024", measures: "M000352", maxRows: 14 });
    expect(ok.rijen.length).toBe(6);
    const c = await call<{ schatting: number }>("cbs_query", { table: "03759ned", level: "gemeente", period: "2025", compareTo: "2024", measures: "M000352", countOnly: true });
    expect(c.schatting).toBe(14);
  });
  test("cbs_query: a region without values sorts last and is counted in a note", async () => {
    const r = await call("cbs_query", { table: "03759ned", region: "GM0001,GM0344", compareTo: "2024", measures: "M000352" });
    // laatste = 2026 (year 3 in the fixture)
    expect(r.rijen).toEqual([
      { RegioS: "GM0344", RegioS_titel: "Utrecht (gemeente)", waarde: 2544, vorige_waarde: 848, verschil: 1696, verschil_pct: 200 },
      { RegioS: "GM0001", RegioS_titel: "Zeeland", waarde: null, vorige_waarde: null, verschil: null, verschil_pct: null },
    ]);
    expect(r.let).toContain("1 row without verschil_pct");
    expect(uniform(r.rijen)).toBe(true);
  });
  test("refused before any data request: a range, the same period, several measures, sortBy without compareTo", async () => {
    const n = observationCalls().length;
    const cases: [string, Record<string, unknown>][] = [
      ["cbs_query", { table: "03759ned", compareTo: "2024..2025", measures: "M000352" }],
      ["cbs_query", { table: "03759ned", period: "2025", compareTo: "2025", measures: "M000352" }],
      ["cbs_query", { table: "03759ned", compareTo: "2024" }],
      ["cbs_query", { table: "03759ned", measures: "M000352", sortBy: "verschil" }],
      ["cbs_population", { regions: "NL01", sortBy: "verschil" }],
      ["cbs_population", { regions: "NL01", compareTo: "2024", sortBy: "pct" }],
      ["cbs_population", { regions: "NL01", compareTo: "2024", measures: "Bevolking op 1 januari,Gemiddelde bevolking" }],
    ];
    for (const [name, input] of cases) expect(await call(name, input).catch((e: unknown) => e)).toBeInstanceOf(ToolInputError);
    expect(observationCalls().length).toBe(n);
  });
  test("cbs_population: plain population per gemeente", async () => {
    const r = await call("cbs_population", { level: "gemeente", within: "Zeeland", period: "2025", compareTo: "2024", sortBy: "verschil" });
    expect(r.rijen).toEqual([
      { RegioS: "GM1714", RegioS_titel: "Sluis", waarde: 848, vorige_waarde: 424, verschil: 424, verschil_pct: 100 },
      { RegioS: "GM1695", RegioS_titel: "Noord-Beveland", waarde: 588, vorige_waarde: 294, verschil: 294, verschil_pct: 100 },
    ]);
    expect(r.vergelekenMet).toBe("2024 (2024JJ00)");
  });
  test("cbs_population: age bands compare the count per band (pct dropped)", async () => {
    const r = await call("cbs_population", { regions: "Utrecht (PV)", ageBands: "65+", period: "2025", compareTo: "2024" });
    // 2024 has no single years 95..104 / 105+ in the fixture: 65..94 plus the open class 95+ (11 units)
    expect(r.rijen).toEqual([{ leeftijd: "65+", waarde: 1640, vorige_waarde: 820, verschil: 820, verschil_pct: 100 }]);
    expect(r.kolommen.pct).toBeUndefined();
    expect(r.let).toContain("95+");
  });
  test("age bands in a year without single years above 94 count the open class 95+; a band that splits it is null", async () => {
    const r = await call("cbs_population", { regions: "Utrecht (PV)", ageBands: "0-17,90+,100+,90-99", period: "2024..2025" });
    expect(r.rijen.map((x) => [x.Perioden, x.leeftijd, x.bevolking_op_1_januari])).toEqual([
      ["2024JJ00", "0-17", 10 * 2 * 18],
      ["2024JJ00", "90+", 10 * 2 * (5 + 11)],
      ["2024JJ00", "100+", null],
      ["2024JJ00", "90-99", null],
      ["2025JJ00", "0-17", 10 * 2 * 18 * 2],
      ["2025JJ00", "90+", 10 * 2 * 16 * 2],
      ["2025JJ00", "100+", 10 * 2 * 6 * 2],
      ["2025JJ00", "90-99", 10 * 2 * 10 * 2],
    ]);
    expect(r.let).toContain("2024");
    expect(r.let).not.toContain("2025");
    // the open class is fetched in the same call
    expect(decodeURIComponent(observationCalls().at(-1)?.url ?? "")).toContain("'p95'");
    // one period (fixed in vast): the note names it
    const one = await call("cbs_population", { regions: "Utrecht (PV)", ageBands: "90+", period: "2024" });
    expect(one.rijen).toEqual([{ leeftijd: "90+", bevolking_op_1_januari: 10 * 2 * 16, pct: 15.09 }]);
    expect(one.let).toMatch(/^2024: /);
  });
  test("cbs_query: the time dimension in filters is replaced by the two periods", async () => {
    const r = await call("cbs_query", { table: "03759ned", region: "GM0344", filters: { perioden: "2025" }, compareTo: "2024", measures: "M000352" });
    expect(r.vast.Perioden).toBe("2025 (2025JJ00)");
    expect(r.vast.RegioS).toBe("Utrecht (gemeente) (GM0344)");
    expect(r.rijen).toEqual([{ waarde: 1696, vorige_waarde: 848, verschil: 848, verschil_pct: 100 }]);
  });
  test("cbs_query: a % measure has verschil in procentpunt; sortBy verschil_pct is refused", async () => {
    const r = await call("cbs_query", { table: "85322NED", filters: { Marges: "MW00000" }, period: "2025", compareTo: "2021", measures: "TotaalSlachtoffers_1" });
    expect(r.kolommen.verschil?.eenheid).toBe("procentpunt");
    const err = await call("cbs_query", { table: "85322NED", filters: { Marges: "MW00000" }, period: "2025", compareTo: "2021", measures: "TotaalSlachtoffers_1", sortBy: "verschil_pct" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolInputError);
  });
  test("cbs_query: countOnly with compareTo validates the measures first; compareTo after period is refused", async () => {
    const two = await call("cbs_query", { table: "03759ned", compareTo: "2024", countOnly: true }).catch((e: unknown) => e);
    expect(two).toBeInstanceOf(ToolInputError);
    const later = await call("cbs_query", { table: "03759ned", period: "2024", compareTo: "2025", measures: "M000352" }).catch((e: unknown) => e);
    expect((later as ToolInputError).message).toMatch(/earlier/);
  });
  test("cbs_population: gemiddeldeLeeftijd per gemeente compares the mean age; a missing mean sorts last", async () => {
    const n = observationCalls().length;
    const r = await call("cbs_population", { level: "gemeente", gemiddeldeLeeftijd: true, period: "2025", compareTo: "2024", sortBy: "verschil" });
    expect(observationCalls().length - n).toBe(1);
    expect(r.rijen.map((x) => [x.RegioS, x.waarde, x.vorige_waarde, x.verschil, x.verschil_pct])).toEqual([
      ["GM1695", 62.1, 61.6, 0.5, 0.8],
      ["GM0344", 53, 52.7, 0.3, 0.6],
      ["GM0307", 53, 52.7, 0.3, 0.6],
      ["GM0363", 53, 52.7, 0.3, 0.6],
      ["GM1714", 53, 52.7, 0.3, 0.6],
      ["GM0518", null, 52.7, null, null],
    ]);
    expect(Object.keys(r.rijen[0] ?? {})).toEqual(CHANGE_KEYS);
    expect(r.kolommen.waarde?.eenheid).toBe("jaar");
    expect(r.let).toContain("1 row without verschil (");
    // without sortBy the mean age ranks on verschil (years) too
    const dflt = await call("cbs_population", { level: "gemeente", gemiddeldeLeeftijd: true, period: "2025", compareTo: "2024" });
    expect(dflt.let).toContain("1 row without verschil (");
    // 7 gemeenten × 2 periods, whatever top asks
    await expect(call("cbs_population", { level: "gemeente", gemiddeldeLeeftijd: true, period: "2025", compareTo: "2024", top: 1, maxRows: 13 })).rejects.toThrow(/up to 14 rows/);
  });
});

describe("perInhabitant", () => {
  const Q = { table: "84000NED", level: "gemeente", measures: "M1", perInhabitant: true };
  function popCalls(): FetchCall[] {
    return observationCalls().filter((c) => c.url.includes("03759ned"));
  }
  test("all gemeenten, top 3 by per1000 above minInhabitants: one data and one population request", async () => {
    await call("cbs_table_info", { table: "84000NED" });
    const n = observationCalls().length;
    const r = await call("cbs_query", { ...Q, period: "2025", top: 3, minInhabitants: 1000 });
    expect(observationCalls().length - n).toBe(2);
    // 03759ned 2025: 424 per weight unit (Noord-Beveland 588, Sluis 848: under 1000)
    expect(r.rijen).toEqual([
      { RegioS: "GM0363", RegioS_titel: "Amsterdam", personen_met_bijstand: 400, inwoners: 3392, per1000: 117.92 },
      { RegioS: "GM0518", RegioS_titel: "'s-Gravenhage (gemeente)", personen_met_bijstand: 250, inwoners: 2544, per1000: 98.27 },
      { RegioS: "GM0344", RegioS_titel: "Utrecht (gemeente)", personen_met_bijstand: 100, inwoners: 1696, per1000: 58.96 },
    ]);
    expect(r.kolommen.per1000).toEqual({ id: "berekend", titel: "Personen met bijstand per 1 000 inwoners", eenheid: "per 1 000 inwoners" });
    expect(r.inwonersBron).toEqual(["03759ned (Bevolking op 1 januari)"]);
    expect(r.let).toContain("2 regions under 1000 inwoners left out");
    // the population of the rows' year, every gemeente in one request; no server-side $top (it would rank counts)
    const pu = new URL(popCalls().at(-1)?.url ?? "");
    expect(decodeURIComponent(pu.searchParams.get("$filter") ?? "")).toContain("Perioden eq '2025JJ00'");
    const du = new URL(observationCalls().find((c) => c.url.includes("84000NED"))?.url ?? "");
    expect(du.searchParams.get("$top")).toBeNull();
    // the population is cached: another ranking (other regions: a new page) only fetches its data
    const m = observationCalls().length;
    const low = await call("cbs_query", { ...Q, region: "GM1714,GM0344", period: "2025", top: 1, ascending: true, sortBy: "per1000", minInhabitants: 0 });
    expect(low.rijen.map((x) => x.RegioS)).toEqual(["GM1714"]);
    expect(observationCalls().length - m).toBe(1);
  });
  test("a ranking drops gemeenten under 5 000 inwoners by default; a plain answer keeps every row", async () => {
    const r = await call("cbs_query", { ...Q, period: "2025", top: 3 });
    expect(r.rijen).toEqual([]);
    expect(r.let).toContain("6 regions under 5000 inwoners left out");
    const all = await call("cbs_query", { ...Q, period: "2025" });
    expect(all.rijen.length).toBe(6);
    expect(uniform(all.rijen)).toBe(true);
  });
  test("a quarter takes its year's 1 January population; a year beyond 03759ned the nearest year, with notes", async () => {
    const r = await call("cbs_query", { ...Q, region: "GM0363", period: "2026Q1,2027" });
    // 2026: 8 × 2 × 106 × 3 = 5088 for both periods
    expect(r.rijen.map((x) => [x.Perioden, x.inwoners, x.per1000])).toEqual([
      ["2026KW01", 5088, 78.62],
      ["2027JJ00", 5088, 78.62],
    ]);
    expect(r.let).toContain("1 January of their year");
    expect(r.let).toContain("2027→2026");
  });
  test("x 1 000 counts are scaled", async () => {
    const r = await call("cbs_query", { ...Q, region: "GM0363", period: "2025", measures: "M3" });
    expect(r.rijen[0]?.per1000).toBe(117.92);
  });
  test("refused before any data request: a %, two measures, sortBy per1000 or minInhabitants alone, no region dimension", async () => {
    const n = observationCalls().length;
    const cases: Record<string, unknown>[] = [
      { ...Q, measures: "M2" },
      { ...Q, measures: "M1,M3" },
      { table: "84000NED", measures: "M1", sortBy: "per1000", top: 3 },
      { table: "84000NED", measures: "M1", minInhabitants: 100 },
      { ...Q, compareTo: "2025", sortBy: "per1000" },
      { table: "80590ned", perInhabitant: true },
    ];
    for (const input of cases) expect(await call("cbs_query", input).catch((e: unknown) => e)).toBeInstanceOf(ToolInputError);
    expect(observationCalls().length).toBe(n);
    const e = await outcome("cbs_query", { ...Q, measures: "M2" });
    expect(e.text).toContain("not a count");
  });
  test("a plain compareTo keeps small gemeenten (the default floor is for rankings)", async () => {
    const r = await call("cbs_query", { ...Q, period: "2027", compareTo: "2025" });
    expect(r.rijen.length).toBe(6);
  });
  test("top ranks one period: several periods are refused before any data request", async () => {
    const n = observationCalls().length;
    expect(await call("cbs_query", { ...Q, period: "2025,2027", top: 3 }).catch((e: unknown) => e)).toBeInstanceOf(ToolInputError);
    expect(await call("cbs_query", { ...Q, period: "2025,2027", sortBy: "per1000" }).catch((e: unknown) => e)).toBeInstanceOf(ToolInputError);
    expect(observationCalls().length).toBe(n);
  });
  test("listed regions are never left out by the default floor", async () => {
    const one = await call("cbs_query", { ...Q, region: "GM1695", period: "2025", top: 1 });
    // one region is fixed: it is in vast, not a column
    expect(one.vast.RegioS).toBe("Noord-Beveland (GM1695)");
    expect(one.rijen.map((x) => x.inwoners)).toEqual([588]);
    const two = await call("cbs_query", { ...Q, region: "GM1695,GM1714", period: "2025", top: 2 });
    expect(two.rijen.length).toBe(2);
  });
  test("top does not lift the maxRows refusal (planned without the top cap)", async () => {
    // 7 gemeente codes (GM0001 abolished) in one period
    await expect(call("cbs_query", { ...Q, period: "2025", top: 1, maxRows: 6 })).rejects.toThrow(/up to 7 rows/);
  });
  test("compareTo compares per1000 between the periods, each with its own year's population", async () => {
    const r = await call("cbs_query", { ...Q, period: "2027", compareTo: "2025", top: 2, sortBy: "verschil", minInhabitants: 0 });
    // GM1714: 2/1272 → 1.57 per 1000 in 2027 (population 2026), 2/848 → 2.36 in 2025
    expect(r.rijen[0]).toEqual({ RegioS: "GM1714", RegioS_titel: "Sluis", waarde: 1.57, vorige_waarde: 2.36, verschil: -0.79, verschil_pct: -33.5, inwoners: 1272, vorige_inwoners: 848 });
    expect(uniform(r.rijen)).toBe(true);
    expect(r.kolommen.waarde?.titel).toBe("Personen met bijstand per 1 000 inwoners, 2027");
    expect(r.vergelekenMet).toBe("2025 (2025JJ00)");
    expect(r.let).toContain("2027→2026");
  });
});

describe("aggregateTo", () => {
  const Q = { table: "85999NED", measures: "M1", aggregateTo: "veiligheidsregio" };
  function dataCalls(): FetchCall[] {
    return observationCalls().filter((c) => c.url.includes("85999NED"));
  }
  test("all gemeenten summed per veiligheidsregio, each year by its own indeling, in one data request", async () => {
    const r = await call("cbs_query", { ...Q, period: "2025,2026" });
    expect(dataCalls().length).toBe(1);
    // no server-side $top, and only gemeenten are fetched
    const u = new URL(dataCalls()[0]?.url ?? "");
    expect(u.searchParams.get("$top")).toBeNull();
    expect(decodeURIComponent(u.searchParams.get("$filter") ?? "")).toContain("startswith(RegioS,'GM')");
    expect(r.rijen.map((x) => [x.RegioS, x.RegioS_titel, x.Perioden, x.aantalGemeenten, x.geregistreerde_misdrijven])).toEqual([
      // 2025: Oud (GM0999) still counts for VR09
      ["VR09", "Utrecht", "2025JJ00", 3, 135],
      ["VR09", "Utrecht", "2026JJ00", 2, 260],
      // Amstelveen's 2025 value is secret: no partial sum
      ["VR13", "Amsterdam-Amstelland", "2025JJ00", 2, null],
      ["VR13", "Amsterdam-Amstelland", "2026JJ00", 2, 900],
    ]);
    expect(uniform(r.rijen)).toBe(true);
    // one measure over two periods: the trend per region
    expect(r.rijen[1]?.verschil).toBe(125);
    expect(r.vast.RegioS).toBeUndefined();
    expect(r.legeRijenWeggelaten).toBeUndefined();
    expect(r.aggregatie).toEqual({
      naar: "veiligheidsregio",
      indeling: ["86059NED (Gebieden in Nederland 2025)", "86247NED (Gebieden in Nederland 2026)"],
      ontbrekend: ["VR13 2025JJ00: Amstelveen (GM0362)"],
    });
    expect(r.kolommen.aantalGemeenten?.id).toBe("berekend");
    expect(r.let).toContain("1 region-period with a null sum");
    // Oud (GM0999) merged into Amersfoort inside VR09: other codes, same area, not flagged
    expect(r.let).not.toContain("other member gemeenten");
  });
  test("top ranks the sums of one period", async () => {
    const r = await call("cbs_query", { ...Q, period: "2026", top: 1, aggregateTo: "provincie" });
    expect(r.rijen).toEqual([{ RegioS: "PV27", RegioS_titel: "Noord-Holland", aantalGemeenten: 2, geregistreerde_misdrijven: 900 }]);
    expect(r.vast.Perioden).toBe("2026 (2026JJ00)");
  });
  test("perInhabitant divides the sum by the summed inwoners of the members", async () => {
    const r = await call("cbs_query", { ...Q, region: "GM0344,GM0307", period: "2026", perInhabitant: true });
    // 03759ned 2026: Utrecht 4 × 636 = 2544, Amersfoort 3 × 636 = 1908
    expect(r.rijen).toEqual([{ RegioS: "VR09", RegioS_titel: "Utrecht", aantalGemeenten: 2, geregistreerde_misdrijven: 260, inwoners: 4452, per1000: 58.4 }]);
    expect(r.inwonersBron).toEqual(["03759ned (Bevolking op 1 januari)"]);
  });
  test("compareTo pairs the regions' sums", async () => {
    const r = await call("cbs_query", { ...Q, period: "2026", compareTo: "2025" });
    expect(r.rijen).toEqual([
      { RegioS: "VR09", RegioS_titel: "Utrecht", waarde: 260, vorige_waarde: 135, verschil: 125, verschil_pct: 92.6 },
      { RegioS: "VR13", RegioS_titel: "Amsterdam-Amstelland", waarde: 900, vorige_waarde: null, verschil: null, verschil_pct: null },
    ]);
    expect(r.aggregatie?.ontbrekend).toEqual(["VR13 2025JJ00: Amstelveen (GM0362)"]);
    expect(r.aggregatie?.ledenGewijzigd).toBeUndefined();
  });
  test("a gemeente that moved between regions flags both (one herindeling request for the members)", async () => {
    // Amstelveen was in GG2514 in 2025, in GG3406 in 2026
    const n = calls.length;
    const r = await call("cbs_query", { ...Q, period: "2026", compareTo: "2025", aggregateTo: "ggd" });
    expect(r.aggregatie?.ledenGewijzigd).toEqual(["GG2514", "GG3406"]);
    expect(r.let).toContain("other member gemeenten");
    const her = calls.slice(n).filter((c) => c.url.includes("/RegioSCodes") && c.url.includes("03759ned"));
    expect(her.length).toBe(1);
    expect(decodeURIComponent(her[0]?.url ?? "")).toContain("startswith(Identifier,'GM')");
  });
  test("a year before the first loadable Gebieden in Nederland (1996) is refused before any data request", async () => {
    await call("cbs_table_info", { table: "85999NED" });
    const n = calls.length;
    const e = await call("cbs_query", { ...Q, period: "1995,2025" }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).message).toContain("1996");
    expect(observationCalls().filter((c) => c.url.includes("85999NED") || c.url.includes("Gebieden")).length).toBe(0);
    expect(calls.length).toBe(n);
  });
  test("a year beyond the newest indeling takes the nearest, and says so", async () => {
    const r = await call("cbs_query", { ...Q, period: "2027" });
    expect(r.aggregatie?.indeling).toEqual(["86247NED (Gebieden in Nederland 2026)"]);
    expect(r.let).toContain("2027: the 2026 indeling");
  });
  test("a table without a time dimension is classified by its own year", async () => {
    const r = await call("cbs_query", { table: "85998NED", measures: "M1", aggregateTo: "veiligheidsregio" });
    expect(r.rijen.map((x) => [x.RegioS, x.aantalGemeenten, x.misdrijven])).toEqual([
      // 2025: Oud (GM0999) is a member; the 2026 indeling would leave it out
      ["VR09", 3, 135],
      ["VR13", 2, null],
    ]);
    expect(r.aggregatie).toEqual({ naar: "veiligheidsregio", indeling: ["86059NED (Gebieden in Nederland 2025)"], ontbrekend: ["VR13: Amstelveen (GM0362)"] });
  });
  test("within a region: only its gemeenten are fetched", async () => {
    const r = await call("cbs_query", { ...Q, within: "Utrecht (PV)", period: "2026", aggregateTo: "ggd" });
    expect(r.rijen.map((x) => [x.RegioS, x.geregistreerde_misdrijven])).toEqual([["GG2514", 260]]);
  });
  test("planned on the gemeente rows: maxRows counts what is fetched", async () => {
    // 5 gemeente codes × 2 periods
    await expect(call("cbs_query", { ...Q, period: "2025,2026", maxRows: 9 })).rejects.toThrow(/up to 10 rows/);
    const c = await call<{ schatting: number; requests: number; gebiedenRequests: number }>("cbs_query", { ...Q, period: "2025,2026", countOnly: true });
    expect(c.schatting).toBe(10);
    // one data request plus the cold requests of one Gebieden in Nederland per classification year
    expect(c.gebiedenRequests).toBe(2 * GEBIEDEN_REQUESTS_PER_YEAR.length);
    expect(c.requests).toBe(1 + c.gebiedenRequests);
  });
  const OLD = GEBIEDEN_V3_REQUESTS.length;
  const V4 = GEBIEDEN_REQUESTS_PER_YEAR.length;
  test.each([
    ["one classification year", "2026", V4],
    ["two classification years", "2025,2026", 2 * V4],
    // before 2013 straight to v3: no v4 request at all
    ["an old year v4 lists", "2012", OLD],
    ["2010 and a current year", "2010,2026", OLD + V4],
    ["an old year and a current one", "2012,2026", OLD + V4],
  ])("countOnly.gebiedenRequests equals the requests a cold aggregateTo makes: %s", async (_name, period, expected) => {
    const est = await call<{ gebiedenRequests: number }>("cbs_query", { ...Q, period, countOnly: true });
    expect(est.gebiedenRequests).toBe(expected);
    const n = calls.length;
    await call("cbs_query", { ...Q, period });
    const made = calls.slice(n).filter((c) => /(86247NED|86059NED|81498NED|80000NED)/.test(c.url));
    expect(made.length).toBe(est.gebiedenRequests);
    // warm: the same query makes none of them
    const m = calls.length;
    await call("cbs_query", { ...Q, period });
    expect(calls.slice(m).filter((c) => /(86247NED|86059NED|81498NED|80000NED)/.test(c.url))).toEqual([]);
  });
  test("a year before 2013 makes no v4 request for its Gebieden", async () => {
    const n = calls.length;
    await call("cbs_query", { ...Q, period: "2012" });
    expect(calls.slice(n).filter((c) => /81498NED/.test(c.url) && c.url.includes("datasets.cbs.nl"))).toEqual([]);
  });
  test("trend: a region with no data row in a period but still in that period's indeling is not a gap", async () => {
    // both VR13 gemeenten (GM0363, GM0362) are empty in 2025: their rows are dropped, VR13 is still numbered in 2025
    route = fakeCbs(ALL_TABLES.map((t) => (t.id === "85999NED" ? { ...t, value: (o) => (o.Perioden === "2025JJ00" && (o.RegioS === "GM0363" || o.RegioS === "GM0362") ? null : MISDRIJVEN.value?.(o) ?? null) } : t)));
    const r = await call("cbs_query", { ...Q, period: "2025,2026" });
    expect(r.rijen.map((x) => [x.RegioS, x.Perioden])).toContainEqual(["VR13", "2026JJ00"]);
    expect(r.let ?? "").not.toContain("not in every period's indeling");
  });
  test("a year v4 does not list (1996) costs only the v3 requests", async () => {
    const q = { table: "85997NED", measures: "M1", aggregateTo: "provincie" };
    const est = await call<{ gebiedenRequests: number }>("cbs_query", { ...q, countOnly: true });
    expect(est.gebiedenRequests).toBe(GEBIEDEN_V3_REQUESTS.length);
    const n = calls.length;
    const r = await call("cbs_query", q);
    expect(calls.slice(n).filter((c) => c.url.includes("GIR96")).length).toBe(est.gebiedenRequests);
    expect(r.rijen.map((x) => [x.RegioS, x.aantalGemeenten])).toEqual([["PV26", 2], ["PV27", 1]]);
  });
  test("2010 (old Gebieden, v3 codes): provincie sums add up to the national figure", async () => {
    const q = { table: "85996NED", measures: "M1", period: "2010" };
    const r = await call("cbs_query", { ...q, aggregateTo: "provincie" });
    expect(r.rijen.map((x) => [x.RegioS, x.RegioS_titel, x.aantalGemeenten, x.misdrijven])).toEqual([
      ["PV26", "Utrecht", 2, 150],
      ["PV27", "Noord-Holland", 1, 850],
    ]);
    const nl = await call("cbs_query", { ...q, region: "NL01" });
    const total = r.rijen.reduce((a, x) => a + Number(x.misdrijven), 0);
    expect(total).toBe(nl.rijen[0]?.misdrijven as number);
    expect(total).toBe(1000);
    expect(r.aggregatie?.indeling).toEqual(["80000NED (Gebieden in Nederland 2010)"]);
    expect(r.aggregatie?.ontbrekend).toBeUndefined();
    const c = await call("cbs_query", { ...q, aggregateTo: "corop" });
    expect(c.rijen.map((x) => [x.RegioS, x.misdrijven])).toEqual([["CR21", 150], ["CR23", 850]]);
  });
  test("a group the old Gebieden lacks (arbeidsmarktregio; RPA-gebieden instead) is refused with a hint, not empty rows", async () => {
    const e = await call("cbs_query", { table: "85996NED", measures: "M1", period: "2010", aggregateTo: "arbeidsmarktregio" }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).message).toMatch(/no arbeidsmarktregio regions/);
  });
  test("only some years lack the group: rows for the others, and a note naming the years without it", async () => {
    const r = await call("cbs_query", { ...Q, aggregateTo: "arbeidsmarktregio", period: "2012,2026" });
    expect(r.rijen.map((x) => [x.RegioS, x.Perioden, x.geregistreerde_misdrijven])).toEqual([
      ["AM22", "2026JJ00", 260],
      ["AM24", "2026JJ00", 900],
    ]);
    expect(r.let).toContain("2012");
    expect(r.let).toContain("no arbeidsmarktregio");
    // only the table that gave rows
    expect(r.aggregatie?.indeling).toEqual(["86247NED (Gebieden in Nederland 2026)"]);
    expect(r.aggregatie?.nietIngedeeld).toBeUndefined();
  });
  describe("compareTo across a renumbering (2010 numbers Amsterdam's veiligheidsregio VR14, 2026 VR13)", () => {
    const C = { ...Q, period: "2026", compareTo: "2010" };
    test("pairs by code; a region in one year only keeps its row with a null side and is listed in a note, not flagged as moved members", async () => {
      const r = await call("cbs_query", C);
      expect(r.rijen.map((x) => [x.RegioS, x.waarde, x.vorige_waarde])).toEqual([
        ["VR09", 260, 260],
        ["VR13", 900, null],
        ["VR14", null, 800],
      ]);
      expect(r.let).toContain("only in one period");
      expect(r.let).toContain("2026JJ00: VR13");
      expect(r.let).toContain("2010JJ00: VR14");
      // not paired by name, and not a member change either
      expect(r.aggregatie?.ledenGewijzigd).toBeUndefined();
      expect(r.let).not.toContain("other member gemeenten");
    });
    test("with perInhabitant too", async () => {
      const r = await call("cbs_query", { ...C, perInhabitant: true });
      expect(r.let).toContain("2010JJ00: VR14");
      expect(r.aggregatie?.ledenGewijzigd).toBeUndefined();
    });
    test("no region pairs at all: refused with a hint", async () => {
      for (const to of ["corop", "arbeidsmarktregio"]) {
        const e = await call("cbs_query", { ...C, aggregateTo: to }).catch((x: unknown) => x);
        expect(e).toBeInstanceOf(ToolInputError);
        expect((e as ToolInputError).message).toMatch(/has no (corop|arbeidsmarktregio) regions/);
        expect((e as ToolInputError).hint).toContain("gemeenten");
      }
    });
    test("a year without the region type is refused with that cause, and a hint that does not suggest the caller's own type", async () => {
      const e = (await call("cbs_query", { ...C, aggregateTo: "corop" }).catch((x: unknown) => x)) as ToolInputError;
      expect(e.message).toContain("has no corop regions");
      expect(e.message).toContain("2026");
      expect(e.message).not.toContain("numbering");
      expect(e.hint).not.toContain("provincie and corop");
    });
    test("both years have the type but share no code: the renumbering refusal, hint without the caller's own type", async () => {
      // Amsterdam alone: VR14 in 2010, VR13 in 2026
      const e = (await call("cbs_query", { ...C, region: "GM0363" }).catch((x: unknown) => x)) as ToolInputError;
      expect(e).toBeInstanceOf(ToolInputError);
      expect(e.message).toContain("numbering changed");
      expect(e.hint).toContain("gemeenten");
      expect(e.hint).not.toContain("veiligheidsregio");
    });
    test("a trend across the renumbering lists the regions missing from a period", async () => {
      const r = await call("cbs_query", { ...Q, period: "2010,2026" });
      expect(r.let).toContain("not in every period's indeling");
      expect(r.let).toContain("VR13 (2026JJ00)");
      expect(r.let).toContain("VR14 (2010JJ00)");
      expect(r.let).not.toContain("VR09 (");
    });
    test("countOnly estimate equals the requests made", async () => {
      const est = await call<{ gebiedenRequests: number }>("cbs_query", { ...C, countOnly: true });
      const n = calls.length;
      await call("cbs_query", C);
      expect(calls.slice(n).filter((c) => /(86247NED|80000NED)/.test(c.url)).length).toBe(est.gebiedenRequests);
    });
  });
  test("countOnly estimate still equals the requests made when a year lacks the group", async () => {
    const q = { ...Q, aggregateTo: "arbeidsmarktregio", period: "2012,2026" };
    const est = await call<{ gebiedenRequests: number }>("cbs_query", { ...q, countOnly: true });
    const n = calls.length;
    await call("cbs_query", q);
    expect(calls.slice(n).filter((c) => /(86247NED|81498NED)/.test(c.url)).length).toBe(est.gebiedenRequests);
  });
  test("refused before any data request: a rate measure, a provincie selection, no region dimension, top over two periods", async () => {
    await call("cbs_table_info", { table: "85999NED" });
    const n = observationCalls().length;
    const cases: Record<string, unknown>[] = [
      { ...Q, measures: "M2" },
      { ...Q, measures: "M1,M2" },
      { ...Q, region: "PV26" },
      { table: "80590ned", aggregateTo: "ggd" },
      { ...Q, period: "2025,2026", top: 1 },
    ];
    for (const input of cases) expect(await call("cbs_query", input).catch((e: unknown) => e)).toBeInstanceOf(ToolInputError);
    expect(observationCalls().length).toBe(n);
    const e = await outcome("cbs_query", { ...Q, measures: "M2" });
    expect(e.text).toContain("aggregateTo sums counts");
  });
});

describe("v3 CategoryGroups are requested once per table", () => {
  const five = (): typeof POLITIE => ({
    ...POLITIE,
    id: "47099NED",
    dims: [
      ...POLITIE.dims,
      { id: "Extra1", kind: "Dimension", codes: [{ id: "A", title: "A" }] },
      { id: "Extra2", kind: "Dimension", codes: [{ id: "B", title: "B" }] },
    ],
  });
  test("a cold v3 table with 5 dimensions requests CategoryGroups once", async () => {
    const t = five();
    route = fakeCbs([...ALL_TABLES, t]);
    for (const d of t.dims) await call("cbs_codes", { table: t.id, dimension: d.id });
    expect(calls.filter((c) => c.url.includes("/CategoryGroups")).length).toBe(1);
    // warm: no more requests
    const n = calls.length;
    for (const d of t.dims) await call("cbs_codes", { table: t.id, dimension: d.id });
    expect(calls.length).toBe(n);
  });
  test("the dimensions asked in parallel share one CategoryGroups request", async () => {
    const t = five();
    route = fakeCbs([...ALL_TABLES, t]);
    await session.run(drive(Effect.all(t.dims.map((d) => callE("cbs_codes", { table: t.id, dimension: d.id })), { concurrency: "unbounded" })));
    expect(calls.filter((c) => c.url.includes("/CategoryGroups")).length).toBe(1);
  });
});

describe("v4 Properties are selected", () => {
  const propertyCalls = () => calls.filter((c) => c.url.includes("/Properties"));
  test("metaV4 requests Properties with the fields it reads, not LongDescription", async () => {
    await call("cbs_table_info", { table: "03759ned" });
    const urls = propertyCalls().map((c) => decodeURIComponent(c.url));
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("$select=Title,Summary,Status,TemporalCoverage,Frequency");
    expect(urls[0]).not.toContain("LongDescription");
  });
  test("cbs_methodology selects LongDescription only", async () => {
    await call("cbs_methodology", { table: "03759ned" });
    const urls = propertyCalls().map((c) => decodeURIComponent(c.url));
    expect(urls.some((u) => u.endsWith("$select=LongDescription"))).toBe(true);
    expect(urls.filter((u) => !u.includes("$select="))).toEqual([]);
  });
});

describe("one cbs_query reads metadata once", () => {
  /** The `cached` keys one call asks for, in order. */
  async function cachedKeys(name: string, input: Record<string, unknown>): Promise<string[]> {
    const keys: string[] = [];
    const counted = Effect.flatMap(Cache, (real) =>
      Effect.provideService(callE(name, input), Cache, {
        cached: (r, f) => {
          keys.push(r.key);
          return real.cached(r, f);
        },
        peek: real.peek,
      }),
    );
    await session.run(drive(counted));
    return keys;
  }
  const count = (keys: string[], prefix: string) => keys.filter((k) => k.startsWith(prefix)).length;

  test("a cold query with a level reads the meta row and each code list once", async () => {
    const keys = await cachedKeys("cbs_query", { table: "03759ned", level: "gemeente", measures: "M000352" });
    expect(count(keys, "meta:")).toBe(1);
    for (const d of ["BurgerlijkeStaat", "Geslacht", "Leeftijd", "RegioS", "Perioden"]) expect(count(keys, `codes2:v4:03759ned:${d}`), d).toBe(1);
  });
  test("compareTo reads the time code list once too", async () => {
    const keys = await cachedKeys("cbs_query", { table: "03759ned", level: "gemeente", measures: "M000352", period: "2026", compareTo: "2024" });
    expect(count(keys, "meta:")).toBe(1);
    expect(count(keys, "codes2:v4:03759ned:Perioden")).toBe(1);
    expect(count(keys, "codes2:v4:03759ned:RegioS")).toBe(1);
  });
  test("a v3 meta that v4 replaces (measures are v4 ids): the v4 path reads its own meta and code lists", async () => {
    const base = fakeCbs(ALL_TABLES);
    // v3 names its measures otherwise, so the v4 measure id only resolves on v4
    route = async (u) => {
      const r = base(u);
      if (!u.pathname.includes("/ODataApi/OData/85322NED/DataProperties") || !r) return r;
      const body = (await r.json()) as { value: { Type: string }[] };
      return json({ value: body.value.map((p) => (p.Type === "Topic" ? { ...p, Key: "Other_1", Title: "Anders" } : p)) });
    };
    const keys = await cachedKeys("cbs_query", { table: "85322NED", filters: { Marges: "MW00000" }, measures: "TotaalSlachtoffers_1", period: "2025", compareTo: "2023" });
    expect(keys.filter((k) => k.startsWith("meta:"))).toEqual(["meta:v3:85322NED", "meta:v4:85322NED"]);
    expect(keys.filter((k) => k.startsWith("codes2:v3:"))).toEqual(["codes2:v3:85322NED:Perioden"]);
    const v4 = keys.filter((k) => k.startsWith("codes2:v4:"));
    expect(v4.sort()).toEqual(["codes2:v4:85322NED:Marges", "codes2:v4:85322NED:Perioden", "codes2:v4:85322NED:RegioS"]);
  });
});

describe("observation pages are cached for 30 days", () => {
  const args = { table: "03759ned", region: "NL01", filters: { Geslacht: "3000,4000" }, period: "2026" };
  const THIRTY_D_MS = 30 * 86_400_000;

  /** The query, its plan and run, in one session (the fixture's meta carries its Modified). */
  function prepared() {
    return session.run(
      drive(
        Effect.gen(function* () {
          const q = yield* buildQuery("03759ned", { RegioS: "NL01", Geslacht: "3000,4000", Perioden: "2026" }, "M000352");
          return { q, p: yield* plan(q) };
        }),
      ),
    );
  }

  test("the same cbs_query twice makes one observation request", async () => {
    const a = await call("cbs_query", args);
    expect(observationCalls()).toHaveLength(1);
    const b = await call("cbs_query", args);
    expect(observationCalls()).toHaveLength(1);
    expect(b).toEqual(a);
  });
  test("a new Modified stamp makes a new request", async () => {
    const { q, p } = await prepared();
    await session.run(drive(run(q, p)));
    await session.run(drive(run(q, p)));
    expect(observationCalls()).toHaveLength(1);
    await session.run(drive(run({ ...q, meta: { ...q.meta, stamp: "2099-01-01T00:00:00" } }, p)));
    expect(observationCalls()).toHaveLength(2);
  });
  test("the key is obs:<full Modified stamp>:<url>", async () => {
    const keys: string[] = [];
    const spy = Effect.flatMap(Cache, (real) => Effect.provideService(callE("cbs_query", args), Cache, { cached: (r, f) => (keys.push(r.key), real.cached(r, f)), peek: real.peek }));
    await session.run(drive(spy));
    const { q } = await prepared();
    const obs = keys.filter((k) => k.startsWith("obs:"));
    expect(obs).toHaveLength(1);
    expect(obs[0]).toStartWith(`obs:${q.meta.stamp}:https://`);
    expect(obs[0]).toContain("/Observations");
  });
  test("observation pages stay 30 days (the Modified stamp in the key retires them) and answer a failure for a day more", async () => {
    await call("cbs_query", args);
    const [row] = (await session.run(
      Effect.flatMap(CacheStore, (st) => st.query("cbs", "SELECT (fresh_until - fetched_at)/1000 AS fresh, (stale_until - fetched_at)/1000 AS stale FROM entries WHERE key LIKE 'obs:%'")),
    )) as Array<{ fresh: number; stale: number }>;
    expect(row).toEqual({ fresh: 30 * 86_400, stale: 31 * 86_400 });
  });
  test("a page above the v4 page size is not cached", async () => {
    const { q, p } = await prepared();
    const big = { ...p, estimate: 300_000 };
    await session.run(drive(run(q, big)));
    await session.run(drive(run(q, big)));
    expect(observationCalls()).toHaveLength(2);
  });
  test("the bypass looks at each request: three chunks of 83 000 are all cached", async () => {
    const { q, p } = await prepared();
    const u = p.urls[0] as string;
    const chunks = { ...p, urls: [1, 2, 3].map((i) => `${u}&chunk=${i}`), estimate: 250_000 };
    await session.run(drive(run(q, chunks)));
    expect(observationCalls()).toHaveLength(3);
    await session.run(drive(run(q, chunks)));
    expect(observationCalls()).toHaveLength(3);
  });
  test("a top 10 over a large selection is small, so it is cached", async () => {
    const top = await session.run(
      drive(
        Effect.gen(function* () {
          const q = yield* buildQuery("03759ned", { RegioS: "NL01", Geslacht: "3000,4000", Perioden: "2026" }, "M000352", { top: 10 });
          return { q, p: { ...(yield* plan(q)), estimate: 300_000 } };
        }),
      ),
    );
    await session.run(drive(run(top.q, top.p)));
    await session.run(drive(run(top.q, top.p)));
    expect(observationCalls()).toHaveLength(1);
  });
  /** cbs_query twice on a page padded by `pad` characters: the first answer and the observation requests. */
  async function twicePadded(pad: number) {
    const base = fakeCbs(ALL_TABLES);
    route = async (u) => {
      const r = base(u);
      if (!r || !u.pathname.endsWith("/Observations")) return r;
      const body = (await r.json()) as { value: Record<string, unknown>[] };
      if (body.value[0]) body.value[0].Pad = "x".repeat(pad);
      return json(body);
    };
    const a = await call("cbs_query", args);
    const b = await call("cbs_query", args);
    expect(a.rijen.length).toBeGreaterThan(0);
    expect(b.rijen).toEqual(a.rijen);
    return observationCalls().length;
  }
  // average age of every gemeente is about 7.3 million characters, a few hundred KB once compressed
  test("a page of 7.3 million characters is stored: the second call makes no observation request", async () => {
    expect(await twicePadded(7_300_000)).toBe(1);
  });
  test("a page of 16 million characters or more is answered but not stored", async () => {
    expect(await twicePadded(16_000_000)).toBe(2);
  });
  test("a page under a placeholder stamp keeps the old lifetime: 6 h fresh, 24 h fallback", async () => {
    const { q, p } = await prepared();
    for (const stamp of ["undefined", "null", ""]) await session.run(drive(run({ ...q, meta: { ...q.meta, stamp } }, p)));
    const rows = (await session.run(
      Effect.flatMap(CacheStore, (st) => st.query("cbs", "SELECT (fresh_until - fetched_at)/1000 AS fresh, (stale_until - fetched_at)/1000 AS stale FROM entries WHERE key LIKE 'obs:%'")),
    )) as Array<{ fresh: number; stale: number }>;
    expect(rows).toEqual([1, 2, 3].map(() => ({ fresh: 6 * 3600, stale: 24 * 3600 })));
  });
  test("a stored page expires after 30 days", async () => {
    await call("cbs_query", args);
    await session.run(TestClock.adjust(THIRTY_D_MS - 60_000));
    await call("cbs_query", args);
    expect(observationCalls()).toHaveLength(1);
    await session.run(TestClock.adjust(61_000));
    await call("cbs_query", args);
    expect(observationCalls()).toHaveLength(2);
  });
  test("cbs_raw: a repeat call is cached for an hour; another $top is another request", async () => {
    const raw = { path: "CBS/03759ned/Observations", params: { $top: 1 } };
    await call("cbs_raw", raw);
    await call("cbs_raw", raw);
    expect(observationCalls()).toHaveLength(1);
    await call("cbs_raw", { ...raw, params: { $top: 2 } });
    expect(observationCalls()).toHaveLength(2);
    // without its own $top the limit goes into the URL (and so the key)
    await call("cbs_raw", { path: raw.path, limit: 5 });
    await call("cbs_raw", { path: raw.path, limit: 7 });
    expect(observationCalls()).toHaveLength(4);
    await call("cbs_raw", { path: raw.path, limit: 7 });
    expect(observationCalls()).toHaveLength(4);
    await session.run(TestClock.adjust(59 * 60_000));
    await call("cbs_raw", raw);
    expect(observationCalls()).toHaveLength(4);
    await session.run(TestClock.adjust(2 * 60_000));
    await call("cbs_raw", raw);
    expect(observationCalls()).toHaveLength(5);
  });
  test.each([404, 500])("cbs_raw: a %d reply is never stored; the same error comes out each time", async (status) => {
    const raw = { path: "CBS/03759ned/Observations", params: { $top: 1 } };
    route = () => new Response(JSON.stringify({ error: { message: "nope" } }), { status, headers: { "content-type": "application/json" } });
    const first = await outcome("cbs_raw", raw);
    expect(first.isError).toBe(true);
    const n = observationCalls().length;
    const second = await outcome("cbs_raw", raw);
    expect(second.isError).toBe(true);
    expect(second.text).toBe(first.text);
    expect(first.text).toContain(String(status));
    expect(observationCalls().length).toBeGreaterThan(n);
  });
  test("cbs_raw: an error is not stored; the next call goes upstream again", async () => {
    const raw = { path: "CBS/03759ned/Observations", params: { $top: 1 } };
    route = () => new Response("boom", { status: 500 });
    expect((await outcome("cbs_raw", raw)).isError).toBe(true);
    const failed = observationCalls().length;
    expect((await outcome("cbs_raw", raw)).isError).toBe(true);
    expect(observationCalls().length).toBeGreaterThan(failed);
  });
});

describe("gewijzigd: when CBS last changed the table", () => {
  test("cbs_query: the catalog's Modified date, right after bron (v4, v3 served and dataderden)", async () => {
    const v4 = await call("cbs_query", { table: "03759ned", region: "NL01", period: "2024", measures: "M000352" });
    expect(v4.gewijzigd).toBe("2026-06-01");
    expect(Object.keys(v4).slice(0, 5)).toEqual(["tabel", "titel", "bron", "gewijzigd", "api"]);
    const v3 = await call("cbs_query", { table: "85322NED", filters: { Marges: "MW00000" }, measures: "Totaal slachtoffers" });
    expect(v3.api).toBe("v3");
    expect(v3.gewijzigd).toBe("2026-06-01");
    const derden = await call("cbs_query", { table: "47013NED", region: "NL01", period: "2025-01", measures: "Aangiften" });
    expect(derden.gewijzigd).toBe("2026-06-01");
  });
  test("a catalog row with another date gives that date", async () => {
    route = fakeCbs(ALL_TABLES.map((t) => (t.id === "03759ned" ? { ...t, modified: "2026-03-15" } : t)));
    const r = await call("cbs_query", { table: "03759ned", region: "NL01", period: "2024", measures: "M000352" });
    expect(r.gewijzigd).toBe("2026-03-15");
  });
  test("a catalog row without Modified: no gewijzigd key (not the text 'undefined')", async () => {
    route = fakeCbs(ALL_TABLES.map((t) => (t.id === "03759ned" || t.id === "47013NED" ? { ...t, noModified: true } : t)));
    const v4 = await call("cbs_query", { table: "03759ned", region: "NL01", period: "2024", measures: "M000352" });
    expect(v4.tabel).toBe("03759ned");
    expect("gewijzigd" in v4).toBe(false);
    const derden = await call("cbs_query", { table: "47013NED", region: "NL01", period: "2025-01", measures: "Aangiften" });
    expect("gewijzigd" in derden).toBe(false);
    const pyramid = await call<Record<string, unknown>>("cbs_age_pyramid", { regions: "NL01", period: "2024" });
    expect("gewijzigd" in pyramid).toBe(false);
  });
  test("shortcuts that reshape the result keep it: cbs_population, cbs_age_pyramid, cbs_codes, cbs_methodology, cbs_region", async () => {
    const pop = await call("cbs_population", { regions: "Utrecht (PV)", period: "2025" });
    expect(pop.gewijzigd).toBe("2026-06-01");
    const pyr = await call<Record<string, unknown>>("cbs_age_pyramid", { regions: "NL01", period: "2024" });
    expect(Object.keys(pyr).slice(0, 3)).toEqual(["tabel", "bron", "gewijzigd"]);
    expect(pyr.gewijzigd).toBe("2026-06-01");
    const codes = await call<Record<string, unknown>>("cbs_codes", { table: "85458NED", dimension: "herkomstland", search: "turk" });
    expect(codes.gewijzigd).toBe("2026-06-01");
    const method = await call<Record<string, unknown>>("cbs_methodology", { table: "03759ned" });
    expect(method.gewijzigd).toBe("2026-06-01");
    const region = await call<Record<string, unknown>>("cbs_region", { name: "Utrecht" });
    expect(Object.keys(region).slice(-3)).toContain("gewijzigd");
    expect(region.gewijzigd).toBe("2026-06-01");
    const all = await call<Record<string, unknown>>("cbs_region", {});
    expect(all.gewijzigd).toBe("2026-06-01");
  });
});
