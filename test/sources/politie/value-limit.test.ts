/**
 * The limit on one politie answer: every shape of a question counts its source rows before any data request, a
 * refusal names numbers that pass, rows beyond the estimate are refused while reading, and a large read waits for
 * its turn. Sizes are tested on the checks themselves, so no test builds big answers (one page is built once).
 */
import { describe, expect, test } from "bun:test";
import { Deferred, Effect, Fiber } from "effect";
import { inputError as refusal, ToolInputError } from "../../../src/core/errors.ts";
import { inTurn, NO_WAIT, PLACES } from "../../../src/core/value-limit.ts";
import { derivedRows } from "../../../src/sources/politie/client.ts";
import type { DimItem, Prop } from "../../../src/sources/politie/meta.ts";
import { checkFeedBudget, checkSize, estimateRows, MAX_ROWS, query, storedRows, useFeed, type QuerySpec } from "../../../src/sources/politie/query.ts";
import type { Geo } from "../../../src/sources/politie/regions.ts";
import { fakePolitie } from "../../fixtures/politie/fake.ts";
import { drive, json } from "../../support/effect.ts";
import { call, h, inputError, tool, useRoute, useSession } from "./harness.ts";

useSession();

function dataCalls(): string[] {
  return h.calls.filter((c) => c.url.includes("/TypedDataSet")).map((c) => c.url);
}

function geos(n: number): Geo[] {
  return Array.from({ length: n }, (_, i) => ({ code: `BU0344${String(i).padStart(4, "0")}`, naam: "", kind: "BU" }));
}

function cats(n: number): DimItem[] {
  return Array.from({ length: n }, (_, i) => ({ Key: `1.${i}`, Title: `Soort ${i}` }));
}

/** Months asked one by one. */
function months(n: number): Map<string, string[]> {
  return new Map(Array.from({ length: n }, (_, i) => [`m${i}`, [`key${i}`]]));
}

/** Years summed from their months. */
function years(...perYear: number[]): Map<string, string[]> {
  return new Map(perYear.map((n, i) => [String(2012 + i), Array.from({ length: n }, (_, m) => `${2012 + i}MM${m}`)]));
}

const TOPICS: Prop[] = [1, 2, 3].map((i) => ({ Key: `T${i}`, Type: "Topic", Title: `Aantal ${i}` }));

function thrown(f: () => unknown): ToolInputError {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(ToolInputError);
    return e as ToolInputError;
  }
  throw new Error("expected a ToolInputError");
}

describe("source rows of every shape", () => {
  test.each([
    ["every buurt, one complete year", { prefix: "BU" }, 1, 15_000],
    ["every buurt, 6 separate months", { prefix: "BU" }, 6, 90_000],
    ["every wijk, year to date against last year", { prefix: "WK" }, 24, 84_000],
    ["every wijk, 28 months", { prefix: "WK" }, 28, 98_000],
    ["every wijk, complete years 2012..2025", { prefix: "WK" }, 14, 49_000],
    ["every gemeente, every month since 2012", { prefix: "GM" }, 179, 80_550],
    ["every woonplaats, 3 years", { prefix: "WP" }, 36, 93_600],
    ["buurten of Amsterdam, every month since 2012", { prefix: "BU0363" }, 177, 97_350],
    ["wijken of one gemeente", { prefix: "WK0363" }, 10, 1_300],
    ["data tools at the default maxRows, years summed from months", { geos: geos(2_500) }, 12, 30_000],
    ["one region", { geos: geos(1) }, 179, 179],
    ["no regions and no prefix", {}, 2, 900],
  ])("%s passes", (_name, q, keys, rows) => {
    expect(estimateRows(q, keys, null)).toBe(rows);
    expect(() => checkFeedBudget(rows)).not.toThrow();
  });

  test.each([
    ["every buurt over 7 months", { prefix: "BU" }, 7],
    ["every wijk over 29 months", { prefix: "WK" }, 29],
    ["every woonplaats over 39 months", { prefix: "WP" }, 39],
  ])("%s is refused", (_name, q, keys) => {
    expect(() => checkFeedBudget(estimateRows(q, keys, null))).toThrow(`more than ${MAX_ROWS}`);
  });

  test("categories multiply the rows", () => {
    expect(estimateRows({ prefix: "WK" }, 2, cats(7))).toBe(3_500 * 2 * 7);
    expect(useFeed({ prefix: "WK" }, 1, cats(4))).toBe(true);
    expect(useFeed({ prefix: "WK0363" }, 1, null)).toBe(false);
  });

  test("the limit is 100 000 rows, both sides", () => {
    expect(MAX_ROWS).toBe(100_000);
    expect(() => checkFeedBudget(100_000)).not.toThrow();
    expect(() => checkFeedBudget(100_001)).toThrow("reads about 100001 rows");
  });
});

