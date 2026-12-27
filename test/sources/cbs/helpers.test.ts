/** Pure helpers of the cbs source: grouping, candidate selection, raw requests, ranking, region matching, merges. */
import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../../src/core/errors.ts";
import { searchTerms } from "../../../src/sources/cbs/catalog.ts";
import { ageStats, bandShares, pyramidSpec, rankBands, sexSel } from "../../../src/sources/cbs/demography.ts";
import { descriptionText, rawPage, rawRequest, rawUrl } from "../../../src/sources/cbs/explore.ts";
import { measureOf, v3Properties, type V3DataProperty } from "../../../src/sources/cbs/meta.ts";
import { pushTo } from "../../../src/lib/multimap.ts";
import { mergeColumns } from "../../../src/sources/cbs/neighbourhood.ts";
import { rankRows } from "../../../src/sources/cbs/query.ts";
import { descendantPrefix, isRegionMatch, regionQuery } from "../../../src/sources/cbs/regions.ts";
import { childGroups, descendants, levelPrefix, preferCurrent } from "../../../src/sources/cbs/select.ts";
import type { Code, Group, Result, Row } from "../../../src/sources/cbs/types.ts";
import { addNote, codeOf, rankOn, withoutKeys } from "../../../src/sources/cbs/util.ts";

describe("pushTo", () => {
  test("groups values per key in insertion order", () => {
    const m = new Map<string, number[]>();
    pushTo(m, "a", 1);
    pushTo(m, "b", 2);
    pushTo(m, "a", 3);
    expect([...m]).toEqual([
      ["a", [1, 3]],
      ["b", [2]],
    ]);
  });
});

describe("group hierarchy", () => {
  const groups: Group[] = [
    { id: "A", title: "a", parent: null },
    { id: "B", title: "b", parent: "A" },
    { id: "C", title: "c", parent: "B" },
    { id: "D", title: "d", parent: "A" },
    { id: "X", title: "x", parent: "Y" },
    { id: "Y", title: "y", parent: "X" },
  ];
  const children = childGroups(groups);
  test("children per parent", () => {
    expect(Object.fromEntries(children)).toEqual({ A: ["B", "D"], B: ["C"], Y: ["X"], X: ["Y"] });
  });
  test.each([
    ["A", ["A", "B", "C", "D"]],
    ["B", ["B", "C"]],
    ["D", ["D"]],
    ["X", ["X", "Y"]], // a cycle ends
    ["nope", ["nope"]],
  ])("descendants of %s", (root, want) => {
    expect([...descendants(children, root)].sort()).toEqual(want);
  });
});

describe("preferCurrent", () => {
  const cur = (id: string): Code => ({ id, title: id });
  const old = (id: string): Code => ({ id, title: id, opgeheven: true });
  test.each([
    ["none", [], []],
    ["one abolished stays (history)", [old("a")], ["a"]],
    ["current over abolished", [cur("a"), old("b"), cur("c")], ["a", "c"]],
    ["only abolished: all stay", [old("a"), old("b")], ["a", "b"]],
    ["only current: all stay", [cur("a"), cur("b")], ["a", "b"]],
  ])("%s", (_name, cands, want) => {
    expect(preferCurrent(cands).map((c) => c.id)).toEqual(want);
  });
});

describe("searchTerms", () => {
  test("plural stem and synonyms per word, alternatives of 3+ characters", () => {
    expect(searchTerms("Gemeenten").map((alts) => alts.map((t) => t.alt))).toEqual([["gemeenten", "gemeent", "regio", "gemeente"]]);
    expect(searchTerms("de bevolking, 65").map((alts) => alts.map((t) => t.alt))).toEqual([[], ["bevolking"], []]);
    expect(searchTerms("Woningen").map((alts) => alts.map((t) => t.alt))).toEqual([["woningen", "woning"]]);
  });
  test("word-start pattern", () => {
    const [t] = searchTerms("inwoners")[0] ?? [];
    expect(t?.wordStart.test("aantal inwoners")).toBe(true);
    expect(t?.wordStart.test("aantalinwoners")).toBe(false);
  });
});

