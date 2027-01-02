/**
 * The limit on the number of values in one answer, on both APIs: refusals before any data request, reads whose rows
 * outnumber the estimate, and large reads waiting for a place. Data requests are answered with no rows unless a test
 * is about what arrives, so a question that passes costs its code lists only.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { withDeadline } from "../../../src/core/deadline.ts";
import { ToolInputError } from "../../../src/core/errors.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { DEFAULT_MAX_ARG_LENGTH } from "../../../src/core/arg-length.ts";
import { MAX_READ, MAX_VALUES, NO_WAIT, PLACES } from "../../../src/core/value-limit.ts";
import { source } from "../../../src/sources/cbs/index.ts";
import { valuesRead as libValuesRead } from "../../../src/sources/cbs/lib.ts";
import { buildQuery, plan, requests, run, valuesRead, type Plan } from "../../../src/sources/cbs/query.ts";
import type { Query } from "../../../src/sources/cbs/types.ts";
import { type FakeCode, type FakeDim, type FakeMeasure, type FakeTable, fakeCbs } from "../../fixtures/cbs/fake.ts";
import { ALL_TABLES, BEVOLKING, KWB_2025, KWB_2026, ONTWIKKELING } from "../../fixtures/cbs/tables.ts";
import { drive, json, testSession, text, type Route, type TestSession } from "../../support/effect.ts";
import { latch, holds, until } from "../../support/latch.ts";

// ---------- tables ----------

function codes(n: number, code: (i: number) => string): FakeCode[] {
  return Array.from({ length: n }, (_, i) => ({ id: code(i), title: code(i) }));
}

function four(i: number): string {
  return String(i + 1).padStart(4, "0");
}

function gemeenten(n: number): FakeCode[] {
  return codes(n, (i) => `GM${four(i)}`);
}

const YEARS = codes(11, (i) => `${2015 + i}JJ00`);

function measures(n: number): FakeMeasure[] {
  return Array.from({ length: n }, (_, i) => ({ id: `M${i}`, title: `Aantal ${i}` }));
}

function table(id: string, backend: "v4" | "v3", dims: FakeDim[], ms: number): FakeTable {
  return { id, title: id, backend, dims, measures: measures(ms) };
}

function bigDims(regions: number): FakeDim[] {
  return [
    { id: "Soort", kind: "Dimension", codes: [{ id: "T001", title: "Totaal" }, ...codes(5, (i) => `S${i}`)] },
    { id: "RegioS", kind: "GeoDimension", codes: gemeenten(regions) },
    { id: "Perioden", kind: "TimeDimension", codes: YEARS },
  ];
}

/** The same table with `n` gemeenten (and no other region). */
function withGemeenten(t: FakeTable, n: number): FakeTable {
  return { ...t, dims: t.dims.map((d) => (d.id === "RegioS" ? { ...d, ended: [], codes: gemeenten(n), groups: [] } : d)) };
}

const BIG = table("BIG", "v4", bigDims(20_000), 11);
const BIG3 = table("BIG3", "v3", bigDims(20_000), 11);

/** One region, one period, many topics: 2 000 rows are the most one answer reads. */
const WIDE = table("WIDE", "v3", [{ id: "Soort", kind: "Dimension", codes: codes(1_500, (i) => `S${four(i)}`) }], 100);

// ---------- harness ----------

let session: TestSession;
let route: Route;

const noRows: Route = (u, c) => (/\/(Observations|TypedDataSet)$/.test(u.pathname) ? json({ value: [] }) : route(u, c));

function serve(tables: FakeTable[], data: Route = noRows): void {
  route = fakeCbs(tables);
  current = data;
}

let current: Route = noRows;

beforeEach(() => {
  serve([...ALL_TABLES]);
  session = testSession({ route: (u, c) => current(u, c), clock: "test" });
});
afterEach(() => session.dispose());

function callE(name: string, input: Record<string, unknown>): Effect.Effect<unknown, unknown, ToolServices> {
  const t = source.tools.find((x) => x.name === name) as ToolDef;
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => t.handler(i));
}

function call<T = unknown>(name: string, input: Record<string, unknown>): Promise<T> {
  return session.run(drive(callE(name, input), 100, 10_000, 4_500)) as Promise<T>;
}

function dataCalls(): string[] {
  return session.world.calls.map((c) => c.url).filter((u) => /\/(Observations|TypedDataSet)/.test(u));
}

/** The refusal of a call that may not ask for any data. */
async function refused(name: string, input: Record<string, unknown>): Promise<ToolInputError> {
  const e = await call(name, input).then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(ToolInputError);
  expect(dataCalls()).toEqual([]);
  return e as ToolInputError;
}

async function passes(name: string, input: Record<string, unknown>): Promise<void> {
  await call(name, input);
  expect(dataCalls().length).toBeGreaterThan(0);
}

const OVER = /this question reads about (\d+) values .*; one answer reads at most 200000/;

// ---------- the count ----------

describe("valuesRead", () => {
  function q(backend: "v4" | "v3", n: number, top?: number): Query {
    return { meta: { backend }, measures: measures(n), ...(top ? { top: { n: top, desc: true } } : {}) } as unknown as Query;
  }
  function p(rows: number, urls = 1): Plan {
    return { rows, urls: Array.from({ length: urls }, () => ""), estimate: 0, counts: {}, shares: [] };
  }
  test.each([
    ["v4: rows x measures", q("v4", 5), p(18_310), 91_550],
    ["v3: rows x measures", q("v3", 5), p(18_310), 91_550],
    ["v4 top, one request", q("v4", 1, 10), p(220_000), 10],
    ["v4 top, each request returns its own", q("v4", 1, 10), p(220_000, 3), 30],
    ["v4 top above the selection", q("v4", 1, 50), p(20), 20],
    ["v3 top: every row is read", q("v3", 1, 10), p(220_000), 220_000],
    ["no dimension varies", q("v4", 121), p(1), 121],
  ])("%s", (_name, query, plan, want) => {
    expect(valuesRead(query, plan)).toBe(want);
    expect(libValuesRead).toBe(valuesRead);
  });
});

// ---------- cbs_query ----------

