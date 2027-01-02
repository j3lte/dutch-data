import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../../src/core/errors.ts";
import { parseDefaultSelection } from "../../../src/sources/cbs/meta.ts";
import { defaultCode, groupCodes, matchCode, resolveMeasures, resolvePeriods, resolveSel, toPeriodCode } from "../../../src/sources/cbs/select.ts";
import type { Code, CodeList, Dim, Meta } from "../../../src/sources/cbs/types.ts";
import { base, slug, splitList } from "../../../src/lib/text.ts";
import { selCodes } from "../../../src/sources/cbs/query.ts";

const time: CodeList = { codes: ["2019JJ00", "2020JJ00", "2021JJ00", "2021MM01", "2021MM02", "2022JJ00"].map((id) => ({ id, title: id })), groups: [] };
const quarters: CodeList = { codes: ["2024KW03", "2024KW04", "2025KW01", "2025KW02"].map((id) => ({ id, title: id })), groups: [] };
const monthly: CodeList = { codes: ["2024MM11", "2024MM12", "2025MM01", "2025MM02"].map((id) => ({ id, title: id })), groups: [] };
const geoDim: Dim = { id: "RegioS", title: "Regio's", kind: "GeoDimension" };
const plainDim: Dim = { id: "Herkomstland", title: "Herkomstland", kind: "Dimension" };
const geo: CodeList = {
  codes: [
    { id: "NL01", title: "Nederland", group: "NL" },
    { id: "PV26", title: "Utrecht (PV)", group: "PV" },
    { id: "GM0344", title: "Utrecht (gemeente)", group: "GMPV26" },
    { id: "GM0307", title: "Amersfoort", group: "GMPV26" },
    { id: "GM0518", title: "'s-Gravenhage (gemeente)", group: "GMPV28" },
    { id: "GM0080", title: "Leeuwarden", group: "GMPV21" },
    { id: "PV21", title: "Fryslân (PV)", group: "PV" },
    { id: "WK036108", title: "Centrum", group: null },
    { id: "WK020001", title: "Centrum", group: null },
    { id: "CR17", title: "Utrecht (CR)", group: "CRPV26" },
  ],
  groups: [
    { id: "PV", title: "Provincies", parent: null },
    { id: "GMPV", title: "Gemeenten per provincie", parent: null },
    { id: "GMPV26", title: "Utrecht (PV)", parent: "GMPV" },
    { id: "GMPV28", title: "Zuid-Holland (PV)", parent: "GMPV" },
    { id: "CRPV", title: "COROP gebieden per provincie", parent: null },
    { id: "CRPV26", title: "Utrecht (PV)", parent: "CRPV" },
  ],
};