interface Shape {
  q: QuerySpec;
  groups: Map<string, string[]>;
  cats: DimItem[] | null;
}

/** The refused shape with one factor lowered to what the hint names. */
function suggested(s: Shape, hint: string): Shape[] {
  const out: Shape[] = [];
  for (const [, n, noun] of hint.matchAll(/at most (\d+) of the \d+ (months|years|regions|categories)/g)) {
    const k = Number(n);
    if (noun === "regions") out.push({ ...s, q: { ...s.q, geos: s.q.geos?.slice(0, k) ?? [] } });
    else if (noun === "categories") out.push({ ...s, cats: s.cats?.slice(0, k) ?? null });
    // the longest years first: every choice of k years passes
    else out.push({ ...s, groups: new Map([...s.groups].sort((a, b) => b[1].length - a[1].length).slice(0, k)) });
  }
  return out;
}

function check(s: Shape): number {
  return checkSize(s.q, s.groups, s.cats, TOPICS);
}

/** The refusal names numbers, and asking with each of them is accepted. */
function refusedWithNumbers(s: Shape): ToolInputError {
  const e = thrown(() => check(s));
  const next = suggested(s, e.hint ?? "");
  expect(next.length).toBeGreaterThan(0);
  for (const t of next) {
    const maxRows = /\(with maxRows (\d+)\)/.test(e.hint ?? "") ? 100_000 : t.q.maxRows;
    expect(() => check({ ...t, q: { ...t.q, ...(maxRows === undefined ? {} : { maxRows }) } })).not.toThrow();
  }
  return e;
}

const base = { ds: "misdrijven" as const };

describe("refusals name numbers that pass", () => {
  test("too many source rows: months, regions and categories", () => {
    const e = refusedWithNumbers({ q: { ...base, geos: geos(181) }, groups: months(24), cats: cats(59) });
    expect(e.hint).toContain("at most 9 of the 24 months");
    expect(e.hint).toContain("at most 70 of the 181 regions");
    expect(e.hint).toContain("at most 23 of the 59 categories");
    expect(e.hint).toContain("complete year");
  });

  test("years are named as years, with room for the longest ones", () => {
    const e = refusedWithNumbers({ q: { ...base, prefix: "WK" }, groups: years(1, 1, 12, 12, 12, 11), cats: null });
    expect(e.hint).toContain("at most 2 of the 6 years");
  });

  test("what the caller of a tool cannot choose is left out", () => {
    const s = { q: { ...base, geos: geos(181), fixed: ["periods" as const, "categories" as const] }, groups: months(24), cats: cats(59) };
    const e = thrown(() => check(s));
    expect(e.hint).not.toContain("of the 24 months");
    expect(e.hint).not.toContain("of the 59 categories");
    // no number of regions alone is enough here
    expect(e.hint).toContain("Ask for less");
  });

  test("when no single factor is enough, one combination is named", () => {
    const e = thrown(() => check({ q: { ...base, prefix: "BU" }, groups: months(24), cats: cats(59) }));
    expect(e.hint).toContain("1 of the 24 months with at most 6 of the 59 categories");
  });

  test("cells of a data table: rows x (5 + topics + rate columns), both sides", () => {
    const q = { ...base, geos: geos(181), maxRows: 100_000 };
    const shape = { q, groups: months(32), cats: cats(7) };
    // 40 544 rows of 8 columns pass, of 12 columns (inwoners and three rates) do not
    expect(check(shape)).toBe(40_544);
    const e = refusedWithNumbers({ ...shape, q: { ...q, rates: true } });
    expect(e.message).toBe("this answer would hold about 486528 cells (40544 rows of 12 columns); one answer holds at most 400000");
    // an analysis folds its rows into series, so its columns are not counted
    expect(() => check({ ...shape, q: { ...q, rates: true, one: true } })).not.toThrow();
  });

  test("more rows than maxRows can ever allow: numbers instead of 'raise maxRows'", () => {
    // one more period that shares its month with another: 96 111 source rows make 106 790 rows of the answer
    const nine = months(9);
    const groups = new Map([...nine, ["2030", [...nine.values()][0] as string[]]]);
    const e = refusedWithNumbers({ q: { ...base, geos: geos(181), maxRows: 100_000, one: true }, groups, cats: cats(59) });
    expect(e.message).toBe("this selection gives up to 106790 rows (more than maxRows 100000)");
    expect(e.hint).not.toContain("raise maxRows");
  });

  test("a suggestion that needs a higher maxRows says so; the ordinary maxRows refusal keeps its text", () => {
    const big = thrown(() => check({ q: { ...base, geos: geos(181), maxRows: 2_500 }, groups: months(24), cats: cats(59) }));
    expect(big.message).toContain("rows from the source");
    // a data table: its 8 columns leave room for 50 000 rows
    expect(big.hint).toContain("at most 4 of the 24 months (with maxRows 42716)");
    const small = thrown(() => check({ q: { ...base, geos: geos(181), maxRows: 2_500, one: true }, groups: months(24), cats: null }));
    expect(small.hint).toContain("or raise maxRows");
    expect(small.hint).not.toContain("at most");
  });

  test("through a tool: no data request, and the suggested call is accepted", async () => {
    const e = await inputError("politie_ranking", { level: "buurt", period: "laatste:12" });
    expect(e.message).toBe("this selection reads about 180000 rows from the source (more than 100000)");
    expect(e.hint).toContain("at most 6 of the 12 months");
    expect(dataCalls()).toEqual([]);
    await call("politie_ranking", { level: "buurt", period: "laatste:6" });
    expect(dataCalls().length).toBeGreaterThan(0);
  });
});

