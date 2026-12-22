/** perInhabitant on cbs_query: which measures may be divided, the join with the population, small-area cut-off. */
import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../../src/core/errors.ts";
import { nearestYearOf, type Population } from "../../../src/sources/cbs/population.ts";
import { applyRates, dropSmall, prefixOf, rateInputs, rateMeasure, rateUnit, type RateSpec } from "../../../src/sources/cbs/rates.ts";
import type { Measure, Row } from "../../../src/sources/cbs/types.ts";

function m(title: string, unit?: string, type?: Measure["type"]): Measure {
  const x: Measure = { id: "M1", key: "m1", title, type: type ?? "Long" };
  if (unit !== undefined) x.unit = unit;
  return x;
}

describe("rateMeasure", () => {
  test.each<[string, Measure]>([
    ["a %", m("Bijstandsontvangers", "%")],
    ["procent", m("Werkloosheid", "procent")],
    ["an average in the title", m("Gemiddeld inkomen per inwoner", "x 1 000 euro")],
    ["relatief", m("Relatief inkomen", "relatief")],
    ["a per-something unit", m("Bijstandsuitkeringen", "per 1 000 inwoners")],
    ["a per-something title", m("Misdrijven per 1 000 inwoners")],
    ["an index", m("Prijsindex", "index")],
    ["gem. in the title", m("Gem. gestandaardiseerd inkomen van huishoudens", "x 1 000 euro")],
    ["a distance", m("Afstand tot huisartsenpraktijk", "km")],
    ["a code", m("Mate van stedelijkheid", "code")],
    ["years", m("Leeftijd bij overlijden", "jaar")],
    ["an index base unit", m("Consumentenprijzen", "2015=100")],
    ["text", m("Gemeentenaam", "naam", "String")],
    ["an average named by its group", { ...m("Type: Eenoudergezin", "1 000 euro"), group: "Inkomen › Gemiddeld gestandaardiseerd inkomen" }],
    ["a median named by a parent group", { ...m("Particuliere huishoudens", "1 000 euro"), group: "Mediaan vermogen huishoudens › Type" }],
    // 70072ned files some average incomes under an unrelated group: CBS marks them Relative
    ["a measure CBS marks Relative", { ...m("Type: Paar, zonder kind", "1 000 euro"), group: "Onderwijs › Naar schoolregio", relative: true }],
  ])("refuses %s, naming the rule", (_n, x) => {
    const e = (() => {
      try {
        rateMeasure([x]);
      } catch (err) {
        return err;
      }
    })();
    expect(e).toBeInstanceOf(ToolInputError);
    expect(String((e as ToolInputError).hint)).toContain("counts");
  });
  test.each<[string, Measure]>([
    ["aandeel inside a word", m("Aantal aandeelhouders", "aantal")],
    ["ratio inside a word", m("Operationele vestigingen", "aantal")],
    ["hectares", m("Oppervlakte land", "ha")],
    ["no unit", m("Bedrijfsvestigingen")],
    ["money in millions", m("Uitgaven", "x mln euro")],
    ["a count in a group", { ...m("Kinderen", "aantal"), group: "Bevolking › Personen per herkomst" }],
  ])("accepts %s", (_n, x) => {
    expect(rateMeasure([x])).toBe(x);
  });
  test("several measures are refused; one count passes", () => {
    expect(() => rateMeasure([m("A", "aantal"), { ...m("B", "aantal"), id: "M2" }])).toThrow(ToolInputError);
    expect(rateMeasure([m("Bedrijfsvestigingen", "aantal")]).title).toBe("Bedrijfsvestigingen");
  });
});

describe("rateUnit", () => {
  test.each<[string | undefined, number, string]>([
    [undefined, 1, "per 1 000 inwoners"],
    ["aantal", 1, "per 1 000 inwoners"],
    ["x 1 000", 1000, "per 1 000 inwoners"],
    ["x 1 000 euro", 1000, "euro per 1 000 inwoners"],
    ["mln euro", 1_000_000, "euro per 1 000 inwoners"],
    ["euro", 1, "euro per 1 000 inwoners"],
    ["x mln euro", 1_000_000, "euro per 1 000 inwoners"],
    ["x 1 mln euro", 1_000_000, "euro per 1 000 inwoners"],
    ["1 000 euro", 1000, "euro per 1 000 inwoners"],
    ["x mld euro", 1_000_000_000, "euro per 1 000 inwoners"],
    ["ha", 1, "ha per 1 000 inwoners"],
  ])("%s", (unit, factor, eenheid) => {
    expect(rateUnit(unit)).toEqual({ factor, eenheid });
  });
});

