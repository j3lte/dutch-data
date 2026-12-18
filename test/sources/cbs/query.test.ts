import { describe, expect, test } from "bun:test";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { searchCatalog, v4Lags } from "../../../src/sources/cbs/catalog.ts";
import { addShare, ageBands, sumBands, type Band } from "../../../src/sources/cbs/demography.ts";
import { V4_PAGE } from "../../../src/sources/cbs/http.ts";
import { measureKeys } from "../../../src/sources/cbs/meta.ts";
import { compile, dimFilter, pivot } from "../../../src/sources/cbs/query.ts";
import type { CatEntry, CodeList, Dim, Query, Result } from "../../../src/sources/cbs/types.ts";

const geoDim: Dim = { id: "RegioS", title: "Regio's", kind: "GeoDimension" };

describe("query compilation", () => {
  const v4 = { backend: "v4" } as const;
  const v3 = { backend: "v3" } as const;
  test("v4 uses in(), v3 pads and ORs eq (ranges/in unsupported there)", () => {
    expect(dimFilter(v4, geoDim, { codes: ["GM0344", "GM0307"] })).toBe("RegioS in ('GM0344','GM0307')");
    expect(dimFilter(v4, geoDim, { codes: ["NL01"] })).toBe("RegioS eq 'NL01'");
    expect(dimFilter(v3, geoDim, { codes: ["NL01", "GM0344"] }, 6)).toBe("(RegioS eq 'NL01  ' or RegioS eq 'GM0344')");
    expect(dimFilter(v4, geoDim, { prefix: ["GM"], codes: ["NL01"] })).toBe("(RegioS eq 'NL01' or startswith(RegioS,'GM'))");
    expect(dimFilter(v4, geoDim, { codes: ["'s-Hertogenbosch"] })).toBe("RegioS eq '''s-Hertogenbosch'");
    expect(dimFilter(v4, geoDim, {})).toBeUndefined();
  });
  test("measureKeys: readable, unique, group prefix on duplicate titles", () => {
    const ks = measureKeys([
      { id: "1012600", title: "Nederland", group: "Bevolking › Herkomstland" },
      { id: "1012600_1", title: "Nederland", group: "Bevolking › Geboren in Nederland" },
      { id: "T001036", title: "Aantal inwoners (%)" },
      { id: "X1", title: "Same" },
      { id: "X2", title: "Same" },
    ]).map((m) => m.key);
    expect(ks).toEqual(["herkomstland_nederland", "geboren_in_nederland_nederland", "aantal_inwoners_pct", "same", "same_2"]);
  });
});

