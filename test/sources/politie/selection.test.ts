/** Pure selection and helper logic of the politie source: periods, categories, OData helpers, geo math. No network. */
import { describe, expect, test } from "bun:test";
import { SOORT } from "../../fixtures/politie/tables.ts";
import { ToolInputError } from "../../../src/core/errors.ts";
import { radius } from "../../../src/sources/politie/live.ts";
import { label, matchCategories, oneCategory, periodFilter, periodGroups } from "../../../src/sources/politie/selection.ts";
import { pctChange } from "../../../src/lib/numbers.ts";
import { base, slug, splitList } from "../../../src/lib/text.ts";
import { cut, pad, splitSections, strip } from "../../../src/sources/politie/text.ts";

function months(y: number, from: number, to: number): string[] {
  const out: string[] = [];
  for (let m = from; m <= to; m++) out.push(`${y}MM${String(m).padStart(2, "0")}`);
  return out;
}

/** 2024 complete with JJ00, 2025 complete without JJ00 (as 47022NED), 2026 Jan–Mar. */
const KEYS = [...months(2024, 1, 12), "2024JJ00", ...months(2025, 1, 12), ...months(2026, 1, 3)];

function groups(spec?: string): Record<string, string[]> {
  return Object.fromEntries(periodGroups(KEYS, "T", spec));
}

describe("periodGroups", () => {
  test.each([
    ["laatste", { "2026-03": ["2026MM03"] }],
    [undefined, { "2026-03": ["2026MM03"] }],
    ["laatste:3", { "2026-01": ["2026MM01"], "2026-02": ["2026MM02"], "2026-03": ["2026MM03"] }],
    ["laatste3", { "2026-01": ["2026MM01"], "2026-02": ["2026MM02"], "2026-03": ["2026MM03"] }],
    ["2024", { "2024": ["2024JJ00"] }],
    ["2025-03", { "2025-03": ["2025MM03"] }],
    ["2025MM12", { "2025-12": ["2025MM12"] }],
    ["2025-11..2026-01", { "2025-11": ["2025MM11"], "2025-12": ["2025MM12"], "2026-01": ["2026MM01"] }],
    ["2024, 2025-01", { "2024": ["2024JJ00"], "2025-01": ["2025MM01"] }],
  ])("%s", (spec, want) => {
    expect(groups(spec)).toEqual(want);
  });

  test("a year without JJ00 sums its months; an incomplete year is labelled", () => {
    const g = groups("2024..2026");
    expect(Object.keys(g)).toEqual(["2024", "2025", "2026 (t/m maart)"]);
    expect(g["2025"]).toEqual(months(2025, 1, 12));
    expect(g["2026 (t/m maart)"]).toEqual(months(2026, 1, 3));
  });

  test.each([
    ["2023", /no data for 2023/],
    ["2026-04", /no data for 2026-04/],
    ["vorig jaar", /bad period/],
    ["2025-13x", /bad period/],
    [",", /empty period/],
  ])("%s → ToolInputError", (spec, re) => {
    let err: unknown;
    try {
      groups(spec);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ToolInputError);
    expect((err as Error).message).toMatch(re);
  });

  test("laatste on a table without months", () => {
    expect(() => periodGroups(["2024JJ00"], "T", "laatste")).toThrow(ToolInputError);
  });
});

