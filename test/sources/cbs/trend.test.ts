import { describe, expect, test } from "bun:test";
import { addTrend, parsePeriod, trendSpec, dropPrevious, withTrend, type TrendSpec } from "../../../src/sources/cbs/trend.ts";
import type { Dim, Measure, Meta, Query, Result, Row } from "../../../src/sources/cbs/types.ts";

describe("parsePeriod", () => {
  test.each([
    ["2023JJ00", { kind: "JJ", ordinal: 2023 }],
    ["2023HJ02", { kind: "HJ", ordinal: 2023 * 2 + 1 }],
    ["2023KW01", { kind: "KW", ordinal: 2023 * 4 }],
    ["2023KW04", { kind: "KW", ordinal: 2023 * 4 + 3 }],
    ["2023MM01", { kind: "MM", ordinal: 2023 * 12 }],
    ["2023MM12", { kind: "MM", ordinal: 2023 * 12 + 11 }],
    [" 2023MM12 ", { kind: "MM", ordinal: 2023 * 12 + 11 }],
  ])("%s", (code, want) => {
    expect(parsePeriod(code)).toEqual(want);
  });
  test.each(["2023KW05", "2023KW00", "2023MM13", "2023MM00", "2023JJ01", "2023HJ03", "2018X000", "2023W101", "2023", "", "abcdJJ00"])(
    "%s is not an ordered period",
    (code) => {
      expect(parsePeriod(code)).toBeUndefined();
    },
  );
});

function rows(...xs: [string, string, number | null][]): Row[] {
  return xs.map(([regio, p, v]) => ({ RegioS: regio, Perioden: p, v }));
}

const SPEC: TrendSpec = { time: "Perioden", series: ["RegioS"], value: "v" };

/** The trend columns of each row, as [vorige_periode, vorige_waarde, verschil, verschil_pct]. */
function trend(rs: readonly Row[]): (string | number | null)[][] {
  return rs.map((r) => [r.vorige_periode ?? null, r.vorige_waarde ?? null, r.verschil ?? null, r.verschil_pct ?? null]);
}