describe.each([
  ["v4", "BIG", BIG],
  ["v3", "BIG3", BIG3],
])("cbs_query on %s", (_api, id, t) => {
  const all = (n: number) => measures(n).map((m) => m.id).join(",");
  const query = { table: id, filters: { RegioS: "*", Perioden: "2025" }, maxRows: 100_000 };

  beforeEach(() => serve([t]));

  test("the limit itself passes", async () => {
    await passes("cbs_query", { ...query, measures: all(10) });
  });
  test("one measure more is refused before any data request, and before maxRows", async () => {
    const e = await refused("cbs_query", { table: id, filters: query.filters, measures: all(11) });
    expect(e.message).toBe("this question reads about 220000 values (20000 RegioS x 11 measures); one answer reads at most 200000");
    // the lines after it say where CBS has its own files (statline-hint.test.ts)
    expect(e.hint?.split("\n")[0]).toBe("Ask for less, for example at most 10 of the 11 measures (with maxRows 20000), or at most 18181 of the 20000 RegioS (with maxRows 18181), as a level within one provincie or gemeente.");
  });
  test("countOnly still answers above the limit", async () => {
    const r = await call<{ schatting: number }>("cbs_query", { ...query, measures: all(11), countOnly: true });
    expect(r.schatting).toBe(id === "BIG" ? 220_000 : 20_000);
    expect(dataCalls()).toEqual([]);
  });
  test("compareTo reads both periods", async () => {
    const input = { table: id, filters: { RegioS: "*", Soort: "*" }, measures: "M0", maxRows: 100_000 };
    const e = await refused("cbs_query", { ...input, period: "2025", compareTo: "2024" });
    expect(e.message).toMatch(OVER);
    await passes("cbs_query", { ...input, filters: { RegioS: "*", Soort: "T001,S0" }, period: "2025" });
  });
  test.each([
    ["aggregateTo", { aggregateTo: "provincie" }, "2016..2025", "M0,M1", "400000 values (20000 RegioS x 10 Perioden x 2 measures)"],
    ["perInhabitant", { perInhabitant: true }, "2015..2025", "M0", "220000 values (20000 RegioS x 11 Perioden x 1 measure)"],
  ])("%s reads every gemeente row it uses", async (_name, extra, years, ms, reads) => {
    const e = await refused("cbs_query", { table: id, filters: { RegioS: "GM*", Perioden: years }, measures: ms, maxRows: 100_000, ...extra });
    expect(e.message).toContain(`reads about ${reads}`);
  });
});

describe("top", () => {
  const input = { filters: { RegioS: "*", Perioden: "*" }, measures: "M0", top: 5 };
  test("v4 ranks server-side: a huge selection still answers", async () => {
    serve([BIG]);
    await passes("cbs_query", { table: "BIG", ...input });
  });
  test("v3 reads every row before it ranks", async () => {
    serve([BIG3]);
    expect((await refused("cbs_query", { table: "BIG3", ...input })).message).toMatch(OVER);
  });
});

describe("cells", () => {
  function four4(last: number): FakeTable {
    const dims: FakeDim[] = ["A", "B", "C", "D"].map((id, i) => ({ id, kind: "Dimension", codes: codes(i === 3 ? last : 10, (n) => `${id}${n}`) }));
    return table("CELLS", "v4", dims, 1);
  }
  const input = { table: "CELLS", filters: { A: "*", B: "*", C: "*", D: "*" }, maxRows: 100_000 };
  test("an answer under the limit passes", async () => {
    serve([four4(44)]);
    await passes("cbs_query", input);
  });
  test("every row also repeats a code and a name per dimension: too many cells are refused", async () => {
    serve([four4(45)]);
    const e = await refused("cbs_query", input);
    expect(e.message).toBe("this answer would hold about 405000 cells (45000 rows of 9 columns); one answer holds at most 400000");
    expect(e.hint).toBe("Ask for less, for example at most 44 of the 45 D, or at most 9 of the 10 A, or at most 9 of the 10 B.\nIf the user wants a file: on StatLine they can select fewer than 1000000 cells and save them as CSV, with the download icon at the top right: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/CELLS/table\nOr the whole table as a ZIP with codes, which can be hundreds of MB: https://datasets.cbs.nl/csv/CBS/nl/CELLS");
  });
});

describe("questions that stay below the limit", () => {
  test("5 measures x 18 310 regions", async () => {
    serve([table("REGIOS", "v4", [{ id: "RegioS", kind: "GeoDimension", codes: gemeenten(18_310) }], 5)], (u, c) => route(u, c));
    const r = await call<{ rijen: unknown[] }>("cbs_query", { table: "REGIOS", filters: { RegioS: "*" }, maxRows: 20_000 });
    expect(r.rijen.length).toBe(18_310);
  });
  test("a split v3 question: 15 measures, 12 periods, 1 000 regions", async () => {
    const dims: FakeDim[] = [
      { id: "RegioS", kind: "GeoDimension", codes: gemeenten(1_000) },
      { id: "Perioden", kind: "TimeDimension", codes: codes(12, (i) => `${2014 + i}JJ00`) },
    ];
    serve([table("SPLIT", "v3", dims, 15)], (u, c) => route(u, c));
    const regions = gemeenten(1_000).map((c) => c.id).join(",");
    const r = await call<{ rijen: unknown[] }>("cbs_query", { table: "SPLIT", filters: { RegioS: regions, Perioden: "*" }, maxRows: 20_000 });
    expect(r.rijen.length).toBe(12_000);
    expect(dataCalls().length).toBeGreaterThan(1);
  });
});

// ---------- every refusal names numbers that pass ----------

/** The options of a hint: "at most n of the m name". */
function options(hint: string | undefined): { n: number; of: number; name: string }[] {
  return [...(hint ?? "").matchAll(/at most (\d+) of the (\d+) (\w+)/g)].map((m) => ({ n: Number(m[1]), of: Number(m[2]), name: m[3] as string }));
}

describe.each([
  ["v4", "BIG", BIG],
  ["v3", "BIG3", BIG3],
])("the numbers a refusal names pass on %s", (_api, id, t) => {
  const regions = (n: number) => gemeenten(n).map((c) => c.id).join(",");
  const ms = (n: number) => measures(n).map((m) => m.id).join(",");
  const years = (n: number) => YEARS.slice(0, n).map((c) => c.id.slice(0, 4)).join(",");
  /** The call with one suggestion followed. */
  function input(counts: { RegioS: number; Perioden: number; measures: number }, maxRows: number): Record<string, unknown> {
    const RegioS = counts.RegioS === 20_000 ? "*" : regions(counts.RegioS);
    return { table: id, filters: { RegioS, Perioden: years(counts.Perioden) }, measures: ms(counts.measures), maxRows };
  }

  beforeEach(() => serve([t]));

  test("values: every suggestion is accepted", async () => {
    const asked = { RegioS: 20_000, Perioden: 3, measures: 5 };
    const e = await refused("cbs_query", input(asked, 100_000));
    const got = options(e.hint);
    expect(got.map((o) => o.name)).toEqual(["Perioden", "measures", "RegioS"].filter((name) => got.some((o) => o.name === name)));
    expect(got.length).toBeGreaterThan(0);
    for (const o of got) await passes("cbs_query", input({ ...asked, [o.name]: o.n }, 100_000));
  });
  test("more rows than maxRows can be: numbers instead of raising it", async () => {
    const asked = { RegioS: 20_000, Perioden: 11, measures: 1 };
    const e = await refused("cbs_query", { ...input(asked, 100_000), filters: { RegioS: "*", Perioden: "2015..2025" } });
    expect(e.message).toContain("reads about 220000 values");
    expect(options(e.hint)).toEqual([
      // one measure over several periods gets a trend: 7 columns, so 57 142 rows
      { n: 2, of: 11, name: "Perioden" },
      { n: 5194, of: 20_000, name: "RegioS" },
    ]);
    await passes("cbs_query", input({ ...asked, Perioden: 2 }, 100_000));
    await passes("cbs_query", input({ ...asked, RegioS: 5_194 }, 100_000));
  });
  test("rows above the highest maxRows at a low maxRows: every number comes with the maxRows it needs", async () => {
    const asked = { RegioS: 20_000, Perioden: 6, measures: 1 };
    const e = await refused("cbs_query", { ...input(asked, 500), filters: { RegioS: "*", Perioden: "2015..2020" } });
    expect(e.message).toContain("can return up to 120000 rows (more than maxRows 500)");
    const suggestions = [...(e.hint ?? "").matchAll(/at most (\d+) of the \d+ (\w+) \(with maxRows (\d+)\)/g)];
    expect(suggestions.map((m) => m[2])).toEqual(["Perioden", "RegioS"]);
    for (const [, n, name, maxRows] of suggestions) await passes("cbs_query", input({ ...asked, [name as string]: Number(n) }, Number(maxRows)));
  });
});

