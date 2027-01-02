/**
 * `writeTable`: a table read page by page while its rows are handed on. The rows are those `run` gives, whatever the
 * page size; anything that would leave a part out, or a row in twice, ends in an error.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Fiber } from "effect";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import type { ToolServices } from "../../../src/core/tool.ts";
import { inTurn, MAX_VALUES, NO_WAIT } from "../../../src/core/value-limit.ts";
import { FILE_READ, FILE_VALUES, PAGE, writeTable, type Tally } from "../../../src/sources/cbs/export.ts";
import { buildQuery, plan, planWithin, run, type Planned } from "../../../src/sources/cbs/query.ts";
import type { Query, Row } from "../../../src/sources/cbs/types.ts";
import type { FakeCode, FakeDim, FakeMeasure, FakeTable, Obs } from "../../fixtures/cbs/fake.ts";
import { resetMidBody } from "../../support/broken-bodies.ts";
import { drive, json, testSession, type Route, type TestSession } from "../../support/effect.ts";
import { holds, latch, until } from "../../support/latch.ts";
import { pagedCbs, type PagedOptions } from "../../support/paged-cbs.ts";

function codes(n: number, code: (i: number) => string): FakeCode[] {
  return Array.from({ length: n }, (_, i) => ({ id: code(i), title: `Naam ${code(i)}` }));
}

function gemeenten(n: number): FakeCode[] {
  return codes(n, (i) => `GM${String(i + 1).padStart(4, "0")}`);
}

function measures(n: number): FakeMeasure[] {
  return Array.from({ length: n }, (_, i) => ({ id: `M${i}`, title: `Aantal ${i}` }));
}

function dims(regions: number, years: number): FakeDim[] {
  return [
    { id: "RegioS", kind: "GeoDimension", codes: gemeenten(regions) },
    { id: "Perioden", kind: "TimeDimension", codes: codes(years, (i) => `${2015 + i}JJ00`) },
  ];
}

/** Some values missing, and nothing at all about the second gemeente in the first year. */
function holes(o: Obs): number | null {
  if (o.RegioS === "GM0002" && o.Perioden === "2015JJ00") return null;
  const n = Number((o.RegioS as string).slice(2)) * 31 + Number((o.Perioden as string).slice(0, 4)) * 7 + Number((o.Measure as string).slice(1));
  return n % 5 === 0 ? null : n;
}

function table(id: string, backend: "v4" | "v3", regions: number, years: number, ms: number, value = holes): FakeTable {
  return { id, title: id, backend, dims: dims(regions, years), measures: measures(ms), value };
}

let session: TestSession;
let route: Route;

beforeEach(() => {
  session = testSession({ route: (u, c) => route(u, c), clock: "test" });
});
afterEach(() => session.dispose());

function serve(t: FakeTable, o: PagedOptions = {}): void {
  route = pagedCbs([t], o);
}

function go<A, E>(effect: Effect.Effect<A, E, ToolServices>): Promise<A> {
  return session.run(drive(effect, 100, 100_000, 20_000)) as Promise<A>;
}

function query(id: string, filters: Record<string, string> = { RegioS: "*", Perioden: "*" }, ms?: string): Promise<[Query, Planned]> {
  return go(
    Effect.gen(function* () {
      const q = yield* buildQuery(id, filters, ms, { top: undefined, asc: false, v3: false });
      return [q, yield* plan(q)] as [Query, Planned];
    }),
  );
}

interface Written {
  rows: Row[];
  tally: Tally;
}

function write(q: Query, p: Planned): Effect.Effect<Written, unknown, ToolServices> {
  return Effect.suspend(() => {
    const rows: Row[] = [];
    const tally: Tally = { rows: 0, empty: 0 };
    return Effect.as(
      writeTable(q, p, tally, (more) => Effect.sync(() => void rows.push(...more))),
      { rows, tally },
    );
  });
}

function failure(effect: Effect.Effect<unknown, unknown, ToolServices>): Promise<unknown> {
  return go(
    Effect.match(effect, {
      onSuccess: () => new Error("did not fail"),
      onFailure: (e) => e,
    }),
  );
}

function asSet(rows: readonly Row[]): string[] {
  return rows.map((r) => JSON.stringify(r)).sort();
}

function dataCalls() {
  return session.world.calls.filter((c) => /\/(Observations|TypedDataSet)/.test(c.url));
}