describe("two periods compared", () => {
  test("months are counted per period: the call with the number named is accepted", async () => {
    const e = await inputError("politie_ranking", { level: "buurt", period: "2025-01..2025-06", compareTo: "2024-01..2024-06" });
    expect(e.hint).toContain("of the 6 months in each of the two periods");
    expect(dataCalls()).toEqual([]);
    const n = Number(/at most (\d+) of the 6 months/.exec(e.hint ?? "")?.[1]);
    const to = String(n).padStart(2, "0");
    await call("politie_ranking", { level: "buurt", period: `2025-01..2025-${to}`, compareTo: `2024-01..2024-${to}` });
    expect(dataCalls().length).toBeGreaterThan(0);
  });

  test("years are counted per period too, with room for the longest ones of both", () => {
    const groups = years(12, 12, 12, 12, 12, 12);
    const labels = [...groups.keys()];
    const compared = [new Set(labels.slice(0, 3)), new Set(labels.slice(3))];
    const e = thrown(() => check({ q: { ...base, prefix: "WK", compared }, groups, cats: null }));
    // one year in each period is 24 month keys (84 000 rows), two are 48
    expect(e.hint).toStartWith("Ask for less, for example at most 1 of the 3 years in each of the two periods.");
  });
});

describe("more rows than estimated", () => {
  const url = "https://dataderden.cbs.nl/ODataApi/OData/47013NED/TypedDataSet?$format=json";
  const limit = { maxRows: 2, refusal: () => refusal("too many rows") };

  test("refused while reading, inside the stored fetch: a later read asks again", async () => {
    let n = 3;
    useRoute(() => json({ value: Array.from({ length: n }, (_, i) => ({ ID: i })) }));
    const read = () => h.session.run(drive(derivedRows(url, "cells:test", 600, (rows) => ({ rows: rows.length }), limit)));
    await expect(read()).rejects.toThrow("too many rows");
    n = 2;
    expect(await read()).toEqual({ rows: 2 });
    expect(h.calls.length).toBe(2);
  });

  test("through a tool: no page is asked after the refusal, and nothing partial answers the next call", async () => {
    const page = JSON.stringify(Array.from({ length: 10_000 }, (_, i) => ({ ID: i, WijkenEnBuurten: "BU03440001", Perioden: "2025JJ00" })));
    const ok = fakePolitie();
    useRoute((u) => {
      if (!u.pathname.endsWith("/TypedDataSet")) return ok(u);
      const next = Number(u.searchParams.get("$skip") ?? 0) + 10_000;
      const link = `${u.origin}${u.pathname}?$skip=${next}`;
      return new Response(`{"value":${page},"odata.nextLink":"${link}"}`, { headers: { "content-type": "application/json" } });
    });
    // six months of every buurt name 90 000 rows: one request may bring all one answer reads
    const input = { level: "buurt", period: "2025-01..2025-06" };
    const e = await inputError("politie_ranking", input);
    expect(e.message).toBe("this selection reads more than 100000 rows from the source, the most one answer reads");
    expect(e.hint).toContain("fewer");
    // 11 pages pass 100 000 rows
    expect(dataCalls().length).toBe(11);
    useRoute(ok);
    await call("politie_ranking", input);
    expect(dataCalls().length).toBeGreaterThan(0);
  });
});