describe("a suggestion can be sent as a list of codes", () => {
  const LEVEL = ", as a level within one provincie or gemeente";
  /** The largest number of the first codes that one argument holds. */
  function sent(codes: readonly string[], n: number): void {
    expect(codes.slice(0, n).join(",").length).toBeLessThanOrEqual(DEFAULT_MAX_ARG_LENGTH);
    expect(codes.slice(0, n + 1).join(",").length).toBeGreaterThan(DEFAULT_MAX_ARG_LENGTH);
  }

  test("a number of codes of one dimension is at most what one argument lists", async () => {
    const ids = codes(60_000, (i) => `S${String(i).padStart(6, "0")}`);
    serve([table("LONG", "v4", [{ id: "Soort", kind: "Dimension", codes: ids }, { id: "Perioden", kind: "TimeDimension", codes: YEARS }], 1)]);
    const e = await refused("cbs_query", { table: "LONG", filters: { Soort: "*", Perioden: "2015..2018" }, maxRows: 100_000 });
    const soort = options(e.hint).find((o) => o.name === "Soort");
    expect(soort).toMatchObject({ of: 60_000 });
    const list = ids.map((c) => c.id);
    sent(list, soort?.n ?? 0);
    await passes("cbs_query", { table: "LONG", filters: { Soort: list.slice(0, soort?.n).join(","), Perioden: "2015..2018" }, maxRows: 100_000 });
  });

  test("so is a number of measures", async () => {
    const t = table("MANY", "v4", [{ id: "RegioS", kind: "GeoDimension", codes: gemeenten(100) }], 3_000);
    serve([t]);
    const e = await refused("cbs_query", { table: "MANY", filters: { RegioS: "*" } });
    const measure = options(e.hint).find((o) => o.name === "measures");
    const list = t.measures.map((m) => m.id);
    sent(list, measure?.n ?? 0);
    await passes("cbs_query", { table: "MANY", filters: { RegioS: "*" }, measures: list.slice(0, measure?.n).join(",") });
  });

  test("regions that cannot be listed are named as a level", async () => {
    serve([BIG]);
    const e = await refused("cbs_query", { table: "BIG", filters: { RegioS: "*", Perioden: "2015..2025" }, measures: "M0", maxRows: 100_000 });
    expect(e.hint).toContain(`at most 5194 of the 20000 RegioS${LEVEL}`);
  });

  test("a number of regions one argument lists stays a number", async () => {
    serve([table("SMALLGEO", "v4", [{ id: "RegioS", kind: "GeoDimension", codes: gemeenten(300) }], 1_000)]);
    const e = await refused("cbs_query", { table: "SMALLGEO", filters: { RegioS: "*" }, maxRows: 100_000 });
    expect(e.hint).toContain("at most 200 of the 300 RegioS");
    expect(e.hint).not.toContain(LEVEL);
  });
});

// ---------- shortcuts ----------

describe("demographic shortcuts", () => {
  const age = { level: "gemeente", period: "2025", gemiddeldeLeeftijd: true };
  test.each([
    ["mean age, one period", 1_851, age],
    ["mean age, two periods: a request each", 1_000, { ...age, compareTo: "2024" }],
    ["age bands", 1_000, { level: "gemeente", period: "2025", ageBands: "0-17,65+" }],
  ])("%s passes at %i gemeenten", async (_name, n, input) => {
    serve([withGemeenten(BEVOLKING, n)]);
    await passes("cbs_population", { ...input, maxRows: 100_000 });
  });
  test.each([
    ["mean age, one period", 1_852, age],
    ["age bands", 5_000, { level: "gemeente", period: "2025", ageBands: "0-17,65+" }],
  ])("%s of one period is refused at %i gemeenten: every single year counts", async (_name, n, input) => {
    serve([withGemeenten(BEVOLKING, n)]);
    const e = await refused("cbs_population", input);
    expect(e.message).toMatch(OVER);
    expect(e.message).toContain("Leeftijd");
  });
  test.each([
    ["mean age", { gemiddeldeLeeftijd: true }, 2_000],
    ["age bands", { ageBands: "0-17,65+" }, 5_000],
  ])("%s: the call a refusal suggests is accepted", async (_name, extra, n) => {
    serve([withGemeenten(BEVOLKING, n)]);
    const e = await refused("cbs_population", { level: "gemeente", period: "2025", ...extra });
    // the ages cannot be chosen here, so only the regions can be fewer
    const [option, ...others] = options(e.hint);
    expect([option?.name, option?.of, others]).toEqual(["RegioS", n, []]);
    const regions = gemeenten(option?.n ?? 0).map((c) => c.id).join(",");
    await passes("cbs_population", { regions, period: "2025", maxRows: 100_000, ...extra });
  });
  test("cbs_age_pyramid counts ages x sexes", async () => {
    serve([withGemeenten(BEVOLKING, 1_000)]);
    const e = await refused("cbs_age_pyramid", { level: "gemeente", period: "2025" });
    expect(e.message).toContain("2 Geslacht x 107 Leeftijd");
  });
  test("cbs_age_pyramid below the limit", async () => {
    serve([withGemeenten(BEVOLKING, 900)]);
    await passes("cbs_age_pyramid", { level: "gemeente", period: "2025", maxRows: 100_000 });
  });
  test.each([
    [9_090, true],
    [9_091, false],
  ])("cbs_migration with 11 measures and 2 years for %i gemeenten (passes: %p)", async (n, ok) => {
    serve([withGemeenten(ONTWIKKELING, n)]);
    const input = { level: "gemeente", period: "2023..2024", measures: ONTWIKKELING.measures.map((m) => m.id).join(","), maxRows: 100_000 };
    if (ok) await passes("cbs_migration", input);
    else expect((await refused("cbs_migration", input)).message).toContain("reads about 200002 values");
  });
});

// ---------- cbs_neighbourhood ----------

function buurten(n: number): FakeDim {
  return { id: "WijkenEnBuurten", kind: "GeoDetailDimension", codes: [{ id: "GM0363", title: "Amsterdam" }, ...codes(n, (i) => `BU0363${four(i)}`)] };
}

