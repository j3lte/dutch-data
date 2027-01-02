import { describe, expect, test } from "bun:test";
import { markSmall, parseFilters, pickTable, searchWords, sortClause } from "../../../src/sources/duo/query.ts";
import { resetMidBody } from "../../support/broken-bodies.ts";
import { json } from "../../support/effect.ts";
import { call, fails, type Obj, type Tables } from "./helpers.ts";

const COLUMNS = ["INSTELLINGSCODE", "PEILJAAR", "AANTAL_LEERLINGEN"];
const tables: Tables = {
  "Leerlingen po per vestiging": [
    { INSTELLINGSCODE: "00AP", PEILJAAR: 2025, AANTAL_LEERLINGEN: 84 },
    { INSTELLINGSCODE: "00AP", PEILJAAR: 2024, AANTAL_LEERLINGEN: -1 },
  ],
};

describe("query building", () => {
  test("filters: names match any case, a repeated column is either value", () => {
    expect(parseFilters(["peiljaar=2024", "PEILJAAR=2025"], COLUMNS)).toEqual({ PEILJAAR: ["2024", "2025"] });
    expect(parseFilters(["PEILJAR=1"], COLUMNS)).toHaveProperty("hint", "did you mean: PEILJAAR?");
    expect(parseFilters(["PEILJAAR"], COLUMNS)).toHaveProperty("_tag", "ToolInputError");
  });

  test("sort and prefix search", () => {
    expect(sortClause("peiljaar desc", COLUMNS)).toBe('"PEILJAAR" desc');
    expect(sortClause("aantal", COLUMNS)).toHaveProperty("_tag", "ToolInputError");
    expect(searchWords("kotten* enschede")).toBe("kotten:* & enschede");
    expect(searchWords("stedelijk lyceum")).toBe("stedelijk lyceum");
  });

  test("-1 is shown as <5", () => {
    expect(markSmall([{ AANTAL: -1, b: -1 }], ["AANTAL", "b"])).toEqual({ rows: [{ AANTAL: "<5", b: -1 }], small: true });
  });
});

describe("duo_query", () => {
  test("lists datasets, then reads a table", async () => {
    const list = await call("duo_query", { zoek: "leerlingen po" });
    expect((list.datasets as Obj[]).map((d) => d.dataset)).toContain("poleerlingen-v1");
    const r = await call("duo_query", { dataset: "poleerlingen-v1", filter: ["PEILJAAR=2024"] }, { tables });
    expect([r.totaal, r.rows]).toEqual([1, [{ INSTELLINGSCODE: "00AP", PEILJAAR: 2024, AANTAL_LEERLINGEN: "<5" }]]);
  });

  test("an unknown value, column or dataset is an error, not an empty result", async () => {
    expect((await fails("duo_query", { dataset: "poleerlingen-v1", filter: ["INSTELLINGSCODE=00PA"] }, { tables })).message).toContain('unknown value of INSTELLINGSCODE "00PA"');
    expect((await fails("duo_query", { dataset: "poleerlingen-v1", kolommen: ["PLAATS"] }, { tables })).message).toContain("unknown column");
    expect((await fails("duo_query", { dataset: "poleerlingen" })).hint).toContain("poleerlingen-v1");
  });

  test("a 409 does not pass DUO's SQL on", async () => {
    const other = (u: URL) => (u.searchParams.has("filters") ? json({ error: { query: ['(psycopg2) invalid input [SQL: SELECT "x" FROM y]'] } }, 409) : undefined);
    const e = await fails("duo_query", { dataset: "poleerlingen-v1", filter: ["PEILJAAR=abc"] }, { tables, other });
    expect(e.message).not.toContain("SELECT");
    expect(e.message).toContain("does not fit its column type");
  });

  test("a 409 without a readable body gives no reason", async () => {
    const other = (u: URL) => (u.searchParams.has("filters") ? resetMidBody("terminated", 409) : undefined);
    const e = await fails("duo_query", { dataset: "poleerlingen-v1", filter: ["PEILJAAR=abc"] }, { tables, other });
    expect(e.message).toBe("DUO refused the query: no reason given");
  });

  test("a table that holds an HTML error page is an error", async () => {
    const broken: Tables = { "Leerlingen po per vestiging": [{ "<!doctype html>": "<html>" }] };
    expect((await fails("duo_query", { dataset: "poleerlingen-v1" }, { tables: broken })).message).toContain("HTML error page");
  });
});

const TOETS = "Gemiddelde eindscores per vestiging in het bo en sbo";
const padded: Tables = {
  [TOETS]: [
    { DOORSTROOMTOETS_PO: "LIB       ", PEILJAAR: 2023, GEMEENTENAAM: "ENSCHEDE", GEMIDDELDE_UITSLAG: -1, AANTAL_LEERLINGEN: -1 },
    { DOORSTROOMTOETS_PO: "LIB", PEILJAAR: 2023, GEMEENTENAAM: "ENSCHEDE", GEMIDDELDE_UITSLAG: 200, AANTAL_LEERLINGEN: 9 },
    { DOORSTROOMTOETS_PO: "CET       ", PEILJAAR: 2022, GEMEENTENAAM: "ZWOLLE", GEMIDDELDE_UITSLAG: 530, AANTAL_LEERLINGEN: 12 },
  ],
};

describe("filter values as DUO pads them", () => {
  test("every raw variant of a value is sent, in any case", async () => {
    const r = await call("duo_query", { dataset: "wpo-eindscores", filter: ["DOORSTROOMTOETS_PO=LIB", "PEILJAAR=2023", "GEMEENTENAAM=Enschede"] }, { tables: padded });
    expect(r.totaal).toBe(2);
  });

  test("only count columns turn -1 into <5", async () => {
    const r = await call("duo_query", { dataset: "wpo-eindscores", filter: ["PEILJAAR=2023"] }, { tables: padded });
    expect((r.rows as Obj[])[0]).toMatchObject({ GEMIDDELDE_UITSLAG: -1, AANTAL_LEERLINGEN: "<5" });
  });
});

describe("dataset and table lists", () => {
  test("datasets are paged", async () => {
    const r = await call("duo_query", { limit: 2 });
    expect(r.volgende).toBe(2);
    expect((await call("duo_query", { limit: 2, offset: 2 })).datasets).not.toEqual(r.datasets);
  });

  test("of two tables with one name, the one changed last is read, and the answer says so", () => {
    const table = (id: string, modified: string) => ({ id, name: "x_leerweg", datastore: true, modified });
    const set = { name: "p", title: "p", resources: [table("old", "2025-01-01"), table("new", "2026-01-01")] };
    expect(pickTable(set, "x_leerweg")).toMatchObject({ id: "new", twin: true });
  });
});
