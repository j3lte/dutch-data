import { describe, expect, test } from "bun:test";
import { applyCompare, pairRows, pickPeriods, rankChange, type ComparePeriods } from "../../../src/sources/cbs/compare.ts";
import type { CodeList, Result, Row } from "../../../src/sources/cbs/types.ts";

const CMP: ComparePeriods = { time: "Perioden", cur: "2025JJ00", prev: "2015JJ00", curTitle: "2025", prevTitle: "2015", geo: "RegioS", filter: "2015JJ00,2025JJ00" };

function obs(...xs: [string, string, number | null][]): Row[] {
  return xs.map(([regio, p, v]) => ({ RegioS: regio, RegioS_titel: `t${regio}`, Perioden: p, Perioden_titel: p.slice(0, 4), v }));
}

describe("pairRows", () => {
  test("one row per series: value now, before, difference, % of |before|", () => {
    const out = pairRows(obs(["GM1", "2015JJ00", 100], ["GM1", "2025JJ00", 150], ["GM2", "2025JJ00", 90], ["GM2", "2015JJ00", -60]), CMP, "v");
    expect(out).toEqual([
      { RegioS: "GM1", RegioS_titel: "tGM1", waarde: 150, vorige_waarde: 100, verschil: 50, verschil_pct: 50 },
      { RegioS: "GM2", RegioS_titel: "tGM2", waarde: 90, vorige_waarde: -60, verschil: 150, verschil_pct: 250 },
    ]);
  });
  test("a null or missing side gives no verschil and no verschil_pct; a zero base gives verschil only", () => {
    const out = pairRows(obs(["GM1", "2015JJ00", null], ["GM1", "2025JJ00", 150], ["GM2", "2015JJ00", 80], ["GM3", "2015JJ00", 0], ["GM3", "2025JJ00", 5]), CMP, "v");
    expect(out.map((r) => [r.RegioS, r.waarde, r.vorige_waarde, r.verschil, r.verschil_pct])).toEqual([
      ["GM1", 150, null, null, null],
      ["GM2", null, 80, null, null],
      ["GM3", 5, 0, 5, null],
    ]);
  });
  test("other varying columns stay in the series key; dropped columns leave the row", () => {
    const rs: Row[] = [
      { RegioS: "GM1", Perioden: "2015JJ00", leeftijd: "0-17", v: 10, pct: 20 },
      { RegioS: "GM1", Perioden: "2015JJ00", leeftijd: "65+", v: 5, pct: 10 },
      { RegioS: "GM1", Perioden: "2025JJ00", leeftijd: "0-17", v: 8, pct: 15 },
      { RegioS: "GM1", Perioden: "2025JJ00", leeftijd: "65+", v: 9, pct: 18 },
    ];
    expect(pairRows(rs, CMP, "v", ["pct"])).toEqual([
      { RegioS: "GM1", leeftijd: "0-17", waarde: 8, vorige_waarde: 10, verschil: -2, verschil_pct: -20 },
      { RegioS: "GM1", leeftijd: "65+", waarde: 9, vorige_waarde: 5, verschil: 4, verschil_pct: 80 },
    ]);
  });
  test("decimals follow the measure and the values", () => {
    const out = pairRows(obs(["GM1", "2015JJ00", 41.2], ["GM1", "2025JJ00", 43.9]), { ...CMP, decimals: 1 }, "v");
    expect(out[0]?.verschil).toBe(2.7);
    expect(out[0]?.verschil_pct).toBe(6.6);
  });
});

