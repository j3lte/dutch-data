/** aggregateTo on cbs_query: membership per classification year, which measures add up, the sums and their gaps. */
import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../../src/core/errors.ts";
import { aggregateMeasures, aggregateRows, indeling, memberChanges, pickYear, successorMap, tableYear, type AggSpec, type Indeling } from "../../../src/sources/cbs/aggregate.ts";
import type { Gebied } from "../../../src/sources/cbs/regions.ts";
import type { Measure, Row } from "../../../src/sources/cbs/types.ts";

function gm(code: string, naam: string, vr: string, pv: string): Gebied {
  return {
    code,
    naam,
    provincies: { code: pv, naam: pv === "PV26" ? "Utrecht" : "Noord-Holland" },
    veiligheidsregio_s: { code: vr, naam: vr === "VR09" ? "Utrecht" : "Amsterdam-Amstelland" },
    regioplus_arbeidsmarktregio_s: { code: "RA01", naam: "x" },
    arbeidsmarktregio_s: { code: "AM13", naam: "Midden-Utrecht" },
    inwonertal: 1000,
  };
}

const G2025 = [gm("GM0344", "Utrecht (gemeente)", "VR09", "PV26"), gm("GM0307", "Amersfoort", "VR09", "PV26"), gm("GM0999", "Oud", "VR09", "PV26"), gm("GM0363", "Amsterdam", "VR13", "PV27"), gm("GM0362", "Amstelveen", "VR13", "PV27")];
const G2026 = G2025.filter((g) => g.code !== "GM0999");

describe("indeling", () => {
  test("each gemeente's region of the asked type, and each region's members", () => {
    const x = indeling(G2025, "veiligheidsregio", "85385NED", 2025);
    expect(x.regionOf.get("GM0307")).toEqual({ code: "VR09", naam: "Utrecht" });
    expect(x.members.get("VR09")).toEqual(["GM0344", "GM0307", "GM0999"]);
    expect(x.names.get("GM0362")).toBe("Amstelveen");
  });
  test("arbeidsmarktregio is the regular one, not the regioplus variant", () => {
    expect(indeling(G2026, "arbeidsmarktregio", "t", 2026).regionOf.get("GM0344")?.code).toBe("AM13");
  });
  test("a type the classification lacks gives no regions", () => {
    expect(indeling(G2026, "ggd", "t", 2026).members.size).toBe(0);
  });
});

describe("pickYear", () => {
  // 1996 is the first one that loads: an earlier year takes it
  const avail = [1996, 2005, 2012, 2013, 2015, 2016, 2025, 2026, 2027];
  test.each<[number, number]>([
    [2025, 2025],
    [2027, 2027],
    [2030, 2027],
    [1990, 1996],
    [2008, 2005],
    [2010, 2012],
    // 2014 has no table: the nearest, ties to the earlier year
    [2014, 2013],
    // no time dimension and no year in the table: the current year's classification
    [9999, 2026],
  ])("%d → %d", (y, want) => {
    expect(pickYear(avail, y, 2026)).toBe(want);
  });
});

describe("tableYear", () => {
  test.each<[string | undefined, string, number | undefined]>([
    ["2018", "Kerncijfers wijken en buurten 2018", 2018],
    [undefined, "Kerncijfers wijken en buurten 2018", 2018],
    ["1995-2024", "Iets", 2024],
    [undefined, "Zonder jaar", undefined],
  ])("%s / %s → %s", (period, title, want) => {
    expect(tableYear({ period, title })).toBe(want);
  });
});