describe("cbs_neighbourhood", () => {
  const topics = measures(99);
  const asked = (more: readonly FakeMeasure[]) => [...topics, ...more].map((m) => m.title).join(",");
  const older: FakeMeasure[] = [
    { id: "X1", title: "Zonnepanelen" },
    { id: "X2", title: "Laadpalen" },
  ];
  function kwb(n: number): FakeTable[] {
    return [
      { ...KWB_2026, backend: "v3", dims: [buurten(n)], measures: topics, value: () => 1 },
      { ...KWB_2025, backend: "v3", dims: [buurten(n)], measures: older, value: () => 2 },
    ];
  }
  const input = { within: "Amsterdam", level: "buurt" };

  test("a profile of too many areas and measures is refused before any data request", async () => {
    serve([{ ...KWB_2026, dims: [buurten(2_001)], measures: measures(100) }]);
    const e = await refused("cbs_neighbourhood", { ...input, measures: measures(100).map((m) => m.title).join(",") });
    expect(e.message).toContain("reads about 200100 values");
  });
  test("an older table that still fits is read", async () => {
    serve(kwb(1_900), (u, c) => route(u, c));
    const r = await call<{ aangevuld?: string; let?: string }>("cbs_neighbourhood", { ...input, measures: asked(older) });
    expect(r.aangevuld).toContain("86165NED");
    expect(r.let ?? "").not.toContain("older tables not read");
  });
  test("an older table that no longer fits is skipped, and the answer says so", async () => {
    serve(kwb(2_000), (u, c) => route(u, c));
    const r = await call<{ aangevuld?: string; let?: string; rijen: unknown[] }>("cbs_neighbourhood", { ...input, measures: asked(older) });
    expect(r.rijen.length).toBe(2_000);
    expect(r.aangevuld).toBeUndefined();
    expect(r.let).toContain("older tables not read: the answer would pass 200000 values");
    expect(dataCalls().filter((u) => u.includes("86165NED"))).toEqual([]);
  });
});

// ---------- ages added up per request ----------

/** 1988 to 2014 of the real table have no single years from 95 up, only "95 jaar of ouder"; here the years before 2015 do. */
function ageValue(o: Record<string, string>): number | null {
  const region = Number((o.RegioS as string).slice(2));
  const year = Number((o.Perioden as string).slice(0, 4));
  const age = o.Leeftijd as string;
  const old = 1 + ((region + year) % 3);
  const sex = o.Geslacht === "3000" ? 2 : 1;
  const early = year < 2015;
  if (age === "10000") return sex * (65 + 41 * old);
  if (age === "p95") return early ? sex * 11 * old : 7;
  const a = Number(age.slice(1));
  if (early && a >= 95) return null;
  return sex * (a >= 65 ? old : 1);
}

const PERIODS = codes(12, (i) => `${2012 + i}JJ00`);

function ageTable(regions: number): FakeTable {
  const t = withGemeenten(BEVOLKING, regions);
  return { ...t, dims: t.dims.map((d) => (d.id === "Perioden" ? { ...d, codes: PERIODS } : d)) };
}

/** The codes of one dimension that a v4 `$filter` selects. */
function selected(d: FakeDim, clauses: readonly string[]): string[] {
  const all = d.codes.map((c) => c.id);
  for (const c of clauses) {
    if (c.startsWith(`startswith(${d.id},`)) {
      const prefix = c.split("'")[1] as string;
      return all.filter((id) => id.startsWith(prefix));
    }
    if (c.startsWith(`${d.id} eq `) || c.startsWith(`${d.id} in `)) {
      const listed = new Set([...c.matchAll(/'([^']*)'/g)].map((m) => m[1]));
      return all.filter((id) => listed.has(id));
    }
  }
  return all;
}

/** Observations of the selected codes only: the fake host walks the whole table for each request, too slow here. */
function ageData(t: FakeTable): Route {
  return (u, c) => {
    if (!isData(u)) return route(u, c);
    const clauses = (u.searchParams.get("$filter") ?? "").split(" and ");
    let combos: Record<string, string>[] = [{ Measure: "M000352" }];
    for (const d of t.dims) combos = combos.flatMap((o) => selected(d, clauses).map((id) => ({ ...o, [d.id]: id })));
    return json({ value: combos.map((o) => ({ ...o, Value: ageValue(o), ValueAttribute: ageValue(o) === null ? "Impossible" : "None" })) });
  };
}

function serveAges(regions: number): void {
  const t = ageTable(regions);
  serve([t], ageData(t));
}

interface Answer {
  rijen: Record<string, unknown>[];
  let?: string;
}

describe("ages added up per request", () => {
  const regions = 100;
  const years = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i);
  const age = { level: "gemeente", gemiddeldeLeeftijd: true, maxRows: 100_000 };
  const bands = { level: "gemeente", ageBands: "0-17,65+", maxRows: 100_000 };

  beforeEach(() => serveAges(regions));

  /** The rows of one call per period: one request each. */
  async function apart(input: Record<string, unknown>, periods: readonly number[]): Promise<Record<string, unknown>[]> {
    const rows: Record<string, unknown>[] = [];
    for (const y of periods) {
      const r = await call<Answer & { vast: Record<string, string> }>("cbs_population", { ...input, period: String(y) });
      for (const x of r.rijen) rows.push({ ...x, Perioden: `${y}JJ00`, Perioden_titel: `${y}JJ00` });
    }
    return rows;
  }

  /** Rows by region and period, so that the order of a one-request call does not matter. */
  function byKey(rows: readonly Record<string, unknown>[]): unknown[] {
    return rows.map((r) => [r.RegioS, r.Perioden, r.leeftijd ?? "", r.Geslacht ?? "", r.gemiddeldeLeeftijd, r.mediaanLeeftijd, r.pct]).sort();
  }

  test.each([
    ["mean age, 10 periods", age, 2014, 10],
    ["mean age, 11 periods", age, 2012, 11],
    ["age bands, 11 periods", bands, 2012, 11],
    ["mean age, men and women", { ...age, sex: "m,v" }, 2012, 11],
  ])("%s in one call equal the calls of one period", async (_name, input, from, n) => {
    // bands read fewer ages: more regions, so that one request is not enough
    if ("ageBands" in input) serveAges(2 * regions);
    const periods = years(from, n);
    const all = await call<Answer>("cbs_population", { ...input, period: `${from}..${from + n - 1}` });
    expect(dataCalls().length).toBeGreaterThan(1);
    const one = await apart(input, periods);
    expect(all.rijen.length).toBe(one.length);
    expect(byKey(all.rijen)).toEqual(byKey(one));
  });
  test("the rows are in table order: region within period order kept", async () => {
    const r = await call<Answer>("cbs_population", { ...age, period: "2012..2023" });
    const keys = r.rijen.map((x) => `${x.RegioS}|${x.Perioden}`);
    expect(keys).toEqual([...keys].sort());
  });
  test("* as period equals every period listed", async () => {
    const star = await call<Answer>("cbs_population", { ...age, period: "*" });
    const listed = await call<Answer>("cbs_population", { ...age, period: "2012..2023" });
    expect(byKey(star.rijen)).toEqual(byKey(listed.rijen));
    expect(star.rijen.length).toBe(regions * 12);
  });
  test("the note on the open class names the periods before 2015 only", async () => {
    const r = await call<Answer>("cbs_population", { ...age, period: "2012..2023" });
    const note = r.let?.split("; ").find((n) => n.includes("no single years above 94")) ?? "";
    expect(note).toStartWith("2012JJ00, 2013JJ00, 2014JJ00: ");
  });
  test.each([
    ["mean age", age, 400],
    ["age bands", bands, 700],
  ])("%s: the note names the periods in order, also when the first request ends last", async (_name, input, many) => {
    // so many regions that the periods before 2015 are split over requests
    const t = ageTable(many);
    const held = latch(ageData(t), (u) => isData(u) && (u.searchParams.get("$filter") ?? "").includes("'2012JJ00'"));
    serve([t], held.route);
    const r = await session.run(
      drive(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(callE("cbs_population", { ...input, period: "2012..2023" }));
          yield* until(() => dataCalls().some((u) => u.includes("2023JJ00")), "the other requests");
          held.open();
          return yield* Fiber.join(fiber);
        }),
      ),
    );
    expect(dataCalls().filter((u) => /201[2-4]JJ00/.test(decodeURIComponent(u))).length).toBeGreaterThan(1);
    const note = (r as Answer).let?.split("; ").find((n) => n.includes("no single years above 94")) ?? "";
    expect(note).toStartWith("2012JJ00, 2013JJ00, 2014JJ00: ");
  });
  test("compareTo, top and ascending rank over every request", async () => {
    const input = { ...age, period: "2023", compareTo: "2012" };
    const list = Array.from({ length: 950 }, (_, i) => `GM${four(i)}`).join(",");
    serveAges(950);
    const { level: _level, ...listed } = input;
    const cmp = await call<Answer>("cbs_population", { ...listed, regions: list, top: 3 });
    expect(cmp.rijen.length).toBe(3);
    expect(dataCalls().length).toBeGreaterThan(1);
    const two = await call<Answer>("cbs_population", { ...listed, regions: cmp.rijen.map((x) => x.RegioS).join(",") });
    expect(two.rijen.map((x) => x.verschil).sort()).toEqual(cmp.rijen.map((x) => x.verschil).sort());
    const young = await call<Answer>("cbs_population", { gemiddeldeLeeftijd: true, maxRows: 100_000, regions: list, period: "2023", top: 5, ascending: true });
    const means = young.rijen.map((x) => x.gemiddeldeLeeftijd as number);
    expect(means).toEqual([...means].sort((a, b) => a - b));
  });
  test("listed regions, too many for one request, are split", async () => {
    serveAges(1_000);
    const list = (from: number, n: number) => Array.from({ length: n }, (_, i) => `GM${four(from + i)}`).join(",");
    const input = { gemiddeldeLeeftijd: true, period: "2023", maxRows: 100_000 };
    const all = await call<Answer>("cbs_population", { ...input, regions: list(0, 1_000) });
    expect(dataCalls().length).toBeGreaterThan(1);
    const first = await call<Answer>("cbs_population", { ...input, regions: list(0, 500) });
    const rest = await call<Answer>("cbs_population", { ...input, regions: list(500, 500) });
    expect(byKey(all.rijen)).toEqual(byKey([...first.rijen.map((x) => ({ ...x, Perioden: undefined })), ...rest.rijen]));
  });
});