describe("split requests keep the split dimension", () => {
  // Over one page: 9 periods × 12 000 ages × 1 measure = 108 000 observations → split on Perioden (the only
  // listed dimension), chunks of 8 and 1 periods. A one-period chunk used to drop Perioden from $select, so
  // its rows lost the period and merged with the other chunk's rows (85658NED -p 2017..2025: 9 years → 1).
  const years = Array.from({ length: 9 }, (_, i) => `${2017 + i}JJ00`);
  const cls: Record<string, CodeList> = {
    Perioden: { codes: years.map((id) => ({ id, title: id.slice(0, 4) })), groups: [] },
    Leeftijd: { codes: Array.from({ length: 12_000 }, (_, i) => ({ id: `L${i}`, title: `${i}` })), groups: [] },
    Geslacht: {
      codes: [
        { id: "T001038", title: "Totaal" },
        { id: "3000", title: "Mannen" },
      ],
      groups: [],
    },
  };
  const dims: Dim[] = [
    { id: "Geslacht", title: "Geslacht", kind: "Dimension" },
    { id: "Leeftijd", title: "Leeftijd", kind: "Dimension" },
    { id: "Perioden", title: "Perioden", kind: "TimeDimension" },
  ];
  const measures = [{ id: "M1", key: "m1", title: "M1" }];
  function query(backend: "v4" | "v3"): Query {
    return {
      meta: { id: "T", backend, host: "https://opendata.cbs.nl", catalog: "CBS", title: "T", modified: "", status: "", dims, measures: [...measures, { id: "M2", key: "m2", title: "M2" }], bron: "" },
      sel: { Geslacht: { codes: ["T001038"] }, Leeftijd: { wide: true }, Perioden: { codes: years } },
      measures,
    };
  }
  const select = (u: string) => (new URL(u).searchParams.get("$select") ?? "").split(",");
  const filter = (u: string) => new URL(u).searchParams.get("$filter") ?? "";

  test("every chunk selects the split dimension, also a one-code chunk (v4 and v3)", () => {
    for (const backend of ["v4", "v3"] as const) {
      const p = compile(query(backend), cls);
      if (backend === "v4") {
        expect(p.estimate).toBeGreaterThan(V4_PAGE);
        expect(p.split).toBe("Perioden");
        expect(p.urls.length).toBe(2);
        expect(filter(p.urls[1] as string)).toContain("Perioden eq '2025JJ00'"); // the one-period chunk
      }
      for (const u of p.urls) {
        expect(select(u)).toContain("Perioden");
        expect(select(u)).toContain("Leeftijd");
        expect(select(u)).not.toContain("Geslacht"); // fixed for the whole query → vast, not a column
      }
    }
  });

  test("v3 over the row cap goes to the ODataFeed with the original filter", () => {
    const p = compile(query("v3"), cls);
    expect(p.urls.every((u) => u.includes("/ODataFeed/") || u.includes("/ODataApi/"))).toBe(true);
  });

  test("top: one request with $orderby/$top and only real values", () => {
    const q = { ...query("v4"), top: { n: 3, desc: true } };
    const p = compile(q, cls);
    expect(p.urls.length).toBe(1);
    const u = new URL(p.urls[0] as string);
    expect(u.searchParams.get("$orderby")).toBe("Value desc");
    expect(u.searchParams.get("$top")).toBe("3");
    expect(u.searchParams.get("$filter")).toContain("ValueAttribute eq 'None'");
  });

  test("rows from different requests stay apart; every row carries every measure column", () => {
    const raw = [
      { Leeftijd: "L1", Perioden: "2025JJ00", Value: 2 },
      { Leeftijd: "L1", Perioden: "2024JJ00", Value: 1 },
      { Leeftijd: "L2", Perioden: "2024JJ00", Value: null },
    ];
    const r = pivot(query("v4"), cls, raw);
    expect(Object.keys(r.fixed)).toEqual(["Geslacht"]);
    expect(r.rows).toEqual([
      { Leeftijd: "L1", Leeftijd_titel: "1", Perioden: "2024JJ00", Perioden_titel: "2024", m1: 1 },
      { Leeftijd: "L1", Leeftijd_titel: "1", Perioden: "2025JJ00", Perioden_titel: "2025", m1: 2 },
      { Leeftijd: "L2", Leeftijd_titel: "2", Perioden: "2024JJ00", Perioden_titel: "2024", m1: null },
    ]);
  });

  test("a response without a varying dimension fails loudly instead of merging rows", () => {
    expect(() => pivot(query("v4"), cls, [{ Leeftijd: "L1", Value: 1 }])).toThrow(UpstreamError);
  });
});

describe("v4 lagging v3", () => {
  test("an active table whose v3 catalog date is later than v4's is served from v3", () => {
    // 85322NED, 2026-12: v4 2026-02-06 with 2021+2023, v3 2026-03-02 with 2021+2023+2025
    expect(v4Lags("2026-03-02T09:30:00", "2026-02-06T00:00:00+01:00", "Regulier")).toBe(true);
    expect(v4Lags("2026-02-06T09:30:00", "2026-02-06T00:00:00+01:00", "Regulier")).toBe(false); // same day
    expect(v4Lags("2026-01-01T00:00:00", "2026-02-06T00:00:00+01:00", "Regulier")).toBe(false); // v4 newer
    expect(v4Lags("2012-01-19T00:00:00", "2008-10-16T00:00:00+02:00", "Gediscontinueerd")).toBe(false); // metadata edit, same periods
    expect(v4Lags("2026-03-02T09:30:00", undefined, "Regulier")).toBe(false); // not in v4 at all
  });
});