/** The rows and the count of empty ones that the normal answer gives. */
function normal(q: Query): Promise<{ rows: Row[]; dropped: number }> {
  return go(
    Effect.gen(function* () {
      const r = yield* run(q, yield* planWithin(q, 100_000));
      return { rows: r.rijen, dropped: r.legeRijenWeggelaten ?? 0 };
    }),
  );
}

async function sameAsRun(q: Query, p: Planned): Promise<void> {
  const want = await normal(q);
  const got = await go(write(q, p));
  expect(asSet(got.rows)).toEqual(asSet(want.rows));
  expect(got.tally).toEqual({ rows: want.rows.length, empty: want.dropped });
}

// ---------- the same rows as the normal answer ----------

describe.each([
  ["v4, one measure", "v4", 1, false],
  ["v4, three measures", "v4", 3, false],
  ["v4, three measures and values left out", "v4", 3, true],
  ["v4, one measure and values left out", "v4", 1, true],
] as const)("%s", (_name, backend, ms, sparse) => {
  const t = table("T", backend, 4, 3, ms);
  const all = 4 * 3 * ms;

  test("every page size from 1 to more than the table gives the rows of run", async () => {
    serve(t, { sparse });
    const [q, p] = await query("T");
    const want = await normal(q);
    expect(want.rows.length).toBeGreaterThan(0);
    for (let pageSize = 1; pageSize <= all + 1; pageSize++) {
      serve(t, { sparse, pageSize });
      const got = await go(write(q, p));
      expect([pageSize, asSet(got.rows)]).toEqual([pageSize, asSet(want.rows)]);
      expect(got.tally).toEqual({ rows: want.rows.length, empty: want.dropped });
    }
  });
});

test("v4 asks the pages ordered by Id, of at most PAGE rows", async () => {
  serve(table("T", "v4", 2, 2, 2));
  const [q, p] = await query("T");
  await go(write(q, p));
  const [call] = dataCalls();
  expect(PAGE).toBe(25_000);
  expect(new URL(call?.url ?? "").searchParams.get("$orderby")).toBe("Id");
  expect(call?.headers).toMatchObject({ accept: "application/json", prefer: "odata.maxpagesize=25000" });
});

test("a query split into several requests", async () => {
  const t = table("T", "v4", 900, 1, 2);
  serve(t);
  const regions = gemeenten(900).map((c) => c.id).join(",");
  const [q, p] = await query("T", { RegioS: regions, Perioden: "*" });
  expect(p.urls.length).toBeGreaterThan(1);
  for (const pageSize of [7, 100, 5_000]) {
    serve(t, { pageSize });
    await sameAsRun(q, p);
  }
});

test("a table that CBS changes between two requests of a plan, each of one page", async () => {
  const meta = pagedCbs([table("T", "v4", 900, 1, 2)]);
  let stamp = 0;
  // the catalog is read whole for the plan; the date of one table is what the export asks
  route = (url, call) =>
    url.searchParams.get("$filter") === "Identifier eq 'T'" ? json({ value: [{ Identifier: "T", Modified: `2026-06-0${++stamp}T00:00:00+02:00` }] }) : meta(url, call);
  const [q, p] = await query("T", { RegioS: gemeenten(900).map((c) => c.id).join(","), Perioden: "*" });
  expect(p.urls.length).toBeGreaterThan(1);
  const e = await failure(write(q, p));
  expect((e as UpstreamError).message).toContain("CBS published a new version of the table while it was read");
  expect(dataCalls()).toHaveLength(p.urls.length);
  expect(stamp).toBe(2);
});

test("v3 reads the feed, page by page, without a Prefer header", async () => {
  // the catalog is read once, so every table is listed from the start; its feed pages have `capAt` rows
  const tables = (capAt?: number) => Array.from({ length: 13 }, (_, i) => ({ ...table(`V${i + 1}`, "v3", 4, 3, 3), ...(capAt ? { capAt } : {}) }));
  for (let capAt = 1; capAt <= 13; capAt++) {
    route = pagedCbs(tables());
    const [q, p] = await query(`V${capAt}`);
    const want = await normal(q);
    route = pagedCbs(tables(capAt));
    const got = await go(write(q, p));
    expect(asSet(got.rows)).toEqual(asSet(want.rows));
    expect(got.tally).toEqual({ rows: want.rows.length, empty: 1 });
  }
  expect(dataCalls().some((c) => c.url.includes("/ODataFeed/"))).toBe(true);
  expect(dataCalls().every((c) => c.headers.prefer === undefined)).toBe(true);
});

