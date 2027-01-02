/**
 * In January CBS lists "Gebieden in Nederland <new year>" before it is complete (2027: 341 gemeenten x 13 measures,
 * 4,433 observations against 19,494; no veiligheidsregio, GGD or politie-eenheid). Without a year asked, the newest
 * complete table is used. Through the cbs and politie tools, on 2 January 2027 (Effect test clock).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { completeYears } from "../../../src/sources/cbs/catalog.ts";
import { source as cbs } from "../../../src/sources/cbs/index.ts";
import { source as politie } from "../../../src/sources/politie/index.ts";
import type { Result } from "../../../src/sources/cbs/types.ts";
import { fakeCbs, type FakeTable } from "../../fixtures/cbs/fake.ts";
import { ALL_TABLES, GEBIEDEN_2025, GEBIEDEN_2026, MISDRIJVEN_2025 } from "../../fixtures/cbs/tables.ts";
import { fakePolitie } from "../../fixtures/politie/fake.ts";
import { GEBIEDEN as POLITIE_GEBIEDEN } from "../../fixtures/politie/tables.ts";
import { drive, testSession, type Route, type TestSession } from "../../support/effect.ts";

const JANUARY_2027 = Date.UTC(2027, 0, 2, 12);
const FULL = 19_494;
const PARTIAL = 4_433;

/** The 2027 table as CBS first fills it: provincies and landsdelen only. */
function early(of: FakeTable, observations: number | null): FakeTable {
  return { ...of, id: "86438NED", title: "Gebieden in Nederland 2027", observations, measures: of.measures.filter((m) => !/^(VR|GG|AM|RE)/.test(m.id)) };
}

/** The 2027 table once CBS has filled it. */
const filled = (of: FakeTable): FakeTable => ({ ...of, id: "86438NED", title: "Gebieden in Nederland 2027", observations: FULL });

/** A gemeente table of 2027 without a time dimension. */
const MISDRIJVEN_2027: FakeTable = { ...MISDRIJVEN_2025, id: "85995NED", title: "Misdrijven per gemeente 2027", period: "2027" };

function cbsRoute(table2027: FakeTable): Route {
  const others = ALL_TABLES.filter((t) => t.id !== "86247NED" && t.id !== "86059NED");
  return fakeCbs([...others, { ...GEBIEDEN_2025, observations: FULL }, { ...GEBIEDEN_2026, observations: FULL }, table2027, MISDRIJVEN_2027]);
}

let session: TestSession | undefined;
afterEach(async () => {
  await session?.dispose();
  session = undefined;
});

/** One session on 2 January 2027; returns the tool caller (decoded like the CLI and the MCP server do). */
function on(route: Route) {
  const s = testSession({ route, clock: "test" });
  session = s;
  return <T = Record<string, unknown>>(name: string, input: Record<string, unknown>): Promise<T> => {
    const t = [...cbs.tools, ...politie.tools].find((x) => x.name === name) as ToolDef;
    const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
    const run = Effect.flatMap(decoded, (i) => t.handler(i)) as Effect.Effect<unknown, unknown, ToolServices>;
    return s.run(drive(Effect.andThen(TestClock.setTime(JANUARY_2027), run))) as Promise<T>;
  };
}

