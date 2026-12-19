import { describe, expect, test } from "bun:test";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { searchCatalog, v4Lags } from "../../../src/sources/cbs/catalog.ts";
import { addShare, ageBands, sumBands, type Band } from "../../../src/sources/cbs/demography.ts";
import { V4_PAGE } from "../../../src/sources/cbs/http.ts";
import { measureKeys } from "../../../src/sources/cbs/meta.ts";
import { compile, dimFilter, pivot, run, urlLength, V4_URL_MAX } from "../../../src/sources/cbs/query.ts";
import { json, runTest, world, type Route } from "../../support/effect.ts";
import type { CatEntry, CodeList, Dim, Query, Result, Sel } from "../../../src/sources/cbs/types.ts";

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
      meta: { id: "T", backend, host: "https://opendata.cbs.nl", catalog: "CBS", title: "T", modified: "", stamp: "", status: "", dims, measures: [...measures, { id: "M2", key: "m2", title: "M2" }], bron: "" },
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
    return { id, title, lang: "nl", catalog: "CBS", modified, stamp: modified, status, v4: true, host: "" };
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
    const big: CatEntry[] = Array.from({ length: 50_000 }, (_, i) => ({ id: `T${i}`, title: `Tabel ${i} bevolking regio`, lang: "nl", catalog: "CBS", modified: "2026-01-01", stamp: "2026-01-01T00:00:00", status: "Regulier", v4: true, host: "" }));
    const t0 = performance.now();
    expect(searchCatalog(big, "bevolking gemeenten", { top: 5 }).length).toBe(5);
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});