describe("OData helpers", () => {
  test("periodFilter: only OR-ed eq, sorted and deduplicated (ranges are broken server-side)", () => {
    const f = periodFilter(["2025MM02", "2025MM01", "2025MM01", "2025JJ00"]);
    expect(f).toBe("(Perioden eq '2025JJ00' or Perioden eq '2025MM01' or Perioden eq '2025MM02')");
    expect(f).not.toMatch(/ ge | le /);
    expect(periodFilter(["2025JJ00"])).toBe("Perioden eq '2025JJ00'");
  });

  test("pad: dimension keys are fixed width", () => {
    expect(pad("RegioS", "NL01")).toBe("NL01  ");
    expect(pad("RegioS", "GM0363")).toBe("GM0363");
    expect(pad("SoortMisdrijf", "0.0.0")).toBe("0.0.0 ");
    expect(pad("WijkenEnBuurten", "WK0363AB")).toBe("WK0363AB  ");
  });

  test("labels, slugs, names", () => {
    expect(label("2025JJ00")).toBe("2025");
    expect(label("2025MM03")).toBe("2025-03");
    expect(slug("Ophelderingen (%)")).toBe("ophelderingen_pct");
    expect(slug("Reactietijd 0  tot 15 minuten")).toBe("reactietijd_0_tot_15_minuten");
    expect(slug("Reactietijd 0 tot 15 minuten, relatief")).toBe("reactietijd_0_tot_15_minuten_relatief");
    expect(base("Utrecht (gemeente)")).toBe("utrecht");
    expect(base("Hengelo (O.)")).toBe("hengelo");
    expect(base("Den Haag")).toBe("'s-gravenhage");
    expect(splitList("Utrecht (PV), Amsterdam,GM0599")).toEqual(["Utrecht (PV)", "Amsterdam", "GM0599"]);
  });

  test("strip: a tag that is never closed stays", () => {
    expect(strip("<p>a</p> b <c")).toBe("a b <c");
    expect(strip(`<p>a</p>${"<".repeat(300_000)}`)).toStartWith("a <<");
  });

  test("splitSections: before each numbered heading, after its white space", () => {
    expect(splitSections("Inhoud\n1. TOELICHTING\na\n \n\n 2. DEFINITIES EN\nb\n3. geen kop\nc")).toEqual(["Inhoud", "1. TOELICHTING\na", "2. DEFINITIES EN\nb\n3. geen kop\nc"]);
    expect(splitSections("a  \n1. KOP\n")).toEqual(["a  ", "1. KOP\n"]);
    for (const gap of ["\n", "\n ", " "]) expect(splitSections(`a${gap.repeat(100_000)}b\n1. KOP\nc`)).toHaveLength(2);
  });

  test("strip, cut, pctChange", () => {
    expect(strip("<p>Open&nbsp;7&amp;23 uur</p>\n")).toBe("Open 7&23 uur");
    expect(strip("")).toBeNull();
    expect(cut("abcdef", 4)).toBe("abc…");
    expect(cut("abc", 4)).toBe("abc");
    expect(cut("")).toBeNull();
    expect(pctChange(110, 100)).toBe(10);
    expect(pctChange(1, 3)).toBe(-66.7);
    expect(pctChange(5, 0)).toBeNull();
    expect(pctChange(null, 5)).toBeNull();
  });
});

describe("matchCategories", () => {
  const ALL = [
    { Key: "0.0.0", Title: "Totaal misdrijven" },
    { Key: "1.1.1", Title: "1.1.1 Diefstal/inbraak woning" },
    { Key: "1.1.2", Title: "1.1.2 Diefstal/inbraak box/garage/schuur" },
    { Key: "1.4.5", Title: "1.4.5 Mishandeling" },
    { Key: "1.4.6", Title: "1.4.6 Straatroof" },
    { Key: "2.5.1", Title: "2.5.1 Diefstal/inbraak bedrijven enz." },
  ];
  const keys = (spec?: string, dflt?: string) => matchCategories(ALL, spec, dflt).map((x) => x.Key);

  test.each([
    [undefined, "0.0.0", ["0.0.0"]],
    [undefined, undefined, ["0.0.0", "1.1.1", "1.1.2", "1.4.5", "1.4.6", "2.5.1"]],
    ["alle", "0.0.0", ["0.0.0", "1.1.1", "1.1.2", "1.4.5", "1.4.6", "2.5.1"]],
    ["1.1.1", "0.0.0", ["1.1.1"]],
    ["1.4", "0.0.0", ["1.4.5", "1.4.6"]],
    ["inbraak", "0.0.0", ["1.1.1", "1.1.2", "2.5.1"]],
    ["woning, straatroof, 1.1.1", "0.0.0", ["1.1.1", "1.4.6"]],
    ["STRAATRÓÓF", "0.0.0", ["1.4.6"]],
  ])("%s (default %s)", (spec, dflt, want) => {
    expect(keys(spec, dflt)).toEqual(want);
  });

  test.each([
    [undefined, "0.0.0"],
    ["", "0.0.0"],
    ["alle", "0.0.0"],
    ["ALLE", "0.0.0"],
    ["1.4.6", "1.4.6"],
    ["straatroof", "1.4.6"],
    ["woning", "1.1.1"],
  ])("oneCategory %j → %s", (spec, want) => {
    expect(oneCategory(ALL, spec, "0.0.0").Key).toBe(want);
  });
  test("oneCategory: a prefix with a group total (1.4.0) is that total", () => {
    const withGroup = [...ALL, { Key: "1.4.0", Title: "1.4.0 Geweldsmisdrijven" }];
    expect(oneCategory(withGroup, "1.4", "0.0.0").Key).toBe("1.4.0");
  });
  test.each([
    ["1.4", "1.4.5 Mishandeling, 1.4.6 Straatroof"],
    ["inbraak", "1.1.1 Diefstal/inbraak woning, 1.1.2 Diefstal/inbraak box/garage/schuur, 2.5.1 Diefstal/inbraak bedrijven enz."],
    ["1.1.1,1.4.6", "1.1.1 Diefstal/inbraak woning, 1.4.6 Straatroof"],
  ])("oneCategory %j: several types are refused with the candidates", (spec, candidates) => {
    try {
      oneCategory(ALL, spec, "0.0.0");
      throw new Error("expected a ToolInputError");
    } catch (e) {
      expect(e).toBeInstanceOf(ToolInputError);
      expect((e as ToolInputError).hint).toContain(candidates);
    }
  });

  test("unknown category → ToolInputError pointing at politie_crime_types", () => {
    expect(() => keys("ruimtevaart")).toThrow(ToolInputError);
    try {
      keys("ruimtevaart");
    } catch (e) {
      expect((e as ToolInputError).hint).toContain("politie_crime_types");
    }
  });
});