test("a selection without any row", async () => {
  serve(table("T", "v4", 2, 2, 2, () => null), { sparse: true });
  const [q, p] = await query("T");
  expect(await go(write(q, p))).toEqual({ rows: [], tally: { rows: 0, empty: 0 } });
});

// ---------- never a part ----------

/** Observations as given: page `i` for the i-th data request, with a next link while more pages follow. */
function pages(t: FakeTable, given: (Record<string, unknown>[] | Response)[]): void {
  const meta = pagedCbs([t]);
  let asked = 0;
  route = (url, call) => {
    if (!url.pathname.endsWith("/Observations")) return meta(url, call);
    const page = given[asked++];
    if (page instanceof Response) return page;
    const next = new URL(url);
    next.searchParams.set("$skip", String(asked));
    return json({ value: page ?? [], ...(asked < given.length ? { "@odata.nextLink": next.toString() } : {}) });
  };
}

function obs(region: string, measure: string): Record<string, unknown> {
  return { RegioS: region, Perioden: "2015JJ00", Measure: measure, Value: 1 };
}

const SMALL = table("T", "v4", 3, 1, 2);
const APART = /CBS sent the values of one row apart/;

test("a combination that comes back on a later page is refused", async () => {
  pages(SMALL, [[obs("GM0001", "M0"), obs("GM0002", "M0")], [obs("GM0002", "M1"), obs("GM0003", "M0")], [obs("GM0001", "M1")]]);
  const [q, p] = await query("T");
  const e = await failure(write(q, p));
  expect(e).toBeInstanceOf(UpstreamError);
  expect((e as UpstreamError).message).toMatch(APART);
});

test("a combination that comes back in a later request is refused", async () => {
  serve(SMALL);
  const [q, p] = await query("T");
  const e = await failure(write(q, { ...p, urls: [...p.urls, ...p.urls] }));
  expect((e as UpstreamError).message).toMatch(APART);
});

test("a combination that a page cuts in two is one row", async () => {
  pages(SMALL, [[obs("GM0001", "M0")], [], [obs("GM0001", "M1")]]);
  const [q, p] = await query("T");
  const got = await go(write(q, p));
  expect(got.rows).toHaveLength(1);
});

test("a page that fails half-way fails the whole", async () => {
  pages(SMALL, [[obs("GM0001", "M0"), obs("GM0002", "M0")], new Response("{}", { status: 400 })]);
  const [q, p] = await query("T");
  expect(await failure(write(q, p))).toBeInstanceOf(UpstreamError);
});

test.each(["v4", "v3"] as const)("a page in the middle whose connection breaks is asked again: every row once (%s)", async (backend) => {
  const t = table("T", backend, 4, 3, 3);
  serve(backend === "v3" ? { ...t, capAt: 5 } : t, { pageSize: 5 });
  const [q, p] = await query("T");
  const want = await go(write(q, p));
  const asked = dataCalls().map((c) => c.url);
  expect(asked.length).toBeGreaterThan(2);
  const whole = route;
  let seen = 0;
  route = (url, call) => (url.href === asked[1] && seen++ === 0 ? resetMidBody() : whole(url, call));
  const got = await go(write(q, p));
  expect(got).toEqual(want);
  expect(dataCalls().slice(asked.length).map((c) => c.url)).toEqual([asked[0], asked[1], ...asked.slice(1)] as string[]);
});

test("the next page is not asked before the rows of this one are written", async () => {
  serve(table("T", "v4", 3, 3, 1), { pageSize: 2 });
  const [q, p] = await query("T");
  let calls = 0;
  await go(
    writeTable(q, p, { rows: 0, empty: 0 }, () =>
      Effect.suspend(() => {
        calls++;
        const asked = dataCalls().length;
        return holds(() => dataCalls().length === asked, "no request while writing");
      }),
    ),
  );
  expect(calls).toBeGreaterThan(2);
});

// ---------- limits while writing ----------

const LONG = 30_000;

