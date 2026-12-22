import { describe, expect, test } from "bun:test";
import { markSmall, parseFilters, searchWords, sortClause } from "../../../src/sources/duo/query.ts";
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
    expect(markSmall([{ a: -1, b: 3 }], ["a", "b"])).toEqual({ rows: [{ a: "<5", b: 3 }], small: true });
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

  test("a table that holds an HTML error page is an error", async () => {
    const broken: Tables = { "Leerlingen po per vestiging": [{ "<!doctype html>": "<html>" }] };
    expect((await fails("duo_query", { dataset: "poleerlingen-v1" }, { tables: broken })).message).toContain("HTML error page");
  });
});