describe("catalog search", () => {
  function e(id: string, title: string, status = "Regulier", modified = "2026-01-01"): CatEntry {
    return { id, title, lang: "nl", catalog: "CBS", modified, status, v4: true, host: "" };
  }
  const cat = [
    e("03759ned", "Bevolking op 1 januari en gemiddeld; geslacht, leeftijd en regio"),
    e("7461bev", "Bevolking; geslacht, leeftijd en burgerlijke staat, 1 januari"),
    e("37296ned", "Bevolking; kerncijfers", "Gediscontinueerd"),
  ];
  test("all terms must match; discontinued hidden unless asked", () => {
    expect(searchCatalog(cat, "bevolking regio").map((x) => x.id)).toEqual(["03759ned"]);
    expect(searchCatalog(cat, "bevolking gemeenten").map((x) => x.id)).toEqual(["03759ned"]); // stem + synonym gemeente→regio
    expect(searchCatalog(cat, "bevolking xyz").length).toBe(0);
    expect(searchCatalog(cat, "bevolking xyz", { partial: true }).length).toBe(2);
    expect(searchCatalog(cat, "bevolking").map((x) => x.id)).not.toContain("37296ned");
    expect(searchCatalog(cat, "kerncijfers", { all: true }).map((x) => x.id)).toEqual(["37296ned"]);
    expect(searchCatalog(cat, "bevolking", { top: 1 }).length).toBe(1);
  });
});