/** The rows a v3 `$filter` selects: or-groups of padded keys or prefixes, joined with and. */
function selectedV3(t: FakeTable, filter: string): Record<string, string>[] {
  const clauses = new Map(filter.split(" and ").map((c) => [/^\(*(?:startswith\()?(\w+)/.exec(c)?.[1] ?? "", c]));
  let combos: Record<string, string>[] = [{}];
  for (const d of t.dims) {
    const clause = clauses.get(d.id);
    let ids = d.codes.map((c) => c.id);
    if (clause) {
      const listed = new Set([...clause.matchAll(/'([^']*)'/g)].map((m) => (m[1] as string).trim()));
      const prefixes = clause.includes("startswith(") ? [...listed] : [];
      ids = ids.filter((id) => (prefixes.length ? prefixes.some((p) => id.startsWith(p)) : listed.has(id)));
    }
    combos = combos.flatMap((o) => ids.map((id) => ({ ...o, [d.id]: id })));
  }
  return combos;
}

/**
 * TypedDataSet of the selected codes only, as the v3 host answers: padded keys, HTTP 500 above 10 000 rows on the
 * ODataApi and pages of 10 000 rows on the ODataFeed.
 */
function ageDataV3(t: FakeTable): Route {
  const widths = new Map(t.dims.map((d) => [d.id, d.codes.reduce((w, c) => Math.max(w, c.id.length), 0)]));
  const built = new Map<string, Record<string, unknown>[]>();
  function rowsOf(filter: string, select: string): Record<string, unknown>[] {
    const key = `${select}|${filter}`;
    let rows = built.get(key);
    if (rows) return rows;
    const wanted = select.split(",");
    rows = selectedV3(t, filter).map((o) => {
      const row: Record<string, unknown> = {};
      for (const k of wanted) row[k] = k in o ? (o[k] as string).padEnd(widths.get(k) ?? 0) : ageValue(o);
      return row;
    });
    built.set(key, rows);
    return rows;
  }
  return (u, c) => {
    if (!isData(u)) return route(u, c);
    const rows = rowsOf(u.searchParams.get("$filter") ?? "", u.searchParams.get("$select") ?? "");
    if (u.pathname.startsWith("/ODataApi/")) {
      if (rows.length <= 10_000) return json({ value: rows });
      return json({ "odata.error": { message: { value: "select less than 10000 records" } } }, 500);
    }
    const skip = Number(u.searchParams.get("$skip") ?? 0);
    const next = new URL(u);
    next.searchParams.set("$skip", String(skip + 10_000));
    return json({ value: rows.slice(skip, skip + 10_000), ...(skip + 10_000 < rows.length ? { "odata.nextLink": next.href } : {}) });
  };
}

describe("ages added up per request on a v3 table", () => {
  const forms: Record<string, Record<string, unknown>> = {
    "mean age, one period": { gemiddeldeLeeftijd: true, period: "2023" },
    "mean age, three periods": { gemiddeldeLeeftijd: true, period: "2013..2015" },
    "age bands, one period": { ageBands: "0-17,65+", period: "2023" },
    "age bands, three periods": { ageBands: "0-17,65+", period: "2013..2015" },
    "mean age compared": { gemiddeldeLeeftijd: true, period: "2023", compareTo: "2014" },
  };

  /** The same call on a fresh session, so that no stored answer of another backend is used. */
  async function answer(backend: "v4" | "v3" | "lag", regions: number, form: string): Promise<Record<string, unknown>[]> {
    await session.dispose();
    const t: FakeTable = { ...ageTable(regions), backend };
    serve([t], backend === "v4" ? ageData(t) : ageDataV3(t));
    session = testSession({ route: (u, c) => current(u, c), clock: "test" });
    const r = await call<Answer>("cbs_population", { level: "gemeente", maxRows: 100_000, ...forms[form] });
    const key = (x: Record<string, unknown>) => `${x.RegioS}|${x.Perioden}|${x.leeftijd}`;
    return r.rijen.sort((a, b) => key(a).localeCompare(key(b)));
  }

  test("280 listed gemeenten, three sexes and seven years: 40 requests on the feed, each of two pages", async () => {
    // 69 single ages are enough to pass the row cap with a fortieth of this question
    const full = ageTable(280);
    const t: FakeTable = { ...full, dims: full.dims.map((d) => (d.id === "Leeftijd" ? { ...d, codes: d.codes.slice(0, 70) } : d)) };
    const input = { regions: gemeenten(280).map((c) => c.id).join(","), sex: "totaal,m,v", period: "2012..2018", gemiddeldeLeeftijd: true, maxRows: 100_000 };
    const key = (x: Record<string, unknown>) => `${x.RegioS}|${x.Perioden}|${x.Geslacht}`;
    async function sorted(backend: "v4" | "v3"): Promise<Record<string, unknown>[]> {
      await session.dispose();
      const b: FakeTable = { ...t, backend };
      serve([b], backend === "v4" ? ageData(b) : ageDataV3(b));
      session = testSession({ route: (u, c) => current(u, c), clock: "test" });
      const r = await call<Answer>("cbs_population", input);
      return r.rijen.sort((x, y) => key(x).localeCompare(key(y)));
    }
    const want = await sorted("v4");
    expect(want).toHaveLength(280 * 3 * 7);
    expect(await sorted("v3")).toEqual(want);
    expect(dataCalls()).toHaveLength(80);
    // the ODataApi would refuse every one of these requests, so none is asked of it
    expect(dataCalls().filter((u) => u.includes("/ODataApi/"))).toEqual([]);
  }, 30_000);
  test("one period of three sexes of every gemeente is more than one request may hold", async () => {
    serve([{ ...ageTable(835), backend: "v3" }]);
    const e = await refused("cbs_population", { level: "gemeente", sex: "totaal,m,v", period: "2012..2014", gemiddeldeLeeftijd: true, maxRows: 100_000 });
    // three sexes, three periods and 108 ages multiply to far more than this, so the refusal names no factors
    expect(e.message).toBe("one request of this question reads about 270540 values; one answer reads at most 200000");
  });

  describe.each([300, 835])("%d gemeenten", (regions) => {
    test.each(Object.keys(forms))(
      "%s: the same answer as the v4 table gives, also when v4 lags",
      async (form) => {
        const want = await answer("v4", regions, form);
        expect(want.length).toBeGreaterThanOrEqual(regions);
        for (const backend of ["v3", "lag"] as const) {
          const got = await answer(backend, regions, form);
          expect(dataCalls().some((u) => u.includes("opendata.cbs.nl"))).toBe(true);
          expect(got).toEqual(want);
        }
      },
      30_000,
    );
  });
});

describe("what one call reads in all", () => {
  const input = { level: "gemeente", gemiddeldeLeeftijd: true, period: "*", maxRows: 100_000 };
  function thirtyYears(regions: number): FakeTable {
    const t = withGemeenten(BEVOLKING, regions);
    return { ...t, dims: t.dims.map((d) => (d.id === "Perioden" ? { ...d, codes: codes(30, (i) => `${1990 + i}JJ00`) } : d)) };
  }
  test("just under MAX_READ passes", async () => {
    serve([thirtyYears(925)]);
    await passes("cbs_population", input);
    expect(dataCalls().length).toBeGreaterThan(20);
  });
  test("over it is refused, and the numbers named pass", async () => {
    serve([thirtyYears(926)]);
    const e = await refused("cbs_population", input);
    expect(e.message).toContain("reads about 3000240 values");
    expect(e.message).toContain("at most 3000000");
    const [periods] = options(e.hint);
    expect(periods).toEqual({ n: 29, of: 30, name: "Perioden" });
    await passes("cbs_population", { ...input, period: `1990..${1990 + 29 - 1}` });
  });
  /** 03759ned has 835 gemeente codes; here with more years than any case may ask. */
  function everyGemeente(): FakeTable {
    const t = withGemeenten(BEVOLKING, 835);
    return { ...t, dims: t.dims.map((d) => (d.id === "Perioden" ? { ...d, codes: codes(40, (i) => `${1988 + i}JJ00`) } : d)) };
  }
  // the numbers the skill text names
  test.each([
    ["mean age", { gemiddeldeLeeftijd: true }, 33],
    ["one band of all ages", { gemiddeldeLeeftijd: false, ageBands: "0+" }, 33],
    ["three age bands", { gemiddeldeLeeftijd: false, ageBands: "0-17,18-64,65+" }, 22],
    ["mean age of men and women apart", { sex: "m,v" }, 16],
  ])("%s of every gemeente has a most number of years", async (_name, extra, most) => {
    serve([everyGemeente()]);
    const e = await refused("cbs_population", { ...input, ...extra, period: `1988..${1988 + most}` });
    expect(options(e.hint)[0]).toEqual({ n: most, of: most + 1, name: "Perioden" });
    await passes("cbs_population", { ...input, ...extra, period: `1988..${1988 + most - 1}` });
  });
  test("one band of some ages reads less: every year passes", async () => {
    serve([everyGemeente()]);
    await passes("cbs_population", { ...input, gemiddeldeLeeftijd: false, ageBands: "65+" });
  });
  test.each([
    ["mean age", { gemiddeldeLeeftijd: true }],
    ["age bands", { ageBands: "0-17,65+" }],
  ])("%s: a request that brings more than it may is refused", async (_name, extra) => {
    serveRows(withGemeenten(BEVOLKING, 2), NO_WAIT + 1);
    const e = await call("cbs_population", { level: "gemeente", period: "2025", ...extra }).catch((x: unknown) => x);
    expect((e as ToolInputError).message).toBe(ONE);
    expect(dataCalls().length).toBe(1);
  });
});

// ---------- other calls get their turn ----------

describe("a fold of stored requests", () => {
  const small = table("SMALL", "v4", [{ id: "RegioS", kind: "GeoDimension", codes: gemeenten(2) }], 1);

  test("another fiber gets a turn between two folds", async () => {
    const value = gemeenten(2).map((g) => ({ Measure: "M0", RegioS: g.id, Value: 1 }));
    serve([small], (u, c) => (isData(u) ? json({ value }) : route(u, c)));
    const log: string[] = [];
    const rows = <T>(x: T): T => {
      log.push("fold");
      return x;
    };
    const other = Effect.gen(function* () {
      for (;;) {
        log.push("other");
        yield* Effect.yieldNow;
      }
    });
    await session.run(
      drive(
        Effect.gen(function* () {
          const q = yield* buildQuery("SMALL", { RegioS: "*" });
          const planned = yield* plan(q);
          const urls = Array.from({ length: 6 }, (_, i) => `https://odata4.cbs.nl/CBS/SMALL/Observations?part=${i}`);
          // small requests are read four at a time
          const read = run(q, { ...planned, urls, shares: urls.map(() => 2), part: 2 }, { together: "Leeftijd", rows });
          yield* read;
          // the second read is answered from the store: nothing waits for the host
          log.length = 0;
          const turns = yield* Effect.forkChild(other);
          yield* read;
          yield* Fiber.interrupt(turns);
        }),
      ),
    );
    expect(dataCalls().length).toBe(6);
    const folds = log.flatMap((x, i) => (x === "fold" ? [i] : []));
    expect(folds.length).toBe(6);
    expect(folds.filter((at, i) => i > 0 && at === (folds[i - 1] as number) + 1)).toEqual([]);
  });
});

// ---------- more rows than estimated ----------

/** The refusal of a read that got more rows than the code lists promised. */
const MORE = "this question reads more than 200000 values, the most one answer reads";
/** The same of one request of a small selection, which may bring no more than a read without waiting. */
const ONE = "one request of this question brought more than 20000 values, several times what its selection holds";
const FEWER = "Ask for fewer periods or measures.";

function isData(u: URL): boolean {
  return /\/(Observations|TypedDataSet)$/.test(u.pathname);
}

/** `rows` rows for every data request; with `next` each page links to another one. */
function serveRows(t: FakeTable, rows: number, next = false): void {
  const page = JSON.stringify(Array.from({ length: rows }, () => ({ Value: 1 })));
  serve([t], (u, c) => {
    if (!isData(u)) return route(u, c);
    const link = next ? `,"@odata.nextLink":"${u.origin}${u.pathname}?page=n","odata.nextLink":"${u.origin}${u.pathname}?page=n"` : "";
    return text(`{"value":${page}${link}}`, 200, "application/json");
  });
}

describe("more rows than estimated", () => {
  const small = table("SMALL", "v4", [{ id: "RegioS", kind: "GeoDimension", codes: gemeenten(2) }], 1);

  async function failure(input: Record<string, unknown>): Promise<string> {
    const e = await call("cbs_query", input).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).hint).toBe(FEWER);
    return (e as ToolInputError).message;
  }

  test("a ranked v4 request may bring what follows from top, not from the size of its selection", async () => {
    const many = table("RANK", "v4", [{ id: "RegioS", kind: "GeoDimension", codes: gemeenten(10_000) }], 1);
    serveRows(many, 30_000);
    expect(await failure({ table: "RANK", filters: { RegioS: "*" }, top: 10 })).toBe(ONE);
  });

  test.each([
    ["v4 next links", small, { table: "SMALL", filters: { RegioS: "*" } }, 9_000, 3, ONE],
    ["v3 feed links", WIDE, { table: "WIDE", filters: { Soort: "*" } }, 1_500, 2, MORE],
  ])("%s: refused, no page after that, nothing stored", async (_name, t, input, rows, pages, refusal) => {
    serveRows(t, rows, true);
    expect(await failure(input)).toBe(refusal);
    expect(dataCalls().length).toBe(pages);
    // asked again: a part was not stored as the whole
    expect(await failure(input)).toBe(refusal);
    expect(dataCalls().length).toBe(2 * pages);
  });
  test("v3 with many measures asks for one row more than it may read, and refuses that many", async () => {
    serveRows(WIDE, 2_001);
    expect(await failure({ table: "WIDE", filters: { Soort: "*" } })).toBe(MORE);
    expect(dataCalls().length).toBe(1);
    expect(decodeURIComponent(dataCalls()[0] ?? "")).toContain("$top=2001");
    expect(await failure({ table: "WIDE", filters: { Soort: "*" } })).toBe(MORE);
    expect(dataCalls().length).toBe(2);
  });
  test("several requests that pass the limit together, also when their pages are stored", async () => {
    // 150 000 values selected, so each request may bring all one answer reads
    const listed = table("LISTED", "v4", [{ id: "RegioS", kind: "GeoDimension", codes: gemeenten(1_500) }], 100);
    serveRows(listed, 100_000);
    const input = { table: "LISTED", filters: { RegioS: gemeenten(1_500).map((c) => c.id).join(",") } };
    expect(await failure(input)).toBe(MORE);
    const asked = dataCalls().length;
    expect(asked).toBeGreaterThan(2);
    // each page is whole and stored: the sum is refused all the same
    expect(await failure(input)).toBe(MORE);
  });
  test("two questions that share one fetch are both refused", async () => {
    serveRows(WIDE, 2_001);
    const input = { table: "WIDE", filters: { Soort: "*" } };
    const one = callE("cbs_query", input).pipe(Effect.flip);
    const [a, b] = (await session.run(drive(Effect.all([one, one], { concurrency: 2 })))) as ToolInputError[];
    expect([a?.message, b?.message]).toEqual([MORE, MORE]);
    expect(dataCalls().length).toBe(1);
  });
  /** One read of `n` requests of three rows each (or of `share` values), with room for `total` values. */
  function reads(n: number, total: number, share = 3) {
    return Effect.gen(function* () {
      const q = yield* buildQuery("SMALL", { RegioS: "*" });
      const urls = Array.from({ length: n }, (_, i) => `https://odata4.cbs.nl/CBS/SMALL/Observations?part=${i}`);
      const p: Plan = { urls, rows: share * n, estimate: share * n, counts: {}, shares: urls.map(() => share) };
      const read = requests(q, p, total);
      return yield* Effect.forEach(urls, read);
    });
  }

  test.each([
    ["a small request may bring what needs no wait", 3, NO_WAIT, true],
    ["and not one value more", 3, NO_WAIT + 1, false],
    ["a large one four times what its selection holds", 30_000, 120_000, true],
    ["and not one value more", 30_000, 120_001, false],
    ["never more than one answer reads", 100_000, MAX_VALUES + 1, false],
  ])("%s", async (_name, share, rows, ok) => {
    serveRows(small, rows);
    const got = await session.run(drive(Effect.result(reads(1, MAX_READ, share))));
    expect(got._tag).toBe(ok ? "Success" : "Failure");
  });
  test("a v3 row counts as one value per measure", async () => {
    // WIDE has 100 measures: 200 rows are the 20 000 values a small request may bring
    for (const [rows, ok] of [[200, true], [201, false]] as const) {
      serveRows(WIDE, rows);
      const got = await session.run(
        drive(
          Effect.result(
            Effect.gen(function* () {
              const q = yield* buildQuery("WIDE", { Soort: "S0001" });
              const u = `https://opendata.cbs.nl/ODataApi/OData/WIDE/TypedDataSet?rows=${rows}`;
              return yield* requests(q, { urls: [u], rows: 1, estimate: 1, counts: {}, shares: [100] }, MAX_READ)(u);
            }),
          ),
        ),
      );
      expect(got._tag).toBe(ok ? "Success" : "Failure");
    }
  });
  test("each request has its own share: the values of the codes it selects", async () => {
    serve([BIG]);
    const { q, p } = await session.run(
      drive(
        Effect.gen(function* () {
          const q = yield* buildQuery("BIG", { RegioS: gemeenten(1_501).map((c) => c.id).join(",") }, "M0,M1");
          return { q, p: yield* plan(q) };
        }),
      ),
    );
    expect(p.urls.length).toBeGreaterThan(1);
    const regions = p.urls.map((u) => (new URL(u).searchParams.get("$filter") ?? "").match(/'GM\d{4}'/g)?.length ?? 0);
    const perRegion = q.measures.length * (p.rows / 1_501);
    expect(p.shares).toEqual(regions.map((n) => n * perRegion));
  });

  test.each([
    [6, true],
    [5, false],
  ])("the requests of one read are added up: %i values for six rows (passes: %p)", async (total, ok) => {
    serveRows(small, 3);
    const got = await session.run(drive(Effect.result(reads(2, total))));
    expect(got._tag).toBe(ok ? "Success" : "Failure");
  });
  test("a shared fetch that one caller's deadline cuts runs again, and its rows count once", async () => {
    serveRows(small, 3);
    const held = latch(current, isData);
    current = held.route;
    const got = await session.run(
      Effect.gen(function* () {
        // room for exactly the three rows: counted twice, they would be refused
        const a = yield* Effect.forkChild(Effect.result(withDeadline("a", 6)(reads(1, 3))));
        yield* until(() => held.started() === 1, "the first request");
        const b = yield* Effect.forkChild(withDeadline("b", 60)(reads(1, 3)));
        yield* holds(() => held.started() === 1, "one shared request");
        yield* TestClock.adjust("10 seconds");
        yield* until(() => held.started() === 2, "the fetch running again");
        held.open();
        return [yield* Fiber.join(a), yield* Fiber.join(b)] as const;
      }),
    );
    expect(got[0]._tag).toBe("Failure");
    expect(got[1].map((rows) => rows.length)).toEqual([3]);
  });
  test("the rows are added up anew each time the same read runs", async () => {
    serve([WIDE], (u, c) => route(u, c));
    const twice = Effect.gen(function* () {
      const q = yield* buildQuery("WIDE", { Soort: "*" });
      const read = run(q);
      yield* read;
      return yield* read;
    });
    await session.run(drive(twice));
  });
});

// ---------- large reads wait for a place ----------

describe("large reads", () => {
  test("only PLACES at once; a small one does not wait", async () => {
    serve([BIG]);
    const held = latch(current, (u) => u.pathname.endsWith("/Observations") && (u.searchParams.get("$filter") ?? "").includes("startswith"));
    current = held.route;
    const large = (year: number) => callE("cbs_query", { table: "BIG", filters: { RegioS: "GM*", Perioden: String(year) }, measures: "M0,M1", maxRows: 100_000 });
    await session.run(
      drive(
        Effect.gen(function* () {
          const fibers = yield* Effect.forEach(Array.from({ length: PLACES + 1 }, (_, i) => 2015 + i), (y) => Effect.forkChild(large(y)), { concurrency: 1 });
          yield* until(() => held.started() === PLACES, "the places are taken");
          yield* holds(() => held.started() === PLACES, "the next large read waits");
          yield* callE("cbs_query", { table: "BIG", filters: { RegioS: "GM0001" } });
          held.open();
          yield* Effect.forEach(fibers, Fiber.join);
        }),
      ),
    );
    expect(held.started()).toBe(PLACES + 1);
    expect(MAX_VALUES).toBeGreaterThan(40_000);
  });
});

// ---------- cbs_raw ----------

describe("cbs_raw", () => {
  const path = "CBS/03759ned/Observations";
  function sent(): string {
    return decodeURIComponent(session.world.calls.at(-1)?.url ?? "");
  }
  test.each([
    ["in params", { path, params: { $top: 5_000 } }],
    ["in the URL", { path: `${path}?$top=5000` }],
    ["in the URL, encoded", { path: `${path}?%24top=5000` }],
    ["in params, encoded", { path, params: "%24top=5000" }],
    ["written twice", { path: `${path}?$top=5`, params: { $TOP: 100_000 } }],
  ])("a $top above the limit is cut to limit + 1: %s", async (_name, input) => {
    serve([BEVOLKING]);
    await call("cbs_raw", { ...input, limit: 10 });
    expect(sent().match(/\$top=\d+/gi)).toContain("$top=11");
    expect(sent()).not.toMatch(/\$top=(5000|100000)/i);
  });
  test("a $top within the limit is the caller's own", async () => {
    serve([BEVOLKING]);
    await call("cbs_raw", { path, params: { $top: 11 }, limit: 10 });
    expect(sent()).toEndWith("?$top=11");
  });
  test("a v3 host: cut to the row cap", async () => {
    serve([BEVOLKING]);
    await call("cbs_raw", { path: "https://opendata.cbs.nl/ODataApi/OData/03759ned/TypedDataSet?$top=50000", limit: 10_000 });
    expect(sent()).toContain("$top=10000");
    expect(sent()).not.toContain("50000");
  });
  test("a body over 16 MB is an input error, and the limit it names passes for a wide table", async () => {
    // 600 columns of a few digits: wider than the tables of the host
    const row = JSON.stringify(Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`Kolom_${i}`, 12_345.6])));
    const page = (n: number) => `{"value":[${Array.from({ length: n }, () => row).join(",")}]}`;
    const pages = new Map([10_000, 501].map((n) => [n, page(n)]));
    serve([BEVOLKING], (u) => text(pages.get(Number(u.searchParams.get("$top"))) ?? "", 200, "application/json"));
    const e = (await call("cbs_raw", { path, limit: 9_999 }).catch((x: unknown) => x)) as ToolInputError;
    expect(e).toBeInstanceOf(ToolInputError);
    expect(e.message).toBe("this answer is over 16 MB");
    expect(e.hint).toBe("Use limit 500 (the default, which fits for every table), or add $select with the columns you need.");
    const r = await call<{ aantal: number }>("cbs_raw", { path, limit: 500 });
    expect(r.aantal).toBe(500);
  });
  /** Every request answers as many rows as it asks with `$top`, of `columns` short columns. */
  function serveColumns(columns: number): void {
    const row = JSON.stringify(Object.fromEntries(Array.from({ length: columns }, (_, i) => [`K${i}`, 1])));
    serve([BEVOLKING], (u) => text(`{"value":[${Array.from({ length: Number(u.searchParams.get("$top")) }, () => row).join(",")}]}`, 200, "application/json"));
  }
  test("more cells than one answer holds are refused, and the limit named passes", async () => {
    serveColumns(121);
    const e = (await call("cbs_raw", { path, limit: 5_000 }).catch((x: unknown) => x)) as ToolInputError;
    expect(e).toBeInstanceOf(ToolInputError);
    expect(e.message).toBe("this answer would hold about 605000 cells (5000 rows of 121 columns); one answer holds at most 400000");
    expect(e.hint).toBe("Use limit 3305, or add $select with the columns you need.");
    const r = await call<{ aantal: number }>("cbs_raw", { path, limit: 3_305 });
    expect(r.aantal).toBe(3_305);
  });
  test.each([
    [1_000, true],
    [1_001, false],
  ])("the cells are those of the rows shown: %i rows of 400 columns (passes: %p)", async (limit, ok) => {
    serveColumns(400);
    const got = await session.run(drive(Effect.result(callE("cbs_raw", { path, limit }))));
    expect(got._tag).toBe(ok ? "Success" : "Failure");
  });
  test.each([
    [500, PLACES + 1],
    [1_000, PLACES],
  ])("limit %i: %i requests at once", async (limit, atOnce) => {
    const held = latch(
      () => json({ value: [] }),
      () => true,
    );
    current = held.route;
    await session.run(
      drive(
        Effect.gen(function* () {
          const fibers = yield* Effect.forEach(Array.from({ length: PLACES + 1 }, (_, i) => i), (i) => Effect.forkChild(callE("cbs_raw", { path, params: { $filter: `x eq ${i}` }, limit })), { concurrency: 1 });
          yield* until(() => held.started() === atOnce, "the first requests");
          yield* holds(() => held.started() === atOnce, "the rest waits");
          held.open();
          yield* Effect.forEach(fibers, Fiber.join);
        }),
      ),
    );
    expect(held.started()).toBe(PLACES + 1);
  });
});