// Object.prototype names in user input are plain words, not table entries (they crashed or returned functions)
describe("lookup tables ignore Object.prototype names", () => {
  const PROTO = ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"];
  test.each(PROTO)("searchTerms (synonyms): %s", (w) => {
    expect(searchTerms(w).map((alts) => alts.map((t) => t.alt))).toEqual([[w.toLowerCase()]]);
  });
  test.each(PROTO)("levelPrefix (geo levels): %s", (w) => {
    expect(levelPrefix(w)).toBeUndefined();
  });
  test.each(PROTO)("sexSel (geslacht): %s passes through as codes", (w) => {
    expect(sexSel(w)).toBe(w);
  });
  test("the tables still answer", () => {
    expect(levelPrefix("Gemeenten")).toBe("GM");
    expect(sexSel("vrouwen")).toBe("4000");
  });
});

describe("raw requests", () => {
  test.each([
    ["CBS/03759ned/Observations", "https://datasets.cbs.nl/odata/v1/CBS/03759ned/Observations"],
    ["/CBS/x", "https://datasets.cbs.nl/odata/v1/CBS/x"],
    ["  https://opendata.cbs.nl/ODataApi/OData/37296ned/TypedDataSet  ", "https://opendata.cbs.nl/ODataApi/OData/37296ned/TypedDataSet"],
    ["HTTPS://dataderden.cbs.nl/x", "https://dataderden.cbs.nl/x"],
  ])("rawUrl %s", (path, want) => {
    expect(rawUrl(path).href).toBe(want);
  });
  test.each([
    ["http://datasets.cbs.nl/odata/v1/CBS/x", /only CBS OData hosts/],
    ["https://example.com/x", /only CBS OData hosts/],
    ["https://[bad", /not a valid path or URL/],
    ["CBS/03759ned/Observations%ZZ", /malformed %-escape/],
  ])("rawUrl refuses %s", (path, err) => {
    expect(() => rawUrl(path)).toThrow(ToolInputError);
    expect(() => rawUrl(path)).toThrow(err);
  });

  const V4 = "https://datasets.cbs.nl/odata/v1/CBS/03759ned";
  const V3 = "https://opendata.cbs.nl/ODataApi/OData/37296ned";
  // [url, pairs, limit, request url, our $top, rows shown, our $count, caller's $skip]
  test.each<[string, [string, string][], number, string, boolean, number, boolean, number]>([
    // a filtered v4 Observations query gets $count=true (before our $top)
    [`${V4}/Observations`, [["$filter", "Measure eq 'M1'"]], 10, `${V4}/Observations?$filter=Measure%20eq%20'M1'&$count=true&$top=11`, true, 10, true, 0],
    [`${V4}/Observations`, [["$top", "5"], ["$filter", "a eq 1"]], 10, `${V4}/Observations?$top=5&$filter=a%20eq%201&$count=true`, false, 10, true, 0],
    [`${V4}/Observations?$FILTER=a%20eq%201`, [], 10, `${V4}/Observations?$FILTER=a%20eq%201&$count=true&$top=11`, true, 10, true, 0],
    // no filter: the count is the table size and costs seconds
    [`${V4}/Observations`, [], 10, `${V4}/Observations?$top=11`, true, 10, false, 0],
    [`${V4}/Observations`, [["$top", "5"]], 10, `${V4}/Observations?$top=5`, false, 10, false, 0],
    [`${V4}/Observations?$TOP=5`, [], 10, `${V4}/Observations?$TOP=5`, false, 10, false, 0],
    // the caller's own $count (any case, any value) is left alone
    [`${V4}/Observations`, [["$filter", "a eq 1"], ["$count", "true"]], 10, `${V4}/Observations?$filter=a%20eq%201&$count=true&$top=11`, true, 10, false, 0],
    [`${V4}/Observations?$COUNT=false`, [["$filter", "a eq 1"]], 10, `${V4}/Observations?$COUNT=false&$filter=a%20eq%201&$top=11`, true, 10, false, 0],
    // other paths: code lists, Dimensions, entities, documents, the root
    [`${V4}/RegioSCodes`, [["$filter", "a eq 1"]], 10, `${V4}/RegioSCodes?$filter=a%20eq%201&$top=11`, true, 10, false, 0],
    [`${V4}/Dimensions`, [["$filter", "a eq 1"]], 10, `${V4}/Dimensions?$filter=a%20eq%201&$top=11`, true, 10, false, 0],
    [`${V4}/Properties`, [["$filter", "a eq 1"]], 10, `${V4}/Properties?$filter=a%20eq%201`, false, 10, false, 0],
    [`${V4}/Observations/$count`, [["$filter", "a eq 1"]], 10, `${V4}/Observations/$count?$filter=a%20eq%201`, false, 10, false, 0],
    [`${V4}/$metadata`, [], 10, `${V4}/$metadata`, false, 10, false, 0],
    [`${V4}/Observations(1)`, [], 10, `${V4}/Observations(1)`, false, 10, false, 0],
    [V4, [["$filter", "a eq 1"]], 500, `${V4}?$filter=a%20eq%201&$top=501`, true, 500, false, 0],
    [V4, [], 500, `${V4}?$top=501`, true, 500, false, 0], // the service root ignores $top
    // the caller's $skip (own pair or in the URL) is what the next page starts after
    [`${V4}/Observations`, [["$filter", "a eq 1"], ["$skip", "500"]], 100, `${V4}/Observations?$filter=a%20eq%201&$skip=500&$count=true&$top=101`, true, 100, true, 500],
    [`${V4}/Observations?$skip=20`, [], 10, `${V4}/Observations?$skip=20&$top=11`, true, 10, false, 20],
  ])("rawRequest v4 %s %j limit %d", (url, pairs, limit, want, added, shown, counted, skip) => {
    const filtered = /\$filter=/i.test(want);
    expect(rawRequest(new URL(url), pairs, limit)).toEqual({ url: want, added, limit: shown, counted, v3: false, filtered, skip });
  });

  // v3 hosts ignore $inlinecount: never a count option, whatever the path or filter
  // [url, pairs, limit, request url, our $top, rows shown, caller's $skip]
  test.each<[string, [string, string][], number, string, boolean, number, number]>([
    // v3 ODataApi cap: $top at the cap, one row fewer shown, so a full page still flags a cut
    [`${V3}/TypedDataSet`, [], 20_000, `${V3}/TypedDataSet?$format=json&$top=10000`, true, 9_999, 0],
    [`${V3}/TypedDataSet`, [], 10_000, `${V3}/TypedDataSet?$format=json&$top=10000`, true, 9_999, 0],
    [`${V3}/TypedDataSet`, [["$top", "10000"]], 10_000, `${V3}/TypedDataSet?$top=10000&$format=json`, false, 10_000, 0],
    [`${V3}/TypedDataSet?$format=json&$select=a`, [], 500, `${V3}/TypedDataSet?$format=json&$select=a&$top=501`, true, 500, 0],
    [`${V3}/TableInfos`, [["$format", "atom"]], 500, `${V3}/TableInfos?$format=atom&$top=501`, true, 500, 0],
    [`${V3}/Observations`, [["$filter", "a eq 1"]], 500, `${V3}/Observations?$filter=a%20eq%201&$format=json&$top=501`, true, 500, 0],
    ["https://dataderden.cbs.nl/ODataFeed/OData/47013NED/Observations", [["$filter", "a eq 1"], ["$skip", "30"]], 500, "https://dataderden.cbs.nl/ODataFeed/OData/47013NED/Observations?$filter=a%20eq%201&$skip=30&$format=json&$top=501", true, 500, 30],
  ])("rawRequest v3 %s %j limit %d", (url, pairs, limit, want, added, shown, skip) => {
    const filtered = /\$filter=/i.test(want);
    expect(rawRequest(new URL(url), pairs, limit)).toEqual({ url: want, added, limit: shown, counted: false, v3: true, filtered, skip });
  });

  const OURS = { added: true, counted: false, v3: false, filtered: false, skip: 0 };
  test.each<[string, Parameters<typeof rawPage>[0], number, Partial<Parameters<typeof rawPage>[1]>, Record<string, unknown>]>([
    [
      "cut by our $top, v4, no count",
      { value: [1, 2, 3] },
      2,
      {},
      { aantal: 2, rijen: [1, 2], afgekapt: true, let: "first 2 rows, no count without $filter: narrow with $filter/$select, or page with $skip=2 and a fixed $orderby (table size: rijen in cbs_table_info)" },
    ],
    [
      "cut by our $top, v4, filtered but no count (code list, or the caller's $count=false)",
      { value: [1, 2, 3] },
      2,
      { filtered: true },
      { aantal: 2, rijen: [1, 2], afgekapt: true, let: "first 2 rows, no count: narrow with $filter/$select, or page with $skip=2 and a fixed $orderby" },
    ],
    [
      "cut by our $top with our count: totaal and the page note",
      { value: [1, 2, 3], "@odata.count": 30 },
      2,
      { counted: true, skip: 500 },
      { aantal: 2, rijen: [1, 2], afgekapt: true, totaal: 30, let: "first 2 of 30 rows: page with $skip=502 in params and a fixed $orderby (Id on Observations), or narrow with $filter/$select (or use cbs_query)" },
    ],
    ["our count on an uncut result: no totaal, today's shape", { value: [1], "@odata.count": 1 }, 5, { counted: true }, { aantal: 1, rijen: [1] }],
    ["the caller's own count on an uncut result: totaal shown", { value: [1], "@odata.count": 1 }, 5, {}, { aantal: 1, rijen: [1], totaal: 1 }],
    [
      "cut on a v3 host: no totaal, the host-gives-no-count note",
      { value: [1, 2, 3] },
      2,
      { v3: true, skip: 10 },
      { aantal: 2, rijen: [1, 2], afgekapt: true, let: "first 2 rows, the host gives no count: narrow with $filter/$select, or page with $skip=12 on the /ODataFeed/ URL (or use cbs_query)" },
    ],
    [
      "cut, the caller's own paging",
      { value: [1, 2, 3], "@odata.count": 30, "@odata.nextLink": "n" },
      2,
      { added: false },
      { aantal: 2, rijen: [1, 2], afgekapt: true, totaal: 30, volgende: "n", let: "showing 2 of 3 rows (30 in all); add $top/$filter/$select, or use cbs_query" },
    ],
    [
      "cut, the caller's own $top, no count",
      { value: [1, 2, 3] },
      2,
      { added: false },
      { aantal: 2, rijen: [1, 2], afgekapt: true, let: "showing 2 of 3 rows; add $top/$filter/$select, or use cbs_query" },
    ],
    ["our $top: its next link is not passed on", { value: [1], "odata.nextLink": "n" }, 5, {}, { aantal: 1, rijen: [1] }],
    ["v3 next link", { value: [1], "odata.nextLink": "n" }, 5, { added: false, v3: true }, { aantal: 1, rijen: [1], volgende: "n" }],
  ])("rawPage: %s", (_name, page, limit, o, want) => {
    expect(rawPage(page, { ...OURS, ...o, url: "u", limit })).toEqual({ url: "u", ...want } as never);
  });
});