describe("completeYears", () => {
  const y = (year: number, observations?: number) => (observations === undefined ? { year } : { year, observations });
  test.each([
    ["the real 2027 table", [y(2026, FULL), y(2027, PARTIAL)], [2026]],
    ["filled later", [y(2026, FULL), y(2027, FULL)], [2026, 2027]],
    ["a merger of gemeenten (2019)", [y(2018, 21_660), y(2019, 18_105)], [2018, 2019]],
    ["dropped region types (2006)", [y(2005, 32_691), y(2006, 23_359)], [2005, 2006]],
    ["exactly half", [y(2026, 100), y(2027, 50)], [2026, 2027]],
    ["just under half", [y(2026, 100), y(2027, 49)], [2026]],
    ["no count known", [y(2026, FULL), y(2027)], [2026, 2027]],
    ["compared past a table without a count", [y(2025, FULL), y(2026), y(2027, PARTIAL)], [2025, 2026]],
    ["a partial table is no yardstick", [y(2026, FULL), y(2027, PARTIAL), y(2028, PARTIAL)], [2026]],
    ["no older table", [y(2027, PARTIAL)], [2027]],
    ["any order", [y(2027, PARTIAL), y(2026, FULL)], [2026]],
  ])("%s", (_name, tables, complete) => {
    expect([...completeYears(tables)].sort()).toEqual(complete);
  });
});

describe("cbs tools on 2 January 2027 with a partly filled 2027 table", () => {
  test("cbs_region finds a veiligheidsregio and a GGD region, from the 2026 table", async () => {
    const call = on(cbsRoute(early(GEBIEDEN_2026, PARTIAL)));
    for (const name of ["Utrecht (VR)", "VR09", "GGD Regio Utrecht"]) {
      expect(await call("cbs_region", { name })).toMatchObject({ tabel: "86247NED", titel: "Gebieden in Nederland 2026" });
    }
    const gemeente = await call("cbs_region", { name: "Utrecht" });
    expect(gemeente).toMatchObject({ tabel: "86247NED", veiligheidsregio_s: { code: "VR09" }, ggd_regio_s: { code: "GG2514" }, arbeidsmarktregio_s: { code: "AM22" } });
  });

  test("a year asked by name is that year's table, partial or not", async () => {
    const call = on(cbsRoute(early(GEBIEDEN_2026, PARTIAL)));
    const r = await call("cbs_region", { name: "Utrecht", year: "2027" });
    expect(r).toMatchObject({ tabel: "86438NED", provincies: { code: "PV26" } });
    expect(r.veiligheidsregio_s).toBeUndefined();
  });

  test("aggregateTo a 2027 table: the 2026 indeling, and a note saying so", async () => {
    const call = on(cbsRoute(early(GEBIEDEN_2026, PARTIAL)));
    const r = await call<Result>("cbs_query", { table: "85995NED", aggregateTo: "veiligheidsregio" });
    expect(r.aggregatie?.indeling).toEqual(["86247NED (Gebieden in Nederland 2026)"]);
    expect(r.let).toContain("no usable Gebieden in Nederland for 2027: the 2026 indeling used");
  });

  test.each([
    ["the 2027 table is complete", filled(GEBIEDEN_2026)],
    ["the catalog has no count for it", early(GEBIEDEN_2026, null)],
  ])("when %s it is used", async (_name, table) => {
    const call = on(cbsRoute(table));
    expect(await call("cbs_region", { name: "Utrecht" })).toMatchObject({ tabel: "86438NED" });
    const r = await call<Result>("cbs_query", { table: "85995NED", aggregateTo: "provincie" });
    expect(r.aggregatie?.indeling).toEqual(["86438NED (Gebieden in Nederland 2027)"]);
  });
});

describe("politie tools on 2 January 2027 with a partly filled 2027 table", () => {
  const route = () => fakePolitie([{ ...POLITIE_GEBIEDEN, observations: FULL }, early(POLITIE_GEBIEDEN, PARTIAL)]);

  test("politie_area names a gemeente's eenheid and veiligheidsregio", async () => {
    const call = on(route());
    expect(await call("politie_area", { region: "Amsterdam" })).toMatchObject({ eenheid: expect.stringContaining("(RE05)"), veiligheidsregio: "Amsterdam-Amstelland (VR13)" });
  });

  test("politie_area lists an eenheid's gemeenten", async () => {
    const call = on(route());
    expect((await call("politie_area", { region: "RE05" })).gemeenten).toEqual(["Amsterdam (GM0363)", "Amstelveen (GM0362)"]);
  });
});