describe("periods", () => {
  test.each([
    ["2020", ["2020JJ00"]],
    ["2019..2021", ["2019JJ00", "2020JJ00", "2021JJ00"]], // same frequency only
    ["laatste", ["2022JJ00"]],
    ["latest", ["2022JJ00"]],
    ["laatste:2", ["2021JJ00", "2022JJ00"]],
    ["laatste:2m", ["2021MM01", "2021MM02"]],
    ["2021-02", ["2021MM02"]],
    ["2021MM01", ["2021MM01"]],
    ["2020,2022", ["2020JJ00", "2022JJ00"]],
    ["2020,2020", ["2020JJ00"]],
    ["..2020", ["2019JJ00", "2020JJ00"]],
  ])("%s", (expr, want) => {
    expect(resolvePeriods(time.codes, expr)).toEqual(want);
  });
  test("quarters and months", () => {
    expect(resolvePeriods(quarters.codes, "2025Q1")).toEqual(["2025KW01"]);
    expect(resolvePeriods(quarters.codes, "laatste:3k")).toEqual(["2024KW04", "2025KW01", "2025KW02"]);
    expect(resolvePeriods(monthly.codes, "2025")).toEqual(["2025MM01", "2025MM02"]); // a year in a monthly-only table
    expect(resolvePeriods(monthly.codes, "laatste:3")).toEqual(["2024MM12", "2025MM01", "2025MM02"]); // no years: last codes
    expect(resolvePeriods(monthly.codes, "2024..2025")).toEqual(["2024MM11", "2024MM12", "2025MM01", "2025MM02"]); // whole end year
  });
  test("range endpoints outside the table are clamped", () => {
    expect(resolvePeriods(time.codes, "2015..2030")).toEqual(["2019JJ00", "2020JJ00", "2021JJ00", "2022JJ00"]);
    expect(resolvePeriods(time.codes, "2021..")).toEqual(["2021JJ00", "2022JJ00"]);
  });
  test("unknown periods throw a ToolInputError with the available range", () => {
    expect(() => resolvePeriods(time.codes, "1990")).toThrow(ToolInputError);
    expect(() => resolvePeriods(time.codes, "1990..1995")).toThrow(/endpoints/);
  });
  test("a month or quarter the table lacks is refused with the available periods per frequency", () => {
    const yearly = ["2023JJ00", "2024JJ00", "2025JJ00"].map((id) => ({ id, title: id }));
    for (const expr of ["2024-03", "2024MM03", "2024Q1", "2024-K1"]) {
      const err = (() => {
        try {
          resolvePeriods(yearly, expr);
        } catch (e) {
          return e as ToolInputError;
        }
      })();
      expect(err).toBeInstanceOf(ToolInputError);
      expect(err?.message).toContain("not in table");
      expect(err?.hint).toBe("Available periods: years 2023JJ00 … 2025JJ00.");
    }
    expect(() => resolvePeriods(monthly.codes, "2025-03")).toThrow(/not in table/);
    try {
      resolvePeriods(time.codes, "2023-01");
    } catch (e) {
      expect((e as ToolInputError).hint).toBe("Available periods: years 2019JJ00 … 2022JJ00, months 2021MM01 … 2021MM02.");
    }
  });
  test("laatste:0 is refused", () => {
    expect(() => resolvePeriods(time.codes, "laatste:0")).toThrow(ToolInputError);
    expect(() => resolvePeriods(time.codes, "laatste:0m")).toThrow(/at least 1/);
  });
  test("toPeriodCode", () => {
    const none = new Set<string>();
    expect(toPeriodCode(none, [], "2024Q1", false)).toBe("2024KW01");
    expect(toPeriodCode(none, [], "2024-K2", false)).toBe("2024KW02");
    expect(toPeriodCode(none, [], "2024-3", false)).toBe("2024MM03");
    expect(toPeriodCode(none, [], "2024", false)).toBeUndefined();
    const ids = ["2024MM01"];
    expect(toPeriodCode(new Set(ids), ids, "2024", true)).toBe("2024MM01"); // range endpoint: first code of that year
  });
});