describe("limits", () => {
  const all = (n: number) => gemeenten(n).map((c) => c.id).join(",");

  test("more written values than a file holds, over all requests together", async () => {
    // 50 measures x 10 001 rows is one row more than a file holds, in several requests that each stay under it
    serve(table("T", "v4", 10_001, 1, 50, () => 1));
    const [q, p] = await query("T", { RegioS: all(10_001), Perioden: "*" });
    expect(p.urls.length).toBeGreaterThan(1);
    const rows: number[] = [];
    const e = await failure(writeTable(q, p, { rows: 0, empty: 0 }, (r) => Effect.sync(() => void rows.push(r.length))));
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).message).toBe(`this file would hold more than ${FILE_VALUES} values, the most a file holds`);
    expect((e as ToolInputError).hint).toContain("https://datasets.cbs.nl/csv/CBS/nl/T");
    expect(rows.reduce((a, b) => a + b, 0) * 50).toBeLessThanOrEqual(FILE_VALUES);
  }, LONG);

  test("exactly as many values as a file holds", async () => {
    serve(table("T", "v3", 12_500, 1, 40, () => 1));
    const [q, p] = await query("T");
    expect((await go(write(q, p))).tally.rows * 40).toBe(FILE_VALUES);
  }, LONG);

  test("one value more than a file holds", async () => {
    serve(table("T", "v3", (FILE_VALUES + 1) / 3, 1, 3, () => 1));
    const [q, p] = await query("T");
    expect(((await failure(write(q, p))) as ToolInputError).message).toBe(`this file would hold more than ${FILE_VALUES} values, the most a file holds`);
  }, LONG);

  test("more values read than a file may, though no row is written", async () => {
    serve(table("T", "v3", 25_001, 1, 40, () => null));
    const [q, p] = await query("T", { RegioS: "*", Perioden: "*" });
    const e = await failure(write(q, p));
    expect((e as ToolInputError).message).toBe(`this question reads more than ${FILE_READ} values, the most one file reads`);
    expect((e as ToolInputError).hint).toContain("Ask for less, for example at most");
  }, LONG);

});

// ---------- v3 tables whose address holds a $top ----------

/** Serves `t` and notes how many values each page of rows held. */
function countingPages(t: FakeTable): number[] {
  serve(t);
  const paged = route;
  const values: number[] = [];
  route = async (url, call) => {
    const answer = (await paged(url, call)) as Response;
    if (url.pathname.endsWith("/TypedDataSet")) values.push(((await answer.clone().json()) as { value: unknown[] }).value.length * t.measures.length);
    return answer;
  };
  return values;
}

/** The `$top` and `$skip` of every address that rows were asked at. */
function pagesAsked(): [string | null, string | null][] {
  return dataCalls().map((c) => {
    const p = new URL(c.url).searchParams;
    return [p.get("$top"), p.get("$skip")];
  });
}