describe("rankRows (client-side top for v3)", () => {
  const rows: Row[] = [{ a: 3 }, { a: null }, { a: 1 }, { a: "x" }, { a: 2 }];
  test.each([
    [{ n: 2, desc: true }, [3, 2]],
    [{ n: 2, desc: false }, [1, 2]],
    [{ n: 10, desc: true }, [3, 2, 1]],
  ])("%j", (top, want) => {
    expect(rankRows(rows, "a", top).map((r) => r.a)).toEqual(want);
  });
});

describe("region matching", () => {
  test("query: upper-case code, base name, region types from the suffix", () => {
    expect(regionQuery(" Utrecht (VR) ")).toEqual({ up: "UTRECHT (VR)", n: "utrecht", types: ["veiligheidsregio"] });
    expect(regionQuery("VR13")).toEqual({ up: "VR13", n: "vr13", types: undefined });
  });
  test.each<[string, string, Record<string, string | number | null>, boolean]>([
    ["Utrecht (VR)", "provincies", { code: "PV26", naam: "Utrecht" }, false],
    ["Utrecht (VR)", "veiligheidsregio_s", { code: "VR09", naam: "Utrecht" }, true],
    ["Utrecht (PV)", "provincies", { code: "PV26", naam: "Utrecht" }, true],
    ["Utrecht", "provincies", { code: "PV26", naam: "Utrecht" }, true],
    ["VR13", "veiligheidsregio_s", { code: "VR13", naam: "Amsterdam-Amstelland" }, true],
    ["GGD Regio Utrecht", "ggd_regio_s", { code: "GG2514", naam: "GGD Regio Utrecht" }, true],
    ["GGD Regio Utrecht", "ggd_regio_s", { code: "GG2514", naam: 3 }, false],
    ["Midden-Nederland (RE)", "regionale_eenheden", { code: "RE09", naam: "Midden-Nederland" }, true],
  ])("%s in %s %j → %s", (naam, k, v, want) => {
    expect(isRegionMatch(regionQuery(naam), k, v)).toBe(want);
  });
  test.each([
    ["WK", "GM0344", "WK0344*"],
    ["BU", "GM0344", "BU0344*"],
    ["BU", "WK034401", "BU034401*"],
    ["WK", "WK034401", undefined],
    ["GM", "PV26", undefined],
    ["GM", "GM0344", undefined],
  ])("descendantPrefix %s within %s", (lvl, parent, want) => {
    expect(descendantPrefix(lvl, parent)).toBe(want);
  });
});