describe("addTrend", () => {
  test.each<[string, Row[], TrendSpec, (string | number | null)[][]]>([
    [
      "years within one series",
      rows(["NL01", "2023JJ00", 100], ["NL01", "2024JJ00", 110], ["NL01", "2025JJ00", 99]),
      SPEC,
      [
        [null, null, null, null],
        ["2023JJ00", 100, 10, 10],
        ["2024JJ00", 110, -11, -10],
      ],
    ],
    [
      "two series never compare with each other, whatever the row order",
      rows(["GM1", "2025JJ00", 30], ["GM2", "2024JJ00", 5], ["GM1", "2024JJ00", 20], ["GM2", "2025JJ00", 10]),
      SPEC,
      [
        ["2024JJ00", 20, 10, 50],
        [null, null, null, null],
        [null, null, null, null],
        ["2024JJ00", 5, 5, 100],
      ],
    ],
    [
      "year and quarter codes in one series are separate sequences",
      rows(["NL01", "2024JJ00", 400], ["NL01", "2024KW04", 120], ["NL01", "2025JJ00", 440], ["NL01", "2025KW01", 90]),
      SPEC,
      [
        [null, null, null, null],
        [null, null, null, null],
        ["2024JJ00", 400, 40, 10],
        ["2024KW04", 120, -30, -25],
      ],
    ],
    [
      "month after month across a year boundary",
      rows(["NL01", "2024MM12", 8], ["NL01", "2025MM01", 10]),
      SPEC,
      [
        [null, null, null, null],
        ["2024MM12", 8, 2, 25],
      ],
    ],
    [
      "a gap: the previous period present in the result, named in vorige_periode",
      rows(["NL01", "2015JJ00", 50], ["NL01", "2020JJ00", 75]),
      SPEC,
      [
        [null, null, null, null],
        ["2015JJ00", 50, 25, 50],
      ],
    ],
    [
      "previous null: no difference; previous 0: difference but no percentage",
      rows(["NL01", "2022JJ00", null], ["NL01", "2023JJ00", 0], ["NL01", "2024JJ00", 7]),
      SPEC,
      [
        [null, null, null, null],
        ["2022JJ00", null, null, null],
        ["2023JJ00", 0, 7, null],
      ],
    ],
    [
      "current null: difference unknown",
      rows(["NL01", "2023JJ00", 5], ["NL01", "2024JJ00", null]),
      SPEC,
      [
        [null, null, null, null],
        ["2023JJ00", 5, null, null],
      ],
    ],
    [
      "a negative previous value: the percentage follows the direction of the change",
      rows(["NL01", "2023JJ00", -200], ["NL01", "2024JJ00", -100]),
      SPEC,
      [
        [null, null, null, null],
        ["2023JJ00", -200, 100, 50],
      ],
    ],
    [
      "float noise is rounded to the decimals of the values; percentage to 1 decimal",
      rows(["NL01", "2023JJ00", 2.9], ["NL01", "2024JJ00", 3.1], ["NL01", "2025JJ00", 3.15]),
      SPEC,
      [
        [null, null, null, null],
        ["2023JJ00", 2.9, 0.2, 6.9],
        ["2024JJ00", 3.1, 0.05, 1.6],
      ],
    ],
    [
      "the measure's decimals raise the precision; the values' own fractions are never rounded away",
      rows(["NL01", "2023JJ00", 1.5], ["NL01", "2024JJ00", 2.25], ["NL01", "2025JJ00", 3.4], ["NL01", "2026JJ00", 4.1]),
      { ...SPEC, decimals: 0 },
      [
        [null, null, null, null],
        ["2023JJ00", 1.5, 0.75, 50],
        ["2024JJ00", 2.25, 1.15, 51.1],
        ["2025JJ00", 3.4, 0.7, 20.6],
      ],
    ],
    [
      "a fall rounds like a rise of the same size",
      rows(["NL01", "2023JJ00", 400], ["NL01", "2024JJ00", 399], ["NL01", "2025JJ00", 400]),
      SPEC,
      [
        [null, null, null, null],
        ["2023JJ00", 400, -1, -0.3],
        ["2024JJ00", 399, 1, 0.3],
      ],
    ],
    [
      "the same period twice in a series: neither gets nor gives a previous",
      rows(["NL01", "2023JJ00", 1], ["NL01", "2024JJ00", 2], ["NL01", "2024JJ00", 3], ["NL01", "2025JJ00", 4], ["NL01", "2026JJ00", 8]),
      SPEC,
      [
        [null, null, null, null],
        [null, null, null, null],
        [null, null, null, null],
        [null, null, null, null],
        ["2025JJ00", 4, 4, 100],
      ],
    ],
    [
      "an unordered period code gets empty trend columns",
      rows(["NL01", "2018X000", 1], ["NL01", "2023JJ00", 2]),
      SPEC,
      [
        [null, null, null, null],
        [null, null, null, null],
      ],
    ],
    [
      "no series dimensions: the whole result is one series",
      [
        { Perioden: "2024KW01", v: 4 },
        { Perioden: "2024KW02", v: 5 },
      ],
      { time: "Perioden", series: [], value: "v" },
      [
        [null, null, null, null],
        ["2024KW01", 4, 1, 25],
      ],
    ],
  ])("%s", (_name, rs, spec, want) => {
    addTrend(rs, spec);
    expect(trend(rs)).toEqual(want);
  });

  test("every row carries all four columns, right after the value (uniform rows tabulate in TOON)", () => {
    const rs = rows(["NL01", "2018X000", 1], ["NL01", "2023JJ00", 2], ["NL01", "2024JJ00", 3]);
    addTrend(rs, SPEC);
    for (const r of rs) expect(Object.keys(r)).toEqual(["RegioS", "Perioden", "v", "vorige_periode", "vorige_waarde", "verschil", "verschil_pct"]);
  });
});

const TIME: Dim = { id: "Perioden", title: "Perioden", kind: "TimeDimension" };
const GEO: Dim = { id: "RegioS", title: "Regio's", kind: "GeoDimension" };
const SEX: Dim = { id: "Geslacht", title: "Geslacht", kind: "Dimension" };
const COUNT: Measure = { id: "M1", key: "bevolking", title: "Bevolking", unit: "aantal", type: "Long", decimals: 0 };
const TEXT: Measure = { id: "M2", key: "naam", title: "Naam", type: "String" };