describe("selection", () => {
  test("splitList keeps parentheses together", () => {
    expect(splitList("Utrecht (PV),Amersfoort, GM0518")).toEqual(["Utrecht (PV)", "Amersfoort", "GM0518"]);
    expect(splitList(" , a ,, b ")).toEqual(["a", "b"]);
  });
  test("matchCode: code, exact title, gemeente preferred over provincie, aliases, diacritics", () => {
    expect(matchCode(geoDim, geo.codes, "gm0344")).toBe("GM0344");
    expect(matchCode(geoDim, geo.codes, "Utrecht")).toBe("GM0344");
    expect(matchCode(geoDim, geo.codes, "Utrecht (PV)")).toBe("PV26");
    expect(matchCode(geoDim, geo.codes, "Den Haag")).toBe("GM0518");
    expect(matchCode(geoDim, geo.codes, "Friesland")).toBe("PV21");
    expect(matchCode(geoDim, geo.codes, "amersf")).toBe("GM0307"); // unique fragment
  });
  test("matchCode: current regions win over abolished ones; an abolished name alone still matches", () => {
    const codes = [
      { id: "PV29", title: "Zeeland (PV)", group: "PV" },
      { id: "GM0877", title: "Zeeland", group: "GMPV30", opgeheven: true as const },
      { id: "GM0457", title: "Weesp", group: "GMPV27", opgeheven: true as const },
      { id: "GM0363", title: "Amsterdam", group: "GMPV27" },
    ];
    expect(matchCode(geoDim, codes, "Zeeland")).toBe("PV29");
    expect(matchCode(geoDim, codes, "Weesp")).toBe("GM0457");
    expect(matchCode(geoDim, codes, "GM0877")).toBe("GM0877");
  });
  describe("a suffix with or without its dots", () => {
    const old = [
      { id: "GM0373", title: "Bergen (NH.)", group: "GMPV27" },
      { id: "GM0893", title: "Bergen (L.)", group: "GMPV31" },
      { id: "GM0164", title: "Hengelo (O.)", group: "GMPV23" },
      { id: "GM0248", title: "Hengelo (Gld.)", group: "GMPV25", opgeheven: true as const },
    ];
    const titles2027: Record<string, string> = { GM0373: "Bergen (NH)", GM0893: "Bergen (LI)", GM0164: "Hengelo (O)", GM0248: "Hengelo (Gld)" };
    const renamed = old.map((c) => ({ ...c, title: titles2027[c.id] as string }));
    test.each([
      ["Bergen (NH)", "GM0373"],
      ["Bergen (NH.)", "GM0373"],
      ["bergen (l)", "GM0893"],
      ["Bergen (L.)", "GM0893"],
      ["Bergen (LI)", "GM0893"],
      ["Hengelo (O)", "GM0164"],
      ["Hengelo", "GM0164"],
      // abolished, and not the other Hengelo
      ["Hengelo (Gld)", "GM0248"],
      ["Hengelo (Gld.)", "GM0248"],
    ])("matchCode: %s, in the names of 2026 and of 2027", (name, code) => {
      expect(matchCode(geoDim, old, name)).toBe(code);
      expect(matchCode(geoDim, renamed, name)).toBe(code);
    });
    test("a suffix of another provincie is no match, in any spelling of it", () => {
      const without = (codes: typeof old) => codes.filter((c) => c.id !== "GM0248");
      for (const codes of [without(old), without(renamed)]) {
        expect(matchCode(geoDim, codes, "Hengelo (Overijssel)")).toBe("GM0164");
        for (const name of ["Hengelo (Gld)", "Hengelo (Gelderland)", "Bergen (Zeeland)"]) expect(() => matchCode(geoDim, codes, name)).toThrow();
      }
    });
    test("Bergen alone stays ambiguous", () => {
      for (const codes of [old, renamed]) expect(() => matchCode(geoDim, codes, "Bergen")).toThrow(/ambiguous/);
    });
    test("of two titles that differ in the dots only, the one as typed", () => {
      const twins = [{ id: "A", title: "Totaal (excl. btw)" }, { id: "B", title: "Totaal (excl btw)" }];
      expect(matchCode(plainDim, twins, "Totaal (excl. btw)")).toBe("A");
      expect(matchCode(plainDim, twins, "totaal (excl btw)")).toBe("B");
    });
    test("a group by its title", () => {
      const list: CodeList = { codes: [{ id: "WK037301", title: "Bergen", group: "GM0373" }, { id: "WK089301", title: "Well", group: "GM0893" }], groups: old.map((c) => ({ id: c.id, title: c.title, parent: null })) };
      expect(groupCodes(list, "Bergen (NH)")).toEqual(["WK037301"]);
      expect(groupCodes(list, "Bergen (L)")).toEqual(["WK089301"]);
    });
  });
  test("matchCode: ambiguous and unknown names are ToolInputErrors with candidates / a hint", () => {
    try {
      matchCode(geoDim, geo.codes, "Centrum");
      throw new Error("no throw");
    } catch (e) {
      expect(e).toBeInstanceOf(ToolInputError);
      expect((e as ToolInputError).message).toMatch(/ambiguous/);
      expect((e as ToolInputError).hint).toContain("WK036108=Centrum");
    }
    expect(() => matchCode(geoDim, geo.codes, "Atlantis")).toThrow(ToolInputError);
  });
  test("matchCode on a plain dimension: the shortest title that starts with the query wins", () => {
    const codes = [
      { id: "H1", title: "Turkije" },
      { id: "H2", title: "Turkije en omgeving" },
    ];
    expect(matchCode(plainDim, codes, "turkije")).toBe("H1");
  });
  test("matchCode characterisation: ids in any case, titles, abolished, ambiguous, unknown", () => {
    const codes = [
      ...geo.codes,
      { id: "PV29", title: "Zeeland (PV)", group: "PV" },
      { id: "GM0877", title: "Zeeland", group: "GMPV30", opgeheven: true as const },
      { id: "GM0457", title: "Weesp", group: "GMPV27", opgeheven: true as const },
      { id: "GM0363", title: "Amsterdam", group: "GMPV27" },
    ];
    const table: [string, string | "ambiguous" | "unknown"][] = [
      ["GM0877", "GM0877"],
      ["gm0877", "GM0877"],
      [" Gm0363 ", "GM0363"],
      ["wk036108", "WK036108"],
      ["Amsterdam", "GM0363"],
      ["amsterdam", "GM0363"],
      ["Utrecht", "GM0344"],
      ["Utrecht (PV)", "PV26"],
      ["Zeeland", "PV29"],
      ["Weesp", "GM0457"],
      ["amersf", "GM0307"],
      ["Den Haag", "GM0518"],
      ["Centrum", "ambiguous"],
      ["Atlantis", "unknown"],
    ];
    for (const [q, want] of table) {
      if (want === "ambiguous") expect(() => matchCode(geoDim, codes, q)).toThrow(/ambiguous/);
      else if (want === "unknown") expect(() => matchCode(geoDim, codes, q)).toThrow(/not found/);
      else expect(matchCode(geoDim, codes, q)).toBe(want);
    }
  });
  test("matchCode: a name shared by two current wijken and an abolished gemeente lists only the current ones", () => {
    const codes = [
      { id: "GM9999", title: "Centrum", group: "GMPV26", opgeheven: true as const },
      { id: "WK036108", title: "Centrum", group: null },
      { id: "WK020001", title: "Centrum", group: null },
    ];
    try {
      matchCode(geoDim, codes, "Centrum");
      throw new Error("no throw");
    } catch (e) {
      expect(e).toBeInstanceOf(ToolInputError);
      expect((e as ToolInputError).message).toBe('"Centrum" is ambiguous in RegioS');
      expect((e as ToolInputError).hint).toBe("Candidates: WK036108=Centrum; WK020001=Centrum. Pass a code instead.");
    }
  });
  test("resolveSel: 2 500 ids against 18 606 codes read no title", () => {
    const codes: Code[] = [];
    let reads = 0;
    for (let i = 0; i < 18_606; i++) {
      const id = `BU${String(i).padStart(8, "0")}`;
      codes.push({
        id,
        get title() {
          reads++;
          return `Buurt ${i}`;
        },
      });
    }
    const input = Array.from({ length: 2_500 }, (_, i) => codes[i * 7]?.id.toLowerCase()).join(",");
    const sel = resolveSel(geoDim, { codes, groups: [] }, input);
    expect(sel.codes?.length).toBe(2_500);
    expect(sel.codes?.[1]).toBe(codes[7]?.id as string);
    expect(reads).toBe(0);
  });
  test("resolveSel: prefixes, levels, groups, all", () => {
    expect(resolveSel(geoDim, geo, "GM*")).toEqual({ codes: undefined, prefix: ["GM"], wide: true });
    expect(resolveSel(geoDim, geo, "gemeenten")).toEqual({ codes: undefined, prefix: ["GM"], wide: true });
    expect(resolveSel(geoDim, geo, "@GMPV26").codes).toEqual(["GM0344", "GM0307"]);
    expect(resolveSel(geoDim, geo, "@Zuid-Holland (PV)").codes).toEqual(["GM0518"]);
    expect(resolveSel(geoDim, geo, "*")).toEqual({ wide: true });
    expect(resolveSel(geoDim, geo, "Utrecht,GM0344,Amersfoort")).toEqual({ codes: ["GM0344", "GM0307"], prefix: undefined });
    expect(groupCodes(geo, "GMPV")).toEqual(["GM0344", "GM0307", "GM0518"]); // descendants
    expect(selCodes({ prefix: ["GM"] }, geo)).toEqual(["GM0344", "GM0307", "GM0518", "GM0080"]);
    expect(selCodes({}, geo).length).toBe(geo.codes.length);
  });
  test("a group title shared by several groups is ambiguous: ToolInputError naming the ids", () => {
    try {
      groupCodes(geo, "Utrecht (PV)");
      throw new Error("no throw");
    } catch (e) {
      expect(e).toBeInstanceOf(ToolInputError);
      expect((e as ToolInputError).hint).toContain("@GMPV26");
      expect((e as ToolInputError).hint).toContain("@CRPV26");
    }
    expect(() => groupCodes(geo, "Nergens")).toThrow(ToolInputError);
  });
  test("defaultCode: totals, latest period, NL, v3 DefaultSelection", () => {
    const meta = { defaults: { Leeftijd: ["10000"] } } as unknown as Meta;
    const sex: CodeList = { codes: [{ id: "T001038", title: "Totaal mannen en vrouwen" }, { id: "3000", title: "Mannen" }], groups: [] };
    expect(defaultCode(meta, { id: "Geslacht", title: "", kind: "Dimension" }, sex)).toBe("T001038");
    expect(defaultCode(meta, { id: "Perioden", title: "", kind: "TimeDimension" }, time)).toBe("2022JJ00");
    expect(defaultCode(meta, geoDim, geo)).toBe("NL01");
    expect(defaultCode(meta, { id: "Leeftijd", title: "", kind: "Dimension" }, { codes: [{ id: "x", title: "a" }, { id: "y", title: "b" }], groups: [] })).toBe("10000");
    expect(defaultCode({}, { id: "X", title: "", kind: "Dimension" }, { codes: [{ id: "a", title: "A" }, { id: "T001100", title: "Alles" }], groups: [] })).toBe("T001100");
    expect(defaultCode({}, { id: "X", title: "", kind: "Dimension" }, { codes: [{ id: "a", title: "A" }, { id: "b", title: "B" }], groups: [] })).toBeUndefined();
  });
  test("parseDefaultSelection", () => {
    expect(parseDefaultSelection("$filter=((Geslacht eq 'T001038')) and ((Perioden eq '2020JJ00') or (Perioden eq '2021JJ00'))")).toEqual({
      Geslacht: ["T001038"],
      Perioden: ["2020JJ00", "2021JJ00"],
    });
  });
  test("resolveMeasures: id, key, exact title, fragment, all; unknown → ToolInputError", () => {
    const meta = {
      id: "T",
      measures: [
        { id: "M000167", key: "immigratie", title: "Immigratie", group: "Vestiging" },
        { id: "M000168", key: "emigratie_inclusief_administratieve_c", title: "Emigratie inclusief administratieve c..." },
        { id: "M000244", key: "migratiesaldo", title: "Migratiesaldo" },
      ],
    } as unknown as Meta;
    const ids = (s?: string) => resolveMeasures(meta, s).map((m) => m.id);
    expect(ids("m000167")).toEqual(["M000167"]);
    expect(ids("migratiesaldo")).toEqual(["M000244"]);
    expect(ids("Immigratie")).toEqual(["M000167"]);
    expect(ids("Immigratie,Emigratie,Migratiesaldo")).toEqual(["M000167", "M000168", "M000244"]);
    expect(ids("migratie")).toEqual(["M000167", "M000168", "M000244"]); // a fragment matches several
    expect(ids("*")).toEqual(["M000167", "M000168", "M000244"]);
    expect(ids()).toEqual(["M000167", "M000168", "M000244"]);
    expect(() => ids("Werkloosheid")).toThrow(ToolInputError);
  });
});

describe("strings", () => {
  test("slug / base", () => {
    expect(slug("Emigratie inclusief administratieve c...")).toBe("emigratie_inclusief_administratieve_c");
    expect(slug("Aantal inwoners (%)")).toBe("aantal_inwoners_pct");
    expect(slug("Máximapark")).toBe("maximapark");
    expect(base("Hengelo (O.)")).toBe("hengelo");
    expect(base("Den Haag")).toBe("'s-gravenhage");
  });
});