describe("population helpers", () => {
  test.each([
    [50, "0-49,50-99,100+"],
    [30, "0-29,30-59,60-89,90-99,100+"],
    [200, "0-99,100+"],
  ])("pyramidSpec(%d)", (step, want) => {
    expect(pyramidSpec(step)).toBe(want);
  });
  test("pyramidSpec(5): 20 bands of 5 years and 100+", () => {
    const spec = pyramidSpec(5).split(",");
    expect(spec.length).toBe(21);
    expect([spec[0], spec[19], spec[20]]).toEqual(["0-4", "95-99", "100+"]);
  });

  const bands = [
    { label: "0-0", ids: ["a0"] },
    { label: "1+", ids: ["a1"] },
  ];
  const single: Row[] = [
    { RegioS: "NL01", Leeftijd: "10000", Leeftijd_titel: "Totaal", v: 100 },
    { RegioS: "NL01", Leeftijd: "a0", Leeftijd_titel: "0 jaar", v: 30 },
    { RegioS: "NL01", Leeftijd: "a1", Leeftijd_titel: "1 jaar", v: 70 },
    { RegioS: "PV26", Leeftijd: "a0", Leeftijd_titel: "0 jaar", v: 5 },
  ];
  test("bandShares: bands summed per region with pct of the region's total (null without a total)", () => {
    expect(bandShares(single, "v", bands)).toEqual([
      { RegioS: "NL01", leeftijd: "0-0", v: 30, pct: 30 },
      { RegioS: "NL01", leeftijd: "1+", v: 70, pct: 70 },
      { RegioS: "PV26", leeftijd: "0-0", v: 5, pct: null },
    ]);
  });
  test("bandShares: a group with only the open class names its period even when CBS sends no rows for the split band", () => {
    // as 03759ned for 2014: no rows at all for single years 95..104 and 105+, only "95 jaar of ouder"
    const rows: Row[] = [
      { Perioden: "2014JJ00", Perioden_titel: "2014", Leeftijd: "10000", v: 100 },
      { Perioden: "2014JJ00", Perioden_titel: "2014", Leeftijd: "a94", v: 90 },
      { Perioden: "2014JJ00", Perioden_titel: "2014", Leeftijd: "p95", v: 10 },
    ];
    const open = { id: "p95", lo: 95, high: new Set(["a95", "a105"]) };
    const used = new Set<string>();
    const out = bandShares(rows, "v", [{ label: "90-99", ids: ["a94", "a95"], lo: 90, hi: 99 }, { label: "100+", ids: ["a105"], lo: 100, hi: Infinity }], open, used);
    expect(out.map((x) => [x.leeftijd, x.v])).toEqual([["90-99", null]]);
    expect([...used]).toEqual(["2014"]);
    // only the 100+ band: no band row is touched, the period is still named
    const used100 = new Set<string>();
    expect(bandShares(rows, "v", [{ label: "100+", ids: ["a105"], lo: 100, hi: Infinity }], open, used100)).toEqual([]);
    expect([...used100]).toEqual(["2014"]);
  });
  const banded: Row[] = [
    { v: 30, pct: 30 },
    { v: 70, pct: 70 },
    { v: 5, pct: null },
  ];
  test.each([
    ["no top/sortBy: as is", {}, [30, 70, 5]],
    ["sortBy pct, highest first, rows without pct dropped", { sortBy: "pct" as const }, [70, 30]],
    ["top on the count", { top: 1 }, [70]],
    ["ascending on the count", { sortBy: "value" as const, ascending: true }, [5, 30, 70]],
    ["top 2 lowest pct", { top: 2, sortBy: "pct" as const, ascending: true }, [30, 70]],
  ])("rankBands: %s", (_name, o, want) => {
    expect(rankBands([...banded], "v", o).map((r) => r.v)).toEqual(want);
  });
});

