/**
 * The numbers behind the refusals of a file: the bytes a row is counted at, what a hint suggests, where the two limits
 * on values lie, and when an address counts as read before.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { FILE_BYTES } from "../../../src/core/downloads.ts";
import type { ToolServices } from "../../../src/core/tool.ts";
import { askOnce, fileFits, fileHint, measuredHint, rowWidth, writeTable, type RowWidth, type Tally } from "../../../src/sources/cbs/export.ts";
import { buildQuery, plan, type Planned } from "../../../src/sources/cbs/query.ts";
import type { Query } from "../../../src/sources/cbs/types.ts";
import { fakeCbs, type FakeCode, type FakeMeasure, type FakeTable } from "../../fixtures/cbs/fake.ts";
import { drive, testSession, type TestSession } from "../../support/effect.ts";

const LONG = 60_000;

function codes(n: number): FakeCode[] {
  return Array.from({ length: n }, (_, i) => ({ id: `GM${String(i + 1).padStart(4, "0")}`, title: "Plaats" }));
}

function numbers(n: number): FakeMeasure[] {
  return Array.from({ length: n }, (_, i) => ({ id: `M${i}`, title: `Aantal ${i}` }));
}

function table(id: string, regions: FakeCode[], years: number, measures: FakeMeasure[]): FakeTable {
  const periods = Array.from({ length: years }, (_, i) => ({ id: `${2015 + i}JJ00`, title: "één" }));
  return {
    id,
    title: id,
    backend: "v3",
    dims: [
      { id: "RegioS", kind: "GeoDimension", codes: regions },
      { id: "Perioden", kind: "TimeDimension", codes: periods },
    ],
    measures,
    value: () => null,
  };
}

const NAMES: FakeCode[] = [
  { id: "GM0001", title: "Súdwest" },
  { id: "GM0002", title: "Ee" },
  { id: "GM0003", title: "A name that is far longer than the other two" },
];
const MIXED: FakeMeasure[] = [
  { id: "M0", title: "Aantal" },
  { id: "S0", title: "Naam", type: "String" },
];

const TABLES = [
  table("NAMES", NAMES, 2, MIXED),
  table("MANY", codes(20_000), 1, numbers(1)),
  table("WIDE", codes(100), 1, numbers(20)),
  table("EXACT", codes(25_000), 1, numbers(40)),
  table("OVER", codes(25_001), 1, numbers(40)),
];

let session: TestSession;

beforeAll(() => {
  session = testSession({ route: fakeCbs(TABLES), clock: "test" });
});
afterAll(() => session.dispose());

function go<A, E>(effect: Effect.Effect<A, E, ToolServices>): Promise<A> {
  return session.run(drive(effect, 100, 100_000, 20_000)) as Promise<A>;
}

function planned(id: string, filters: Record<string, string> = { RegioS: "*", Perioden: "*" }): Promise<[Query, Planned]> {
  return go(
    Effect.gen(function* () {
      const q = yield* buildQuery(id, filters, undefined, { top: undefined, asc: false, v3: false });
      return [q, yield* plan(q)] as [Query, Planned];
    }),
  );
}

/** The bytes of a cell as the file holds it: its text and what separates it from the next. */
const cell = (text: string) => Buffer.byteLength(text) + 1;
const PERIOD = cell("2015JJ00") + cell("één");
const NUMBER = 13;
const TEXT = 41;

describe("the bytes a row is counted at", () => {
  test.each([
    ["the codes and names of the selection, and the measures", { RegioS: "GM0001,GM0002" }, (cell("GM0001") + cell("Súdwest") + cell("GM0002") + cell("Ee")) / 2 + PERIOD + NUMBER + TEXT],
    ["nothing for a dimension with one code", { RegioS: "GM0003" }, PERIOD + NUMBER + TEXT],
  ])("%s", async (_name, regions, bytes) => {
    const [q, p] = await planned("NAMES", { ...regions, Perioden: "*" });
    expect(rowWidth(q, p)(q.measures)).toBe(bytes);
  });
});

describe("what a hint suggests", () => {
  /** A stand-in width: a row takes a part of the file that does not depend on the codes. */
  const part: RowWidth = () => FILE_BYTES / 1000;
  const perMeasure: RowWidth = (measures) => (measures.length * FILE_BYTES) / 1000;

  test.each([
    ["stays under the size of a file", "MANY", part, "900 of the 20000 RegioS"],
    ["counts the width of the measures it suggests", "WIDE", perMeasure, "9 of the 20 measures"],
  ])("%s", async (_name, id, width, suggestion) => {
    const [q, p] = await planned(id);
    expect(fileHint(q, p, width)).toContain(suggestion);
  });

  test("is the estimate where no row was written yet", async () => {
    const [q, p] = await planned("MANY");
    expect(measuredHint(q, p, FILE_BYTES + 1, 0)).toBe(fileHint(q, p, rowWidth(q, p)));
  });
});

describe("the most values a file may read", () => {
  test.each([
    ["1 000 000 values are planned", "EXACT", true],
    ["one row more is not", "OVER", false],
  ])("%s", async (_name, id, fits) => {
    const [q, p] = await planned(id);
    expect(fileFits(q, p)).toBe(fits);
  });

  test("and exactly that many are read", async () => {
    const [q, p] = await planned("EXACT");
    const tally: Tally = { rows: 0, empty: 0 };
    await go(writeTable(q, p, tally, () => Effect.void));
    expect(tally).toEqual({ rows: 0, empty: 25_000 });
  }, LONG);
});

describe("an address that was read", () => {
  test.each([
    ["a space and its encoding", "https://cbs.test/a?$filter=x eq 1", "https://cbs.test/a?$filter=x%20eq%201"],
    ["the host in capitals", "https://CBS.test/a", "https://cbs.test/a"],
  ])("is the same with %s", async (_name, first, again) => {
    const [q] = await planned("NAMES");
    const asked = new Set<string>();
    askOnce(q, asked, first);
    expect(() => askOnce(q, asked, again)).toThrow("already read");
  });
});