describe("v4 URL length budget", () => {
  // datasets.cbs.nl answers HTTP 414 above about 8 000 URL characters (probe: 9 339 → 414, 8 139 → 200).
  const geo: Dim = { id: "WijkenEnBuurten", title: "Wijken en buurten", kind: "GeoDimension" };
  const per: Dim = { id: "Perioden", title: "Perioden", kind: "TimeDimension" };
  const dims = [geo, per];
  const measures = [{ id: "M1", key: "m1", title: "M1" }];
  const buurt = (gem: number, n: number) => `BU${String(gem).padStart(4, "0")}${String(n).padStart(4, "0")}`;
  const cl = (ids: string[]): Record<string, CodeList> => ({
    WijkenEnBuurten: { codes: ids.map((id) => ({ id, title: id })), groups: [] },
    Perioden: { codes: [{ id: "2024JJ00", title: "2024" }, { id: "2025JJ00", title: "2025" }], groups: [] },
  });
  function query(sel: Sel, extra: Partial<Query> = {}, backend: "v4" | "v3" = "v4"): Query {
    return {
      meta: { id: "86165NED", backend, host: "https://opendata.cbs.nl", catalog: "CBS", title: "T", modified: "", stamp: "", status: "", dims, measures: [...measures, { id: "M2", key: "m2", title: "M2" }], bron: "" },
      sel: { WijkenEnBuurten: sel, Perioden: { codes: ["2024JJ00", "2025JJ00"] } },
      measures,
      ...extra,
    };
  }
  const amsterdam = Array.from({ length: 627 }, (_, i) => buurt(363, i));
  const filterOf = (u: string) => new URL(u).searchParams.get("$filter") ?? "";
  const codesIn = (urls: string[]) => urls.flatMap((u) => [...filterOf(u).matchAll(/'(BU\d{8})'/g)].map((m) => m[1] as string));

  test("a single URL over 8 000 characters is split on the listed dimension", () => {
    const p = compile(query({ codes: amsterdam }), cl(amsterdam));
    expect(p.estimate).toBeLessThan(V4_PAGE);
    expect(p.urls.length).toBeGreaterThan(1);
    expect(p.split).toBe("WijkenEnBuurten");
    for (const u of p.urls) expect(urlLength(u)).toBeLessThanOrEqual(V4_URL_MAX);
    expect(codesIn(p.urls)).toEqual(amsterdam);
    // columns come from the whole query in every chunk
    for (const u of p.urls) expect(new URL(u).searchParams.get("$select")).toBe("WijkenEnBuurten,Perioden,Value");
  });

  test("a URL within the limit stays one request", () => {
    const few = amsterdam.slice(0, 100);
    expect(compile(query({ codes: few }), cl(few)).urls.length).toBe(1);
  });

  test("more than 40 chunks: complete groups collapse to startswith", () => {
    // 90 gemeenten × 200 buurten, all listed: 18 000 codes need more than 40 chunks
    const all = Array.from({ length: 90 }, (_, g) => Array.from({ length: 200 }, (_, n) => buurt(100 + g, n))).flat();
    const p = compile(query({ codes: all }), cl(all));
    expect(p.urls.length).toBe(1);
    expect(urlLength(p.urls[0] as string)).toBeLessThanOrEqual(V4_URL_MAX);
    expect(filterOf(p.urls[0] as string)).toContain("startswith(WijkenEnBuurten,'BU0100')");
    expect(p.rows).toBe(18_000 * 2);
  });

  test("more than 40 chunks and no complete group: a ToolInputError that says to narrow the selection", () => {
    const all = Array.from({ length: 90 }, (_, g) => Array.from({ length: 200 }, (_, n) => buurt(100 + g, n))).flat();
    const listed = all.filter((id) => !id.endsWith("0199")); // one buurt short in every gemeente
    try {
      compile(query({ codes: listed }), cl(all));
      throw new Error("expected a ToolInputError");
    } catch (e) {
      expect(e).toBeInstanceOf(ToolInputError);
      expect((e as ToolInputError).hint).toMatch(/narrow the selection/i);
    }
  });

  test("a partly collapsed selection that fits still returns only URLs within the limit", () => {
    const all = Array.from({ length: 90 }, (_, g) => Array.from({ length: 200 }, (_, n) => buurt(100 + g, n))).flat();
    const listed = all.filter((id) => !id.startsWith("BU0100") || id.endsWith("0001")); // BU0100: one buurt of 200
    const p = compile(query({ codes: listed }), cl(all));
    for (const u of p.urls) expect(urlLength(u)).toBeLessThanOrEqual(V4_URL_MAX);
    expect(p.urls.some((u) => filterOf(u).includes("'BU01000001'"))).toBe(true);
    expect(p.urls.every((u) => !filterOf(u).includes("startswith(WijkenEnBuurten,'BU0100')"))).toBe(true);
  });

  test("2 500 known codes (neighbourhood fill) give several requests within the limit", () => {
    const known = Array.from({ length: 2_500 }, (_, i) => buurt(100 + Math.floor(i / 250), i % 250));
    const p = compile(query({ codes: known }), cl(known));
    expect(p.urls.length).toBeGreaterThan(5);
    for (const u of p.urls) expect(urlLength(u)).toBeLessThanOrEqual(V4_URL_MAX);
    expect(codesIn(p.urls)).toEqual(known);
  });

  test("top over a long URL is chunked, each chunk ranks server-side", () => {
    const p = compile(query({ codes: amsterdam }, { top: { n: 2, desc: true } }), cl(amsterdam));
    expect(p.urls.length).toBeGreaterThan(1);
    for (const u of p.urls) {
      expect(urlLength(u)).toBeLessThanOrEqual(V4_URL_MAX);
      expect(new URL(u).searchParams.get("$orderby")).toBe("Value desc");
      expect(new URL(u).searchParams.get("$top")).toBe("2");
    }
  });

  test("top over several URLs is re-ranked across the chunks", async () => {
    const q = query({ codes: amsterdam }, { top: { n: 2, desc: true } });
    q.sel.Perioden = { codes: ["2025JJ00"] };
    const lists = cl(amsterdam);
    const route: Route = (url) => {
      const ids = [...(url.searchParams.get("$filter") ?? "").matchAll(/'(BU\d+)'/g)].map((m) => m[1] as string);
      const value = ids.map((id) => ({ WijkenEnBuurten: id, Value: Number(id.slice(6)) })).sort((a, b) => b.Value - a.Value).slice(0, 2);
      return json({ value });
    };
    const r = await runTest(run(q, { ...compile(q, lists), cls: lists }), { route });
    expect(world().calls.length).toBeGreaterThan(1);
    expect(r.rijen.map((x) => x.WijkenEnBuurten)).toEqual([buurt(363, 626), buurt(363, 625)]);
    expect(r.rijen.map((x) => x.m1)).toEqual([626, 625]);
  });

  test("the limit counts the URL as sent: quotes become %27", () => {
    expect(urlLength("https://h/o?$filter=a%20eq%20'x'")).toBe("https://h/o?$filter=a%20eq%20%27x%27".length);
  });

  test("codes a prefix of the same selection covers are not listed again", () => {
    const others = Array.from({ length: 450 }, (_, i) => buurt(344, i));
    const listed = [...amsterdam, ...others];
    const all = [...amsterdam, ...others];
    const p = compile(query({ prefix: ["BU0363"], codes: listed }), cl(all));
    for (const u of p.urls) expect(urlLength(u)).toBeLessThanOrEqual(V4_URL_MAX);
    const explicit = codesIn(p.urls);
    expect(explicit).toEqual(others); // no covered code, none twice
    expect(p.urls.filter((u) => filterOf(u).includes("startswith(WijkenEnBuurten,'BU0363')")).length).toBe(1);
    expect(p.rows).toBe(all.length * 2); // the selection itself is unchanged
    // without the overlap the same listing would have needed more requests
    const naive = compile(query({ codes: listed }), cl(all));
    expect(naive.urls.length).toBeGreaterThan(p.urls.length);
  });

  test("dropping covered codes loses no rows and fetches none twice", async () => {
    const others = Array.from({ length: 450 }, (_, i) => buurt(344, i));
    const all = [...amsterdam, ...others];
    const lists = cl(all);
    const q = query({ prefix: ["BU0363"], codes: all });
    let emitted = 0;
    // an upstream that answers every row the filter matches: listed codes and startswith prefixes
    const route: Route = (url) => {
      const f = url.searchParams.get("$filter") ?? "";
      const listed = new Set([...f.matchAll(/'(BU\d{8})'/g)].map((m) => m[1] as string));
      const pre = [...f.matchAll(/startswith\(WijkenEnBuurten,'(BU\d{4})'\)/g)].map((m) => m[1] as string);
      const hit = all.filter((id) => listed.has(id) || pre.some((x) => id.startsWith(x)));
      const value = hit.flatMap((id) => ["2024JJ00", "2025JJ00"].map((Perioden) => ({ WijkenEnBuurten: id, Perioden, Value: Number(id.slice(2)) })));
      emitted += value.length;
      return json({ value });
    };
    const r = await runTest(run(q, { ...compile(q, lists), cls: lists }), { route });
    expect(emitted).toBe(all.length * 2); // every observation once
    expect(r.rijen.length).toBe(all.length * 2);
    expect(new Set(r.rijen.map((x) => `${x.WijkenEnBuurten}|${x.Perioden}`)).size).toBe(all.length * 2);
  });

  test("the v3 guard counts the encoded URL: a chunk raw under 12 000 but encoded over goes to the ODataFeed", () => {
    const geo3: Dim = { id: "G", title: "G", kind: "GeoDimension" };
    const per3: Dim = { id: "P", title: "P", kind: "TimeDimension" };
    const ids = Array.from({ length: 500 }, (_, i) => `BU${String(i).padStart(6, "0")}`);
    const lists: Record<string, CodeList> = {
      G: { codes: ids.map((id) => ({ id, title: id })), groups: [], width: 10 },
      P: { codes: Array.from({ length: 40 }, (_, i) => ({ id: `p${i}`, title: "p" })), groups: [] },
    };
    const v3q = (periods: number): Query => ({
      meta: { id: "T", backend: "v3", host: "https://opendata.cbs.nl", catalog: "CBS", title: "T", modified: "", stamp: "", status: "", dims: [geo3, per3], measures, bron: "" },
      sel: { G: { codes: ids }, P: { codes: Array.from({ length: periods }, (_, i) => `p${i}`) } },
      measures,
    });
    // 30 periods: two chunks, the longer 11 715 raw / 13 167 encoded characters
    const long = compile(v3q(30), lists);
    expect(long.urls).toHaveLength(1);
    expect(long.urls[0]).toContain("/ODataFeed/");
    // 34 periods: the longer chunk is 10 516 raw / 11 828 encoded: still split
    const short = compile(v3q(34), lists);
    expect(short.urls.length).toBeGreaterThan(1);
    expect(short.split).toBe("G");
  });

  test("split names every dimension actually split: a page split, then a halving on another dimension", () => {
    const a: Dim = { id: "Alpha", title: "Alpha", kind: "Dimension" };
    const b: Dim = { id: "Beta", title: "Beta", kind: "Dimension" };
    const ids = (k: string) => Array.from({ length: 400 }, (_, i) => `${k}${String(i).padStart(4, "0")}`);
    const lists: Record<string, CodeList> = {
      Alpha: { codes: ids("A").map((id) => ({ id, title: id })), groups: [] },
      Beta: { codes: ids("B").map((id) => ({ id, title: id })), groups: [] },
    };
    const q: Query = {
      meta: { id: "T", backend: "v4", host: "https://opendata.cbs.nl", catalog: "CBS", title: "T", modified: "", stamp: "", status: "", dims: [a, b], measures, bron: "" },
      sel: { Alpha: { codes: ids("A") }, Beta: { codes: ids("B") } },
      measures,
    };
    const p = compile(q, lists);
    expect(p.estimate).toBeGreaterThan(V4_PAGE);
    for (const u of p.urls) expect(urlLength(u)).toBeLessThanOrEqual(V4_URL_MAX);
    const codeSets = (dim: string) => new Set(p.urls.map((u) => (filterOf(u).match(new RegExp(`${dim} in \\(([^)]*)\\)`))?.[1] ?? "")));
    const varied = ["Alpha", "Beta"].filter((d) => codeSets(d).size > 1);
    expect(varied.length).toBe(2);
    expect(p.split?.split(",").sort()).toEqual(varied);
  });

  test("a chunk with one code of a dimension that varies in the whole query still selects it and keeps its rows apart", async () => {
    const a: Dim = { id: "Alpha", title: "Alpha", kind: "Dimension" };
    const b: Dim = { id: "Beta", title: "Beta", kind: "Dimension" };
    const bIds = [1, 2, 3].map((i) => `B${i}${"z".repeat(2_900)}`); // three codes of 2 900 characters: one URL is far over the limit
    const lists: Record<string, CodeList> = {
      Alpha: { codes: ["A1", "A2"].map((id) => ({ id, title: id })), groups: [] },
      Beta: { codes: bIds.map((id) => ({ id, title: id })), groups: [] },
    };
    const q: Query = {
      meta: { id: "T", backend: "v4", host: "https://opendata.cbs.nl", catalog: "CBS", title: "T", modified: "", stamp: "", status: "", dims: [a, b], measures, bron: "" },
      sel: { Alpha: { codes: ["A1", "A2"] }, Beta: { codes: bIds } },
      measures,
    };
    const p = compile(q, lists);
    expect(p.urls.length).toBeGreaterThan(1);
    expect(p.urls.some((u) => (filterOf(u).match(/B\d/g) ?? []).length === 1)).toBe(true); // a one-code chunk of Beta
    for (const u of p.urls) expect(new URL(u).searchParams.get("$select")).toBe("Alpha,Beta,Value");
    // the upstream only returns the columns asked for: a chunk without Beta in $select would lose it
    const route: Route = (url) => {
      const cols = (url.searchParams.get("$select") ?? "").split(",");
      const f = url.searchParams.get("$filter") ?? "";
      const as = [...f.matchAll(/'(A\d)'/g)].map((m) => m[1] as string);
      const bs = [...f.matchAll(/'(B\d)z+'/g)].map((m) => m[1] as string);
      const value = as.flatMap((x) => bs.map((y) => ({ ...(cols.includes("Alpha") ? { Alpha: x } : {}), ...(cols.includes("Beta") ? { Beta: `${y}${"z".repeat(2_900)}` } : {}), Value: Number(x.slice(1)) * 10 + Number(y.slice(1)) })));
      return json({ value });
    };
    const r = await runTest(run(q, { ...p, cls: lists }), { route });
    expect(r.rijen.map((x) => x.m1).sort()).toEqual([11, 12, 13, 21, 22, 23]);
  });

  test("v3 keeps its own path: one URL for a listed selection within the row cap", () => {
    const p = compile(query({ codes: amsterdam }, {}, "v3"), cl(amsterdam));
    expect(p.urls.length).toBe(1);
  });
});