describe("ageStats (mean and median age from single years)", () => {
  // single years 0..2 and 3..5 (5 = an open class "5 jaar of ouder"), plus an older open class "3 jaar of ouder"
  const codes = {
    single: new Map([
      ["a0", 0],
      ["a1", 1],
      ["a2", 2],
      ["a3", 3],
      ["a4", 4],
    ]),
    open: new Map([
      ["o5", 5],
      ["o3", 3],
    ]),
  };
  function rows(region: string, counts: Record<string, number | null>): Row[] {
    const out: Row[] = Object.entries(counts).map(([id, v]) => ({ RegioS: region, Leeftijd: id, v }));
    return out;
  }
  function stats(rs: Row[], tol = 0) {
    return ageStats(rs, "v", codes, tol);
  }
  test("weighted mean counts single year a as a + 0.5; median interpolated within the year that reaches 50 %", () => {
    // 10 × 0.5 + 30 × 1.5 + 10 × 2.5 = 75 over 50 people = 1.5; half (25) is reached in age 1: 1 + (25 - 10) / 30 = 1.5
    const r = stats(rows("NL01", { "10000": 50, a0: 10, a1: 30, a2: 10, a3: 0, a4: 0, o5: 0 }));
    expect(r.rows).toEqual([{ RegioS: "NL01", v: 50, gemiddeldeLeeftijd: 1.5, mediaanLeeftijd: 1.5 }]);
    expect(r.openUsed.size).toBe(0);
  });
  test("the top open class (105+ in 03759ned) counts as its age + 0.5", () => {
    // (1 × 0.5 + 1 × 5.5) / 2 = 3
    expect(stats(rows("GM1", { "10000": 2, a0: 1, o5: 1 })).rows[0]?.gemiddeldeLeeftijd).toBe(3);
  });
  test("years without the high single years (1988-2014: 95+ only) use the lower open class at its age + 2.5", () => {
    // singles 3..4 and 5+ missing; o3 holds them: (2 × 0.5 + 2 × 5.5) / 4 = 3
    const r = stats(rows("NL01", { "10000": 4, a0: 2, a3: null, a4: null, o5: null, o3: 2 }).map((x) => ({ ...x, Perioden: "1988JJ00", Perioden_titel: "1988" })));
    expect(r.rows.map((x) => [x.v, x.gemiddeldeLeeftijd])).toEqual([[4, 3]]);
    expect([...(r.openUsed.get(3) ?? [])]).toEqual(["1988"]);
  });
  test("the overlapping open class is not added on top of the single years", () => {
    const r = stats(rows("A", { "10000": 2, a0: 1, a3: 1, o3: 1, o5: 0 }));
    expect(r.rows[0]?.gemiddeldeLeeftijd).toBe(2);
    expect(r.openUsed.size).toBe(0);
  });
  test("counts that don't add up to the total (a missing or dropped age) give null, the total stays", () => {
    const r = stats([...rows("A", { "10000": 9, a0: 5, a1: null, o5: 0 }), ...rows("B", { "10000": 9, a0: 5 }), ...rows("C", { a0: 1 }), ...rows("D", { "10000": 0, a0: 0 })]);
    expect(r.rows.map((x) => [x.RegioS, x.v, x.gemiddeldeLeeftijd, x.mediaanLeeftijd])).toEqual([
      ["A", 9, null, null],
      ["B", 9, null, null],
      ["C", null, null, null],
      ["D", 0, null, null],
    ]);
  });
  test("a measure with decimals reconciles within the tolerance", () => {
    expect(stats(rows("A", { "10000": 2, a0: 0.6, a1: 1.6 }), 1).rows[0]?.gemiddeldeLeeftijd).toBe(1.2);
  });
  test("men and women stay apart (grouped by every dimension except Leeftijd)", () => {
    const r = stats([
      { Geslacht: "3000", Leeftijd: "10000", v: 1 },
      { Geslacht: "3000", Leeftijd: "a0", v: 1 },
      { Geslacht: "4000", Leeftijd: "10000", v: 1 },
      { Geslacht: "4000", Leeftijd: "a2", v: 1 },
    ]);
    expect(r.rows.map((x) => [x.Geslacht, x.gemiddeldeLeeftijd])).toEqual([
      ["3000", 0.5],
      ["4000", 2.5],
    ]);
  });
});