describe("what one request may bring", () => {
  /** `n` rows on every request, whatever it asked. */
  function serveRows(n: number): void {
    const ok = fakePolitie();
    const body = { value: Array.from({ length: n }, (_, i) => ({ ID: i, WijkenEnBuurten: "BU03440001", Perioden: "2025JJ00" })) };
    useRoute((u) => (u.pathname.endsWith("/TypedDataSet") ? json(body) : ok(u)));
  }

  test.each([
    // one region of one year names one row: 10 000 rows are what any request may bring
    ["a small selection", { geos: geos(1) }, 10_000],
    // every buurt of one year names 15 000 rows
    ["a large one: four times its estimate", { prefix: "BU" }, 60_000],
  ] as const)("%s, both sides", async (_name, where, most) => {
    const spec: QuerySpec = { ds: "misdrijven", periode: "2025", ...where };
    serveRows(most + 1);
    const e = await h.session.run(drive(Effect.flip(query(spec))));
    expect(e).toMatchObject({ message: `one request of this selection brought more than ${most} rows, several times what it names` });
    // nothing of it was stored: the same question asks again
    serveRows(most);
    await h.session.run(drive(query(spec)));
    expect(dataCalls().length).toBeGreaterThan(0);
  });
});

describe("a read split on its regions", () => {
  // two years of months: each part may bring more than its share of the limit of the call
  const spec: QuerySpec = { ds: "misdrijven", geos: geos(2_000), periode: "2024-01..2025-12" };
  /** The rows of each region that together make exactly MAX_ROWS. */
  const EACH = MAX_ROWS / 2_000;

  /** As many rows per asked region, so that every part is far below the limit of the call. */
  function serveParts(perRegion: number): void {
    const ok = fakePolitie();
    useRoute((u) => {
      if (!u.pathname.endsWith("/TypedDataSet")) return ok(u);
      const regions = (u.searchParams.get("$filter") ?? "").split("WijkenEnBuurten eq ").length - 1;
      return json({ value: Array.from({ length: regions * perRegion }, (_, i) => ({ ID: i, WijkenEnBuurten: "BU03440001", Perioden: "2025JJ00" })) });
    });
  }

  test("the rows of the parts add up: one row per region too many is refused", async () => {
    serveParts(EACH + 1);
    const e = await h.session.run(drive(Effect.flip(query(spec))));
    expect(dataCalls().length).toBeGreaterThan(1);
    expect(e).toMatchObject({ message: `this selection reads more than ${MAX_ROWS} rows from the source, the most one answer reads` });
  });

  test("exactly the limit over the parts passes", async () => {
    serveParts(EACH);
    await h.session.run(drive(query(spec)));
    expect(dataCalls().length).toBeGreaterThan(1);
  });

  test("a part stored without its count of rows counts its cells", () => {
    expect(storedRows({ entries: [], rows: 5 })).toBe(5);
    expect(storedRows({ entries: [["a", { regio: "", code: "a", periode: "2025" }, { months: 1, filled: [], pairNum: [], pairDen: [], pairMonths: [] }, 0]] })).toBe(1);
  });
});

describe("large reads wait for a place", () => {
  function run(input: Record<string, unknown>, name: string) {
    const t = tool(name);
    return Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const held = yield* Effect.forEach(Array.from({ length: PLACES }), () => Effect.forkChild(inTurn(NO_WAIT + 1, Deferred.await(release), "politie")));
      const outcome = yield* Effect.result(t.handler(input));
      yield* Deferred.succeed(release, undefined);
      yield* Effect.forEach(held, Fiber.join);
      return outcome;
    });
  }

  test("a large politie read waits and says that it is busy; no data was asked", async () => {
    // every buurt of one year: 15 000 rows count as 37 500 values
    const r = await h.session.run(drive(run({ dataset: "misdrijven", level: "buurt", period: "2025", top: 5, minBase: 0 }, "politie_ranking")));
    expect(r).toMatchObject({ _tag: "Failure", failure: { _tag: "UpstreamError", reason: "overloaded" } });
    expect(dataCalls()).toEqual([]);
  });

  test("a small politie read does not wait", async () => {
    const r = await h.session.run(drive(run({ regions: "Amsterdam", period: "2025", perInhabitant: false, maxRows: 2_500 }, "politie_crimes")));
    expect(r._tag).toBe("Success");
  });
});
