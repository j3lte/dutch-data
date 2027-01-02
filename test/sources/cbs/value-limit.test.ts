/**
 * The limit on the number of values in one answer, on both APIs: refusals before any data request, reads whose rows
 * outnumber the estimate, and large reads waiting for a place. Data requests are answered with no rows unless a test
 * is about what arrives, so a question that passes costs its code lists only.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Fiber, Schema } from "effect";
import { ToolInputError } from "../../../src/core/errors.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { MAX_VALUES, PLACES } from "../../../src/core/value-limit.ts";
import { source } from "../../../src/sources/cbs/index.ts";
import { valuesRead as libValuesRead } from "../../../src/sources/cbs/lib.ts";
import { buildQuery, run, valuesRead, type Plan } from "../../../src/sources/cbs/query.ts";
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
    return { rows, urls: Array.from({ length: urls }, () => ""), estimate: 0, counts: {} };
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
    expect(e.hint).toBe("Ask for less, for example at most 10 of the 11 measures (with maxRows 20000), or at most 18181 of the 20000 RegioS (with maxRows 18181).");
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
    expect(e.hint).toBe("Ask for less, for example at most 44 of the 45 D, or at most 9 of the 10 A, or at most 9 of the 10 B.");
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
      { n: 4, of: 11, name: "Perioden" },
      { n: 7272, of: 20_000, name: "RegioS" },
    ]);
    await passes("cbs_query", input({ ...asked, Perioden: 4 }, 100_000));
    await passes("cbs_query", input({ ...asked, RegioS: 7_272 }, 100_000));
  });
});

// ---------- shortcuts ----------

describe("demographic shortcuts", () => {
  const age = { level: "gemeente", period: "2025", gemiddeldeLeeftijd: true };
  test.each([
    ["mean age, one period", 1_851, age],
    ["mean age, two periods", 925, { ...age, compareTo: "2024" }],
    ["age bands", 1_000, { level: "gemeente", period: "2025", ageBands: "0-17,65+" }],
  ])("%s passes at %i gemeenten", async (_name, n, input) => {
    serve([withGemeenten(BEVOLKING, n)]);
    await passes("cbs_population", { ...input, maxRows: 100_000 });
  });
  test.each([
    ["mean age, one period", 1_852, age],
    ["mean age, two periods", 926, { ...age, compareTo: "2024" }],
    ["age bands", 5_000, { level: "gemeente", period: "2025", ageBands: "0-17,65+" }],
  ])("%s is refused at %i gemeenten: every single year counts", async (_name, n, input) => {
    serve([withGemeenten(BEVOLKING, n)]);
    const e = await refused("cbs_population", input);
    expect(e.message).toMatch(OVER);
    expect(e.message).toContain("Leeftijd");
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

// ---------- more rows than estimated ----------

/** The refusal of a read that got more rows than the code lists promised. */
const MORE = "this question reads more than 200000 values, the most one answer reads";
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

  test.each([
    ["v4 next links", small, { table: "SMALL", filters: { RegioS: "*" } }, 100_000, 3],
    ["v3 feed links", WIDE, { table: "WIDE", filters: { Soort: "*" } }, 1_500, 2],
  ])("%s: refused, no page after that, nothing stored", async (_name, t, input, rows, pages) => {
    serveRows(t, rows, true);
    expect(await failure(input)).toBe(MORE);
    expect(dataCalls().length).toBe(pages);
    // asked again: a part was not stored as the whole
    expect(await failure(input)).toBe(MORE);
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
    const listed = table("LISTED", "v4", [{ id: "RegioS", kind: "GeoDimension", codes: gemeenten(1_500) }], 1);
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