function result(rijen: Row[], kolommen: Result["kolommen"], vast: Record<string, string> = {}): Result {
  return { tabel: "t", titel: "t", bron: "b", api: "v4", vast, kolommen, rijen };
}

describe("mergeColumns (older Kerncijfers table)", () => {
  test("by area code, only empty cells, every row gets every column, columns labelled with the year", () => {
    const r = result(
      [
        { W: "WK1", a: 1, b: null },
        { W: "WK2", a: 2, b: 4 },
        { W: "WK3", a: 3, b: null },
      ],
      { a: { id: "A", titel: "A" }, b: { id: "B", titel: "B" } },
    );
    const r2 = result(
      [
        { W: "WK1", b: 10, c: 7 },
        { W: "WK2", b: 20, c: 8 },
      ],
      { b: { id: "B", titel: "B" }, c: { id: "C", titel: "C" } },
    );
    mergeColumns(r, r2, { geoId: "W", fixed: undefined, gid: "W", first: "WK1" }, "2025");
    expect(r.rijen).toEqual([
      { W: "WK1", a: 1, b: 10, c: 7 },
      { W: "WK2", a: 2, b: 4, c: 8 },
      { W: "WK3", a: 3, b: null, c: null }, // unknown in the older indeling
    ]);
    expect(r.kolommen).toEqual({ a: { id: "A", titel: "A" }, b: { id: "B", titel: "B", jaar: "2025" }, c: { id: "C", titel: "C", jaar: "2025" } });
  });
  test("one fixed area on both sides", () => {
    const r = result([{ a: 1 }], { a: { id: "A", titel: "A" } }, { W: "Jordaan (WK1)" });
    const r2 = result([{ c: 7 }], { c: { id: "C", titel: "C" } });
    mergeColumns(r, r2, { geoId: "W", fixed: "WK1", gid: "W", first: "WK1" }, "2024");
    expect(r.rijen).toEqual([{ a: 1, c: 7 }]);
  });
});