describe("rankChange", () => {
  const rows: Row[] = [
    { RegioS: "a", verschil: 10, verschil_pct: 1 },
    { RegioS: "b", verschil: null, verschil_pct: null },
    { RegioS: "c", verschil: 30, verschil_pct: -5 },
    { RegioS: "d", verschil: 5, verschil_pct: null },
    { RegioS: "e", verschil: -2, verschil_pct: 8 },
  ];
  test("highest verschil_pct first by default, rows without one last", () => {
    const r = rankChange(rows, {});
    expect(r.rows.map((x) => x.RegioS)).toEqual(["e", "a", "c", "b", "d"]);
    expect(r.missing).toBe(2);
  });
  test("ascending: lowest first, rows without a value still last", () => {
    expect(rankChange(rows, { ascending: true }).rows.map((x) => x.RegioS)).toEqual(["c", "a", "e", "b", "d"]);
  });
  test("sortBy verschil; top cuts after sorting", () => {
    const r = rankChange(rows, { sortBy: "verschil", top: 2 });
    expect(r.rows.map((x) => x.RegioS)).toEqual(["c", "a"]);
    expect(r.missing).toBe(1);
    expect(rankChange(rows, { sortBy: "verschil", ascending: true }).rows.map((x) => x.RegioS)).toEqual(["e", "d", "a", "c", "b"]);
  });
});

describe("pickPeriods", () => {
  const cl: CodeList = { codes: ["2015JJ00", "2016JJ00", "2025JJ00", "2025KW01"].map((id) => ({ id, title: id.slice(0, 4) })), groups: [] };
  test("one period each, filter lists both", () => {
    expect(pickPeriods({ id: "Perioden", kind: "TimeDimension", title: "" }, cl, "laatste", "2015")).toMatchObject({ cur: "2025JJ00", prev: "2015JJ00", filter: "2015JJ00,2025JJ00" });
  });
  test.each([
    ["a range", "2025", "2015..2016", /one period/],
    ["the same period", "2025", "2025", /differ/],
    ["several periods for period", "laatste:2", "2015", /one period/],
  ])("refuses %s", (_, period, vs, err) => {
    expect(() => pickPeriods({ id: "Perioden", kind: "TimeDimension", title: "" }, cl, period, vs)).toThrow(err);
  });
});

describe("applyCompare", () => {
  function result(rijen: Row[]): Result {
    return { tabel: "t", titel: "T", bron: "b", api: "v4", vast: {}, kolommen: { v: { id: "M1", titel: "Bevolking", eenheid: "aantal" } }, rijen };
  }
  test("columns, period in vast, vergelekenMet, notes for missing sides and gemeenten", () => {
    const r = applyCompare(result(obs(["GM1", "2015JJ00", 100], ["GM1", "2025JJ00", 150], ["GM2", "2025JJ00", 90])), CMP, "v", { id: "M1", titel: "Bevolking", eenheid: "aantal" }, {});
    expect(r.vast.Perioden).toBe("2025 (2025JJ00)");
    expect(r.vergelekenMet).toBe("2015 (2015JJ00)");
    expect(Object.keys(r.kolommen)).toEqual(["waarde", "vorige_waarde", "verschil", "verschil_pct"]);
    expect(r.kolommen.waarde).toEqual({ id: "M1", titel: "Bevolking, 2025", eenheid: "aantal" });
    expect(r.rijen.map((x) => x.RegioS)).toEqual(["GM1", "GM2"]);
    expect(r.let).toContain("1 row without verschil_pct");
    expect(r.let).toContain("herindelingen");
  });
  test("legeRijenWeggelaten counts region × period rows, not rows of the answer: left out", () => {
    const r = applyCompare({ ...result(obs(["GM1", "2015JJ00", 1], ["GM1", "2025JJ00", 2])), legeRijenWeggelaten: 4 }, CMP, "v", { id: "M1", titel: "B" }, {});
    expect(r.legeRijenWeggelaten).toBeUndefined();
  });
  test("no herindelingen note without gemeenten, wijken or buurten", () => {
    const r = applyCompare(result(obs(["PV26", "2015JJ00", 1], ["PV26", "2025JJ00", 2])), CMP, "v", { id: "M1", titel: "B" }, {});
    expect(r.let).toBeUndefined();
  });
});