describe("matchCategories: compounds and nearest titles", () => {
  const REAL = SOORT.map((x) => ({ Key: x.id, Title: x.title }));
  const AMBIGUOUS = [
    { Key: "1.1.1", Title: "1.1.1 Diefstal/inbraak woning" },
    { Key: "1.1.2", Title: "1.1.2 Diefstal/inbraak box/garage/schuur" },
  ];

  test.each([
    ["woninginbraak", ["1.1.1"]],
    ["inbraakwoning", ["1.1.1"]],
    ["Woning-inbraak", ["1.1.1"]],
    ["diefstal woning", ["1.1.1"]],
    ["fietsendiefstal", ["1.2.3"]],
    ["fietsendiefstal, straatroof", ["1.2.3", "1.4.6"]],
  ])("compound %j", (spec, want) => {
    expect(matchCategories(REAL, spec, "0.0.0").map((x) => x.Key)).toEqual(want);
  });

  test.each([
    ["a rule that matched first wins", "inbraak", ["1.1.1", "1.1.2"]],
  ])("%s", (_, spec, want) => {
    expect(matchCategories(AMBIGUOUS, spec).map((x) => x.Key)).toEqual(want);
  });

  test.each([
    ["two titles fit the compound", AMBIGUOUS, "diefstalinbraak"],
    ["a leftover that is no title word", REAL, "woninginbraakx"],
    ["one word only", REAL, "inbraakx"],
  ])("%s: error", (_, items, spec) => {
    expect(() => matchCategories(items, spec)).toThrow(ToolInputError);
  });

  test.each([
    ["mishandelingen", "1.4.5 Mishandeling"],
    ["staatroof", "1.4.6 Straatroof"],
    ["woningbraak", "1.1.1 Diefstal/inbraak woning"],
  ])("no match for %j names the nearest titles", (spec, nearest) => {
    try {
      matchCategories(REAL, spec);
      throw new Error("expected a ToolInputError");
    } catch (e) {
      expect(e).toBeInstanceOf(ToolInputError);
      const hint = (e as ToolInputError).hint ?? "";
      expect(hint).toContain(`Nearest: ${nearest}`);
      expect(hint).toContain("politie_crime_types");
    }
  });

  describe("word rule: every spec word starts a title word", () => {
    const WITH_MOTOR = [
      ...REAL,
      { Key: "1.2.1", Title: "1.2.1 Diefstal uit/vanaf motorvoertuigen" },
      { Key: "1.2.2", Title: "1.2.2 Diefstal van motorvoertuigen" },
    ];

    test.each([
      ["diefstal uit motorvoertuig", ["1.2.1"]],
      ["uit of vanaf motorvoertuig", ["1.2.1"]],
      ["diefstal uit of vanaf motorvoertuigen", ["1.2.1"]],
      ["Motorvoertuigen vanaf", ["1.2.1"]],
    ])("%j", (spec, want) => {
      expect(matchCategories(WITH_MOTOR, spec).map((x) => x.Key)).toEqual(want);
    });

    test("a title substring still returns several (unchanged)", () => {
      expect(matchCategories(WITH_MOTOR, "diefstal").length).toBeGreaterThan(1);
    });

    test("words that fit two titles fall through to the error", () => {
      expect(() => matchCategories(WITH_MOTOR, "diefstal motorvoertuig")).toThrow(ToolInputError);
    });

    test("a spec of only short words is no match", () => {
      expect(() => matchCategories(WITH_MOTOR, "of en")).toThrow(ToolInputError);
    });
  });

  test("nothing near: only the existing hint", () => {
    try {
      matchCategories(REAL, "ruimtevaart");
    } catch (e) {
      expect((e as ToolInputError).hint).not.toContain("Nearest");
    }
  });
});

describe("api.politie.nl + geo helpers", () => {
  test("radius snaps up to an allowed value (others are silently ignored by the API)", () => {
    expect(radius(1)).toBe("2.0");
    expect(radius(0.3)).toBe("0.5");
    expect(radius(10)).toBe("10.0");
    expect(radius(50)).toBe("25.0");
    expect(radius(undefined)).toBe("5.0");
  });

});