describe("metadata helpers", () => {
  test("measureOf: trimmed title, absent and null fields left out", () => {
    expect(measureOf({ id: "M1", title: " Titel ", group: undefined, unit: null, decimals: 0, type: undefined })).toEqual({ id: "M1", title: "Titel", decimals: 0 });
    expect(measureOf({ id: "M2", title: "T", group: "G › H", unit: "aantal", decimals: 1, type: "Double" })).toEqual({
      id: "M2",
      title: "T",
      group: "G › H",
      unit: "aantal",
      decimals: 1,
      type: "Double",
    });
  });
  test("v3Properties: dimensions (GeoDetail normalized) and topics with their group path", () => {
    const props: V3DataProperty[] = [
      { ID: 1, Type: "TopicGroup", Key: "", Title: " Bevolking " },
      { ID: 2, ParentID: 1, Type: "TopicGroup", Key: "", Title: "Leeftijd" },
      { ID: 3, Type: "Dimension", Key: "Geslacht", Title: "Geslacht" },
      { ID: 4, Type: "GeoDetail", Key: "WijkenEnBuurten", Title: "Wijken", MapYear: "2025" },
      { ID: 5, Type: "TimeDimension", Key: "Perioden", Title: "Perioden" },
      { ID: 6, ParentID: 2, Type: "Topic", Key: "K0", Title: " 0 tot 15 jaar ", Unit: "aantal", Decimals: 0, Datatype: "Long" },
      { ID: 7, Type: "Topic", Key: "Tot", Title: "Totaal", Unit: null },
    ];
    expect(v3Properties(props)).toEqual({
      dims: [
        { id: "Geslacht", title: "Geslacht", kind: "Dimension", mapYear: null },
        { id: "WijkenEnBuurten", title: "Wijken", kind: "GeoDetailDimension", mapYear: "2025" },
        { id: "Perioden", title: "Perioden", kind: "TimeDimension", mapYear: null },
      ],
      topics: [
        { id: "K0", title: "0 tot 15 jaar", group: "Bevolking › Leeftijd", unit: "aantal", decimals: 0, type: "Long" },
        { id: "Tot", title: "Totaal" },
      ],
    });
  });
});