/** A fake population: GM0001 has 2024 and 2025, GM0002 only 2025 (a new gemeente), BU codes one count. */
function pop(): Population {
  const regio = new Map([
    ["GM0001", new Map([[2024, 10_000], [2025, 20_000]])],
    ["GM0002", new Map([[2025, 4_000]])],
  ]);
  const wb = new Map([["BU00010001", 500]]);
  return {
    get: (c, y) => wb.get(c) ?? (nearestYearOf(regio, c, y) === null ? null : (regio.get(c)?.get(nearestYearOf(regio, c, y) as number) ?? null)),
    year: (c, y) => (c.startsWith("BU") ? 2026 : nearestYearOf(regio, c, y)),
    bron: ["03759ned (Bevolking op 1 januari)"],
  };
}

const SPEC: RateSpec = { geo: "RegioS", time: "Perioden", value: "v", factor: 1, vast: {} };

describe("rateInputs", () => {
  test("codes and years from the rows, or from vast when a dimension is fixed", () => {
    expect(rateInputs([{ RegioS: "GM0001", Perioden: "2025KW02" }, { RegioS: "GM0002", Perioden: "2024JJ00" }], SPEC)).toEqual({ codes: ["GM0001", "GM0002"], years: [2025, 2024] });
    expect(rateInputs([{ RegioS: "GM0001" }], { ...SPEC, vast: { Perioden: "2025 (2025JJ00)" } })).toEqual({ codes: ["GM0001"], years: [2025] });
  });
});

describe("applyRates", () => {
  test("joins inwoners of the row's year and computes per1000 (2 decimals, unit factor)", () => {
    const rows: Row[] = [
      { RegioS: "GM0001", Perioden: "2024JJ00", v: 50 },
      { RegioS: "GM0001", Perioden: "2025JJ00", v: 50 },
      { RegioS: "BU00010001", Perioden: "2025JJ00", v: 3 },
    ];
    const s = applyRates(rows, SPEC, pop());
    expect(rows.map((r) => [r.inwoners, r.per1000])).toEqual([
      [10_000, 5],
      [20_000, 2.5],
      [500, 6],
    ]);
    // the buurt's Kerncijfers 2026 count stands in for 2025: named apart from the 03759ned fallback
    expect(s).toEqual({ fallback: [], kwb: ["2025→2026"], subYear: false, missing: 0 });
    const k: Row[] = [{ RegioS: "GM0001", Perioden: "2025JJ00", v: 0.3 }];
    applyRates(k, { ...SPEC, factor: 1000 }, pop());
    expect(k[0]?.per1000).toBe(15);
  });
  test("a quarter takes its year's 1 January; a missing year takes the nearest one and says which", () => {
    const rows: Row[] = [
      { RegioS: "GM0001", Perioden: "2025KW03", v: 20 },
      { RegioS: "GM0001", Perioden: "2027JJ00", v: 20 },
      { RegioS: "GM0002", Perioden: "2024JJ00", v: 4 },
    ];
    const s = applyRates(rows, SPEC, pop());
    expect(rows.map((r) => r.inwoners)).toEqual([20_000, 20_000, 4_000]);
    expect(s.subYear).toBe(true);
    expect(s.fallback).toEqual(["2027→2025", "2024→2025"]);
  });
  test("a code without population (woonplaats, unknown) gives null and is counted", () => {
    const rows: Row[] = [{ RegioS: "WP1234", Perioden: "2025JJ00", v: 3 }, { RegioS: "GM0001", Perioden: "2025JJ00", v: null }];
    const s = applyRates(rows, SPEC, pop());
    expect(rows.map((r) => [r.inwoners, r.per1000])).toEqual([
      [null, null],
      [20_000, null],
    ]);
    expect(s.missing).toBe(1);
  });
});

describe("dropSmall", () => {
  test("drops every row of a region under the floor in any row; unknown inwoners stay", () => {
    const rows: Row[] = [
      { RegioS: "a", inwoners: 900 },
      { RegioS: "b", inwoners: null },
      { RegioS: "c", inwoners: 5000 },
      { RegioS: "d", inwoners: 5200 },
      { RegioS: "d", inwoners: 4999 },
    ];
    expect(dropSmall(rows, 5000, (r) => String(r.RegioS))).toBe(2);
    expect(rows.map((r) => r.RegioS)).toEqual(["b", "c"]);
    expect(dropSmall(rows, 0, (r) => String(r.RegioS))).toBe(0);
  });
});

describe("prefixOf", () => {
  const bu = Array.from({ length: 250 }, (_, i) => `BU0363${1000 + i * 30}`);
  test.each<[string, string[], string | undefined]>([
    ["buurten of one gemeente: that gemeente's prefix", bu, "BU0363"],
    ["all gemeenten: GM", Array.from({ length: 342 }, (_, i) => `GM${String(i * 5).padStart(4, "0")}`), "GM"],
    ["mixed levels: none", [...bu, "WK036301"], undefined],
    ["few codes: listed, no prefix", bu.slice(0, 50), undefined],
  ])("%s", (_n, codes, want) => {
    expect(prefixOf(codes)).toBe(want);
  });
});