describe("shortcut helpers", () => {
  const ages: CodeList = {
    codes: [
      { id: "10000", title: "Totaal" },
      ...Array.from({ length: 105 }, (_, i) => ({ id: `a${i}`, title: `${i} jaar` })),
      { id: "p95", title: "95 jaar of ouder" },
      { id: "a105", title: "105 jaar of ouder" },
    ],
    groups: [],
  };
  test("ageBands maps ranges and open ends onto single-year codes", () => {
    const b = ageBands(ages, "0-17,65+,0 tot 4");
    expect(b[0]).toEqual({ label: "0-17", ids: Array.from({ length: 18 }, (_, i) => `a${i}`), lo: 0, hi: 17 });
    expect(b[1]?.ids.at(-1)).toBe("a105");
    expect(b[1]?.ids).not.toContain("p95"); // overlapping open-ended code (03759ned has it) would double count
    expect(b[1]).toMatchObject({ lo: 65, hi: Infinity });
    expect(b[2]).toEqual({ label: "0-3", ids: ["a0", "a1", "a2", "a3"], lo: 0, hi: 3 });
    expect(() => ageBands(ages, "old")).toThrow();
  });
  test.each([
    // CBS convention: "0 tot 15" = 0 to 14 years; `-` and `t/m` are inclusive
    ["0 tot 15", "0-14", 15],
    ["15 tot 25", "15-24", 10],
    ["0 t/m 14", "0-14", 15],
    ["0-14", "0-14", 15],
    ["65+", "65+", 41],
  ])("ageBands %j → %j (%d codes)", (spec, label, n) => {
    const [b] = ageBands(ages, spec);
    expect(b?.label).toBe(label);
    expect(b?.ids.length).toBe(n);
  });
  test("ageBands: an empty `tot` range is refused", () => {
    expect(() => ageBands(ages, "5 tot 5")).toThrow(ToolInputError);
  });
  test("sumBands: an age in overlapping bands counts in every band", () => {
    const bands = ageBands(ages, "65+,80+,0 tot 15");
    const rows = Array.from({ length: 106 }, (_, i) => ({ RegioS: "A", Leeftijd: `a${i}`, v: 1 }));
    const out = sumBands(rows, "Leeftijd", "v", bands);
    // in the order asked, not in age order
    expect(out).toEqual([
      { RegioS: "A", leeftijd: "65+", v: 41 },
      { RegioS: "A", leeftijd: "80+", v: 26 },
      { RegioS: "A", leeftijd: "0-14", v: 15 },
    ]);
  });
  test.each([
    ["0-14,0 tot 15", ["0-14"]],
    ["65+,65+", ["65+"]],
    ["65+, 80+,65 +", ["65+", "80+"]],
  ])("ageBands %j: bands with the same resolved label appear once", (spec, labels) => {
    expect(ageBands(ages, spec).map((b) => b.label)).toEqual(labels);
  });
  test("sumBands: duplicate bands count each age once per distinct band (no doubled rows or values)", () => {
    const rows = Array.from({ length: 106 }, (_, i) => ({ RegioS: "A", Leeftijd: `a${i}`, v: 1 }));
    const [b65, b80] = ageBands(ages, "65+,80+") as [Band, Band];
    expect(sumBands(rows, "Leeftijd", "v", [b65, b80, b65])).toEqual([
      { RegioS: "A", leeftijd: "65+", v: 41 },
      { RegioS: "A", leeftijd: "80+", v: 26 },
    ]);
  });
  test("sumBands sums per band keeping other keys; all-null stays null", () => {
    const rows = [
      { RegioS: "A", Leeftijd: "a0", Leeftijd_titel: "0 jaar", v: 1 },
      { RegioS: "A", Leeftijd: "a1", Leeftijd_titel: "1 jaar", v: 2 },
      { RegioS: "B", Leeftijd: "a0", Leeftijd_titel: "0 jaar", v: 5 },
      { RegioS: "C", Leeftijd: "a0", Leeftijd_titel: "0 jaar", v: null },
      { RegioS: "A", Leeftijd: "10000", Leeftijd_titel: "Totaal", v: 99 },
    ];
    expect(sumBands(rows, "Leeftijd", "v", [{ label: "0-1", ids: ["a0", "a1"] }])).toEqual([
      { RegioS: "A", leeftijd: "0-1", v: 3 },
      { RegioS: "B", leeftijd: "0-1", v: 5 },
      { RegioS: "C", leeftijd: "0-1", v: null },
    ]);
  });
  test("addShare: pct of the total code within the same other dimensions; null without a total", () => {
    const r = {
      vast: {},
      rijen: [
        { RegioS: "A", Herkomstland: "T", v: 200 },
        { RegioS: "A", Herkomstland: "X", v: 50 },
        { RegioS: "B", Herkomstland: "X", v: 10 },
      ],
    } as unknown as Result;
    expect(addShare(r, ["RegioS", "Herkomstland", "Perioden"], "Herkomstland", "T", "v")).toBe(true);
    expect(r.rijen.map((x) => x.pct)).toEqual([100, 25, null]);
  });
  test("addShare without any total row adds no pct key at all", () => {
    const r = { vast: {}, rijen: [{ RegioS: "A", Herkomstland: "X", v: 50 }] } as unknown as Result;
    expect(addShare(r, ["RegioS", "Herkomstland"], "Herkomstland", "T", "v")).toBe(false);
    expect("pct" in (r.rijen[0] ?? {})).toBe(false);
  });
  test("searchCatalog is linear: 50 000 entries in well under a second", () => {
    const big: CatEntry[] = Array.from({ length: 50_000 }, (_, i) => ({ id: `T${i}`, title: `Tabel ${i} bevolking regio`, lang: "nl", catalog: "CBS", modified: "2026-01-01", status: "Regulier", v4: true, host: "" }));
    const t0 = performance.now();
    expect(searchCatalog(big, "bevolking gemeenten", { top: 5 }).length).toBe(5);
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});