describe("addNote", () => {
  test.each([
    [{}, "a", "a"],
    [{ let: "x" }, "a", "x; a"],
  ])("%j + %s", (r, note, want) => {
    const out: { let?: string } = { ...r };
    addNote(out, note);
    expect(out.let).toBe(want);
  });
});

describe("valued / withoutKeys / codeOf", () => {
  test("rankOn with valued drops rows without a number, and still counts them", () => {
    const rows: Row[] = [{ a: 1 }, { a: null }, { a: 3 }, { a: "x" }];
    expect(rankOn(rows, "a", { valued: true })).toEqual({ rows: [{ a: 3 }, { a: 1 }], missing: 2 });
    expect(rankOn(rows, "a", {}).rows).toHaveLength(4);
  });
  test("withoutKeys: the rest and a key over the other values, after the lead", () => {
    const r: Row = { geo: "GM1", p: "2020", v: 5 };
    expect(withoutKeys(r, new Set(["geo", "v"]))).toEqual({ rest: { p: "2020" }, key: JSON.stringify(["2020"]) });
    expect(withoutKeys(r, new Set(["geo"]), ["VR01"])).toEqual({ rest: { p: "2020", v: 5 }, key: JSON.stringify(["VR01", "2020", 5]) });
  });
  test("codeOf: the column, else the code fixed in vast", () => {
    expect(codeOf({ g: "GM1" }, "g", {})).toBe("GM1");
    expect(codeOf({}, "g", { g: "Amsterdam (GM0363)" })).toBe("GM0363");
    expect(codeOf({}, undefined, {})).toBeUndefined();
  });
});

describe("descriptionText", () => {
  test.each([
    ['a <a href="https://x.nl/y">link</a>.', "a link (https://x.nl/y)."],
    ["<a class='c' href='u' target='_blank'>t</a>", "t (u)"],
    ['<a data-href="v" href="u">t</a> <a href="u" data-href="v">t</a>', "t (u) t (v)"],
    ['<a name="top">t</a> <a href="u"><b>t</b></a>', "t t"],
    ["<a href=u>t</a>", "t"],
    ['<a href="u?q=a>b" title="x">t</a> <a>t</a>', "t (u?q=a>b) t"],
    ["<p>1 &lt; 2 &amp;&nbsp;3</p>\r\n", "1 < 2 & 3\n"],
    ["a <b>b</b> <i", "a b <i"],
  ])("%j → %j", (html, want) => {
    expect(descriptionText(html)).toBe(want);
  });
  test("a large text with tags that are never closed", () => {
    for (const open of ['<a href="', '<a href="u">', "<a ", "<"]) expect(descriptionText(`begin <b>b</b> ${open.repeat(100_000)}`)).toStartWith("begin b ");
    expect(descriptionText(`<a ${'href="'.repeat(100_001)}>t</a>`)).toBe("t (href=)");
  });
});