function query(measures: Measure[], extra: Partial<Query> = {}): Query {
  const meta: Meta = { id: "T1", backend: "v4", host: "", catalog: "CBS", title: "T", modified: "", stamp: "", status: "", dims: [SEX, GEO, TIME], measures: [COUNT, TEXT], bron: "" };
  return { meta, sel: {}, measures, ...extra };
}

function result(vast: Record<string, string>, rijen: Row[], kolommen: Result["kolommen"] = { bevolking: { id: "M1", titel: "Bevolking", eenheid: "aantal" } }): Result {
  return { tabel: "T1", titel: "T", bron: "", api: "v4", vast, kolommen, rijen };
}

const TWO_YEARS: Row[] = [
  { RegioS: "NL01", Perioden: "2024JJ00", bevolking: 10 },
  { RegioS: "NL01", Perioden: "2025JJ00", bevolking: 12 },
];

describe("trendSpec: only on one numeric measure over a varying time dimension", () => {
  test("periods vary, one numeric measure: series over the other varying dimensions", () => {
    expect(trendSpec(query([COUNT]), result({ Geslacht: "Totaal (T001038)" }, TWO_YEARS))).toEqual({ time: "Perioden", series: ["RegioS"], value: "bevolking", decimals: 0 });
  });
  test.each<[string, Query, Result]>([
    ["several measures (wide)", query([COUNT, TEXT]), result({ Geslacht: "x" }, TWO_YEARS)],
    ["a text measure", query([TEXT]), result({ Geslacht: "x" }, TWO_YEARS)],
    ["the period is fixed", query([COUNT]), result({ Geslacht: "x", Perioden: "2025 (2025JJ00)" }, [{ RegioS: "NL01", bevolking: 1 }, { RegioS: "NL02", bevolking: 2 }])],
    ["a ranking (top)", query([COUNT], { top: { n: 2, desc: true } }), result({ Geslacht: "x" }, TWO_YEARS)],
    ["one row", query([COUNT]), result({ Geslacht: "x" }, [{ RegioS: "NL01", Perioden: "2025JJ00", bevolking: 1 }])],
    ["a measure column named like a trend column", query([{ ...COUNT, key: "verschil" }]), result({ Geslacht: "x" }, TWO_YEARS.map((r) => ({ RegioS: r.RegioS ?? null, Perioden: r.Perioden ?? null, verschil: r.bevolking ?? null })))],
  ])("inert: %s", (_name, q, r) => {
    expect(trendSpec(q, r)).toBeUndefined();
  });
  test("no time dimension at all: inert", () => {
    const q = query([COUNT]);
    q.meta = { ...q.meta, dims: [SEX, GEO] };
    expect(trendSpec(q, result({ Geslacht: "x" }, TWO_YEARS))).toBeUndefined();
  });
});

describe("dropPrevious", () => {
  test("the previous period and value leave the rows, the change stays", () => {
    const r = dropPrevious(withTrend(query([COUNT]), result({ Geslacht: "x" }, TWO_YEARS.map((x) => ({ ...x })))));
    expect(r.rijen[1]).toEqual({ RegioS: "NL01", Perioden: "2025JJ00", bevolking: 12, verschil: 2, verschil_pct: 20 });
  });
});

describe("withTrend", () => {
  test("adds the columns and describes the computed ones in kolommen", () => {
    const r = withTrend(query([COUNT]), result({ Geslacht: "x" }, TWO_YEARS.map((x) => ({ ...x }))));
    expect(r.rijen[1]).toEqual({ RegioS: "NL01", Perioden: "2025JJ00", bevolking: 12, vorige_periode: "2024JJ00", vorige_waarde: 10, verschil: 2, verschil_pct: 20 });
    expect(r.kolommen.verschil).toEqual({ id: "berekend", titel: "bevolking min die van de vorige periode in deze rijen (zelfde reeks)", eenheid: "aantal" });
    expect(r.kolommen.verschil_pct).toEqual({ id: "berekend", titel: "verschil in % van de vorige |waarde|", eenheid: "%" });
  });
  test("leaves an inert result untouched", () => {
    const r = result({ Geslacht: "x" }, TWO_YEARS.map((x) => ({ ...x })));
    const before = structuredClone(r);
    expect(withTrend(query([COUNT, TEXT]), r)).toEqual(before);
  });
});