describe("memberChanges", () => {
  const ind = byYear();
  function members(code: string, year: number): readonly string[] | undefined {
    return ind.get(year)?.members.get(code);
  }
  test("regions whose member set differs between the two periods of a row", () => {
    const rows: Row[] = [
      { RegioS: "VR09", Perioden: "2026JJ00", vorige_periode: "2025JJ00" },
      { RegioS: "VR13", Perioden: "2026JJ00", vorige_periode: "2025JJ00" },
      { RegioS: "VR09", Perioden: "2025JJ00", vorige_periode: null },
    ];
    expect(memberChanges(rows, (r) => [String(r.Perioden), r.vorige_periode as string | null], "RegioS", members)).toEqual(["VR09"]);
  });
  const pair: Row[] = [{ RegioS: "VR09", Perioden: "2026JJ00", vorige_periode: "2025JJ00" }, { RegioS: "VR13", Perioden: "2026JJ00", vorige_periode: "2025JJ00" }];
  function periods(r: Row): [string, string | null] {
    return [String(r.Perioden), r.vorige_periode as string | null];
  }
  test("a merger inside the region (Oud into Amersfoort) leaves its area alone: not flagged", () => {
    const succ = successorMap(new Map([["GM0307", [{ datum: "2026-01-01", codes: ["GM0307", "GM0999"] }]]]));
    expect(memberChanges(pair, periods, "RegioS", members, succ)).toEqual([]);
  });
  test("a merger outside the window does not count", () => {
    const succ = successorMap(new Map([["GM0307", [{ datum: "2019-01-01", codes: ["GM0307", "GM0999"] }]]]));
    expect(memberChanges(pair, periods, "RegioS", members, succ)).toEqual(["VR09"]);
  });
  test("a merger across region borders, and a chain of mergers", () => {
    // Oud went to Amsterdam (VR13): VR09 lost area, VR13 gained it
    const across = successorMap(new Map([["GM0363", [{ datum: "2026-01-01", codes: ["GM0363", "GM0999"] }]]]));
    expect(memberChanges(pair, periods, "RegioS", members, across)).toEqual(["VR09"]);
    // Oud → GM0888 (mid 2025) → Amersfoort (2026): still inside VR09
    const chain = successorMap(
      new Map([
        ["GM0307", [{ datum: "2026-01-01", codes: ["GM0307", "GM0888"] }]],
        ["GM0888", [{ datum: "2025-07-01", codes: ["GM0888", "GM0999"] }]],
      ]),
    );
    expect(memberChanges(pair, periods, "RegioS", members, chain)).toEqual([]);
  });
  test("a merger that brings in a gemeente from another region flags the receiving region (Vianen + Leerdam + Zederik → Vijfheerenlanden)", () => {
    // Amersfoort received Oud (VR09) and Amstelveen (VR13, still listed there in this fake indeling)
    const succ = successorMap(new Map([["GM0307", [{ datum: "2026-01-01", codes: ["GM0307", "GM0999", "GM0362"] }]]]));
    expect(memberChanges(pair, periods, "RegioS", members, succ)).toEqual(["VR09"]);
  });
  test("a gemeente moving between regions (Leerdam/Zederik-style) is flagged in both", () => {
    const moved = new Map([
      [2025, indeling(G2026, "veiligheidsregio", "a", 2025)],
      [2026, indeling(G2026.map((g) => (g.code === "GM0362" ? gm("GM0362", "Amstelveen", "VR09", "PV27") : g)), "veiligheidsregio", "b", 2026)],
    ]);
    function m2(code: string, year: number): readonly string[] | undefined {
      return moved.get(year)?.members.get(code);
    }
    expect(memberChanges(pair, periods, "RegioS", m2, successorMap(new Map()))).toEqual(["VR09", "VR13"]);
  });
});

function m(id: string, title: string, unit?: string, type?: Measure["type"]): Measure {
  const x: Measure = { id, key: id.toLowerCase(), title, type: type ?? "Long" };
  if (unit !== undefined) x.unit = unit;
  return x;
}

describe("aggregateMeasures", () => {
  test("counts pass, several at once", () => {
    expect(() => aggregateMeasures([m("M1", "Misdrijven", "aantal"), m("M3", "Uitgaven", "x 1 000 euro")])).not.toThrow();
  });
  test.each<[string, Measure]>([
    ["a %", m("M2", "Werkloosheid", "%")],
    ["an average", m("M4", "Gemiddeld inkomen", "x 1 000 euro")],
    ["a rate", m("M5", "Misdrijven per 1 000 inwoners")],
    ["an index", m("M6", "Prijsindex", "2015=100")],
    ["text", m("M7", "Naam", "naam", "String")],
  ])("refuses %s, naming the measure and the rule", (_n, x) => {
    const e = (() => {
      try {
        aggregateMeasures([m("M1", "Misdrijven", "aantal"), x]);
      } catch (err) {
        return err;
      }
    })();
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).message).toContain(x.title);
    expect(String((e as ToolInputError).hint)).toContain("counts");
  });
});