describe("a v3 table of more than 20 measures", () => {
  test("is read in parts of its $top, and no row is left out", async () => {
    const values = countingPages(table("T", "v3", 1831, 10, 27, () => 1));
    const [q, p] = await query("T");
    const got = await go(write(q, p));
    expect(got.tally.rows).toBe(18_310);
    expect(new Set(got.rows.map((r) => JSON.stringify(r))).size).toBe(18_310);
    expect(pagesAsked()).toEqual([["7407", null], ["7407", "7407"], ["7407", "14814"]]);
    expect(Math.max(...values)).toBe(7407 * 27);
    expect(Math.max(...values)).toBeLessThanOrEqual(MAX_VALUES);
    // the date of the table is asked before and after, since more than one request read it
    expect(session.world.calls.filter((c) => new URL(c.url).searchParams.get("$select") === "Identifier,Modified").length).toBe(2);
  }, LONG);

  test("ends with an empty page where its rows are a multiple of the $top", async () => {
    const values = countingPages(table("T", "v3", 7407, 2, 27, () => 1));
    const [q, p] = await query("T");
    const got = await go(write(q, p));
    expect(got.tally.rows).toBe(14_814);
    expect(new Set(got.rows.map((r) => JSON.stringify(r))).size).toBe(14_814);
    expect(values).toEqual([7407 * 27, 7407 * 27, 0]);
    expect(pagesAsked()).toEqual([["7407", null], ["7407", "7407"], ["7407", "14814"]]);
  }, LONG);

  test("is read whole where CBS gives small pages, with next links that write %24top and %24skip", async () => {
    serve({ ...table("T", "v3", 1831, 10, 27, () => 1), capAt: 3000 });
    const [q, p] = await query("T");
    const got = await go(write(q, p));
    expect(got.tally.rows).toBe(18_310);
    expect(new Set(got.rows.map((r) => JSON.stringify(r))).size).toBe(18_310);
    expect(dataCalls().some((c) => c.url.includes("%24top="))).toBe(true);
  }, LONG);

  test("is asked in parts of the first $top again after next links with a smaller one", async () => {
    serve({ ...table("T", "v3", 900, 10, 27, () => 1), capAt: 3703 });
    const [q, p] = await query("T");
    const got = await go(write(q, p));
    expect(got.tally.rows).toBe(9_000);
    expect(new Set(got.rows.map((r) => JSON.stringify(r))).size).toBe(9_000);
    // two next links of CBS finish the first part, and one address of our own has the rest
    expect(dataCalls().length).toBe(4);
    expect(pagesAsked().at(-1)).toEqual(["7407", "7407"]);
    expect(dataCalls().at(-1)?.url).toContain("&$skip=7407");
  }, LONG);

  test("ends in a refusal where a next link asks for no rows", async () => {
    serve({ ...table("T", "v3", 900, 10, 27, () => 1), capAt: 3000 });
    const paged = route;
    route = async (url, call) => {
      const answer = (await paged(url, call)) as Response;
      if (!url.pathname.endsWith("/TypedDataSet")) return answer;
      const body = (await answer.json()) as { "odata.nextLink"?: string };
      if (body["odata.nextLink"]) body["odata.nextLink"] = body["odata.nextLink"].replace(/%24top=\d+/, "%24top=0");
      return json(body);
    };
    const [q, p] = await query("T");
    expect(((await failure(write(q, p))) as UpstreamError).message).toContain("so the file was not made");
    expect(dataCalls().length).toBe(2);
  }, LONG);

  test("is refused when it holds more values than a file holds", async () => {
    serve(table("T", "v3", 1860, 10, 27, () => 1));
    const [q, p] = await query("T");
    const e = await failure(write(q, p));
    expect((e as ToolInputError).message).toBe(`this file would hold more than ${FILE_VALUES} values, the most a file holds`);
  }, LONG);
});

// ---------- the waiting place of large reads ----------

test("a large export waits while both places are taken, a small one does not", async () => {
  serve(table("T", "v4", 25_000, 2, 1, () => 1));
  const [large, largePlan] = await query("T", { RegioS: "*", Perioden: "2015" });
  const [small, smallPlan] = await query("T", { RegioS: "GM0001", Perioden: "*" });
  let release = () => {};
  const taken = new Promise<void>((resolve) => (release = resolve));
  let holding = 0;
  const hold = inTurn(NO_WAIT + 1, Effect.suspend(() => (holding++, Effect.promise(() => taken))), "cbs");
  await go(
    Effect.gen(function* () {
      const others = yield* Effect.forkChild(Effect.all([hold, hold], { concurrency: 2 }));
      yield* until(() => holding === 2, "both places are taken");
      expect((yield* write(small, smallPlan)).rows).toHaveLength(2);
      const read = dataCalls().length;
      const waiting = yield* Effect.forkChild(write(large, largePlan));
      yield* holds(() => dataCalls().length === read, "the large export waits for a place");
      release();
      expect((yield* Fiber.join(waiting)).rows).toHaveLength(25_000);
      yield* Fiber.join(others);
    }),
  );
}, LONG);

test("an interrupted export gives back its place", async () => {
  const t = table("T", "v4", 25_000, 1, 1, () => 1);
  serve(t);
  const [q, p] = await query("T");
  const gate = latch(pagedCbs([t]), (u) => u.pathname.endsWith("/Observations"));
  route = gate.route;
  await go(
    Effect.gen(function* () {
      const first = yield* Effect.forkChild(write(q, p));
      yield* until(() => gate.started() === 1, "the first export reads");
      yield* Fiber.interrupt(first);
      const others = yield* Effect.forkChild(Effect.all([write(q, p), write(q, p)], { concurrency: 2 }));
      // both places are free: both read at once
      yield* until(() => gate.started() === 3, "two more exports read");
      gate.open();
      yield* Fiber.join(others);
    }),
  );
}, LONG);