const SPEC: AggSpec = { to: "veiligheidsregio", geo: "RegioS", time: "Perioden", measures: [m("M1", "Misdrijven", "aantal"), m("M3", "Uitgaven", "x 1 000 euro", "Double")], years: [] };

function row(code: string, naam: string, period: string, m1: number | null, m3: number | null = m1): Row {
  return { RegioS: code, RegioS_titel: naam, Perioden: period, Perioden_titel: period.slice(0, 4), m1, m3 };
}

function byYear(): Map<number, Indeling> {
  return new Map([
    [2025, indeling(G2025, "veiligheidsregio", "85385NED", 2025)],
    [2026, indeling(G2026, "veiligheidsregio", "86247NED", 2026)],
  ]);
}

describe("aggregateRows", () => {
  test("sums gemeenten per region and period, each period by its own year's indeling", () => {
    const rows = [
      row("GM0344", "Utrecht (gemeente)", "2025JJ00", 100, 0.1),
      row("GM0307", "Amersfoort", "2025JJ00", 30, 0.2),
      row("GM0999", "Oud", "2025JJ00", 5, 0),
      row("GM0363", "Amsterdam", "2025JJ00", 400),
      row("GM0362", "Amstelveen", "2025JJ00", 50),
      row("GM0344", "Utrecht (gemeente)", "2026JJ00", 200),
      row("GM0307", "Amersfoort", "2026JJ00", 60),
    ];
    const out = aggregateRows(rows, {}, SPEC, byYear());
    expect(out.rows).toEqual([
      { RegioS: "VR09", RegioS_titel: "Utrecht", Perioden: "2025JJ00", Perioden_titel: "2025", aantalGemeenten: 3, m1: 135, m3: 0.3 },
      { RegioS: "VR09", RegioS_titel: "Utrecht", Perioden: "2026JJ00", Perioden_titel: "2026", aantalGemeenten: 2, m1: 260, m3: 260 },
      { RegioS: "VR13", RegioS_titel: "Amsterdam-Amstelland", Perioden: "2025JJ00", Perioden_titel: "2025", aantalGemeenten: 2, m1: 450, m3: 450 },
    ]);
    expect(out.ontbrekend).toEqual([]);
    expect(out.nietIngedeeld).toEqual([]);
  });
  test("a secret value, or a member without a row, makes the region null and is listed", () => {
    const rows = [row("GM0344", "Utrecht (gemeente)", "2026JJ00", 200, 1), row("GM0307", "Amersfoort", "2026JJ00", null, 2), row("GM0363", "Amsterdam", "2026JJ00", 400)];
    const out = aggregateRows(rows, {}, SPEC, byYear());
    // m3 is known for both VR09 members: only m1 is null
    expect(out.rows.map((r) => [r.RegioS, r.m1, r.m3])).toEqual([
      ["VR09", null, 3],
      ["VR13", null, null],
    ]);
    expect(out.ontbrekend).toEqual(["VR09 2026JJ00: Amersfoort (GM0307)", "VR13 2026JJ00: Amstelveen (GM0362)"]);
  });
  test("a gemeente outside the year's indeling is left out and listed once", () => {
    const rows = [row("GM0999", "Oud", "2026JJ00", 5), row("GM0344", "Utrecht (gemeente)", "2026JJ00", 1), row("GM0307", "Amersfoort", "2026JJ00", 1)];
    const out = aggregateRows(rows, {}, SPEC, byYear());
    expect(out.nietIngedeeld).toEqual(["Oud (GM0999) 2026"]);
    expect(out.rows.map((r) => r.m1)).toEqual([2]);
  });
  test("a period fixed in vast: its year picks the indeling", () => {
    const rows: Row[] = [
      { RegioS: "GM0344", RegioS_titel: "Utrecht (gemeente)", m1: 1, m3: 1 },
      { RegioS: "GM0307", RegioS_titel: "Amersfoort", m1: 2, m3: 2 },
      { RegioS: "GM0999", RegioS_titel: "Oud", m1: 4, m3: 4 },
    ];
    const out = aggregateRows(rows, { Perioden: "2025 (2025JJ00)" }, SPEC, byYear());
    expect(out.rows).toEqual([{ RegioS: "VR09", RegioS_titel: "Utrecht", aantalGemeenten: 3, m1: 7, m3: 7 }]);
  });
});
