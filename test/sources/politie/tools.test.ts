/**
 * Discovery, location, api.politie.nl and raw tools against the fake (test/fixtures/politie): output shapes, input
 * errors with hints, and the upstream quirks the handlers work around (204 = none, ignored radii, unreliable `last`).
 */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { BUDGETS, wireToolsOf } from "../../../scripts/tool-size.ts";
import { CacheStore, type Row as CacheRow } from "../../../src/core/cache/store.ts";
import { CBS_MAX_BYTES, CBS_TIMEOUT_MS } from "../../../src/sources/cbs/lib.ts";
import { source } from "../../../src/sources/politie/index.ts";
import { fakePolitie, uid } from "../../fixtures/politie/fake.ts";
import type { FetchCall } from "../../support/effect.ts";
import { expectParity } from "../../support/parity.ts";
import { call, decodes, h, inputError, outcome, tool, useRoute, useSession } from "./harness.ts";

type Row = Record<string, unknown>;
useSession();

function papiCalls(path: string): URL[] {
  return h.calls.map((c) => new URL(c.url)).filter((u) => u.hostname === "api.politie.nl" && u.pathname === path);
}

describe("input schemas accept the documented examples", () => {
  test.each([
    ["politie_table_info", { table: "47022NED" }],
    ["politie_methodology", { table: "47013NED", section: 2 }],
    ["politie_find_region", { query: "centrum", level: "wijk", gemeente: "Utrecht" }],
    ["politie_crime_types", { query: "1.4", dataset: "misdrijven" }],
    ["politie_crimes", { regions: "Amsterdam,Rotterdam", category: "1.1.1", period: "2025", perInhabitant: true }],
    ["politie_ranking", { level: "buurt", within: "Amsterdam", period: "laatste:12", perInhabitant: true, top: 10 }],
    ["politie_geojson", { level: "gemeente", within: "Utrecht (PV)", maxFeatures: 50, precision: 3 }],
    ["politie_wanted", { type: "nationale-opsporingslijst", near: "Eindhoven", radiusKm: 10, openOnly: true }],
    ["politie_case", { uuid: "3c467367-26c4-4f69-a6d8-ff7fc4eb644e" }],
    ["politie_news", { query: "inbraak", from: "2026-12-01", to: "2026-12-15" }],
    ["politie_raw", { table: "47013NED", entity: "TypedDataSet", params: { $filter: "RegioS eq 'GM0363'", $top: 5 } }],
    ["politie_raw", { table: "47013NED", params: "$filter=Perioden eq '2025JJ00'&$select=RegioS" }],
  ])("%s %j", (name, input) => {
    expect(decodes(name, input)).toBe(true);
  });

  test.each([
    ["politie_wanted", { radiusKm: 0 }],
    ["politie_case", { uuid: "../etc" }],
    ["politie_geojson", { maxFeatures: 601 }],
    ["politie_trend", { from: "15" }],
    ["politie_find_region", { query: "" }],
  ])("%s rejects %j", (name, input) => {
    expect(decodes(name, input)).toBe(false);
  });
});

describe("discovery", () => {
  test("politie_tables: only the Politie catalog", async () => {
    const t = await call<Row[]>("politie_tables");
    expect(t.map((r) => r.id).sort()).toEqual(["47008NED", "47013NED", "47015NED", "47018NED", "47021NED", "47022NED", "47024NED", "47025NED"]);
    expect(Object.keys(t[0] as Row)).toEqual(["id", "titel", "frequentie", "periode", "gewijzigd", "rijen", "samenvatting"]);
    expect(new URL((h.calls[0] as FetchCall).url).searchParams.get("$filter")).toBe("Catalog eq 'Politie'");
  });

  test("politie_table_info: dimensions with counts, topics, latest period, next update", async () => {
    const o = await call<Row>("politie_table_info", { table: "47018NED" });
    expect(o).toMatchObject({ tabel: "47018NED", gewijzigd: "2026-12-15", laatstePeriode: "2025JJ00", volgendeUpdate: "15 januari 2027" });
    const dims = o.dimensies as Row[];
    expect(dims.map((d) => d.key)).toEqual(["SoortMisdrijf", "Perioden", "WijkenEnBuurten"]);
    expect(dims[0]).toMatchObject({ aantal: 7, voorbeeld: ["0.0.0=Totaal misdrijven", "1.1.1=1.1.1 Diefstal/inbraak woning", "1.2.3=1.2.3 Diefstal van brom-, snor-, fietsen", "1.4.5=1.4.5 Mishandeling", "1.4.6=1.4.6 Straatroof"] });
    expect(dims[2]?.aantal).toBeNull();
    expect((o.onderwerpen as Row[]).map((x) => x.key)).toEqual(["GeregistreerdeMisdrijven_1", "Gemeentenaam_2", "SoortRegio_3"]);
  });

  test("politie_table_info: a CBS table or a malformed id is an input error", async () => {
    const e = await inputError("politie_table_info", { table: "83765NED" });
    expect(e.message).toContain("not in the Politie catalog");
    await inputError("politie_table_info", { table: "../x" });
  });

  test("politie_methodology: whole text without tags, or one section", async () => {
    const all = await call<Row>("politie_methodology", { table: "47013NED" });
    expect(String(all.tekst)).toContain("Misdrijf: een strafbaar feit.");
    expect(String(all.tekst)).not.toContain("\n\n\n");
    const two = await call<Row>("politie_methodology", { table: "47013NED", section: 2 });
    expect(two.sectie).toBe(2);
    expect(String(two.tekst).startsWith("2. DEFINITIES")).toBe(true);
    expect(String(two.tekst)).not.toContain("KOPPELINGEN");
    await inputError("politie_methodology", { table: "47013NED", section: 5 });
  });

  test("politie_find_region: place-name variants find the gemeente and the woonplaats (issue #72)", async () => {
    // substring behaviour as before: the eenheid "Den Haag (RE)" still matches; the gemeente and woonplaats now too
    const denHaag = await call<Row[]>("politie_find_region", { query: "Den Haag" });
    expect(denHaag).toEqual([
      { code: "RE06", naam: "Den Haag (RE)", kind: "eenheid" },
      { code: "GM0518", naam: "'s-Gravenhage (gemeente)", kind: "gemeente" },
      { code: "WP3512", naam: "'s-Gravenhage", kind: "woonplaats" },
    ]);
    for (const q of ["Den Bosch", "s Hertogenbosch", "'s-Hertogenbosch"])
      expect(await call<Row[]>("politie_find_region", { query: q })).toEqual([{ code: "GM0796", naam: "'s-Hertogenbosch", kind: "gemeente" }]);
    expect(await call<Row[]>("politie_find_region", { query: "Ljouwert" })).toEqual([{ code: "GM0080", naam: "Leeuwarden", kind: "gemeente" }]);
    // a level filter still applies, and nothing is listed twice
    expect(await call<Row[]>("politie_find_region", { query: "Den Haag", level: "gemeente" })).toEqual([{ code: "GM0518", naam: "'s-Gravenhage (gemeente)", kind: "gemeente" }]);
  });

  test("politie_find_region: regions, woonplaatsen and wijken/buurten in one answer", async () => {
    const all = await call<Row[]>("politie_find_region", { query: "utrecht" });
    expect(all).toEqual([
      { code: "PV26", naam: "Utrecht (PV)", kind: "provincie" },
      { code: "GM0344", naam: "Utrecht (gemeente)", kind: "gemeente" },
      { code: "WP3165", naam: "Utrecht", kind: "woonplaats" },
    ]);
    const wk = await call<Row[]>("politie_find_region", { query: "jordaan", level: "wijk" });
    expect(wk).toEqual([{ code: "WK0363AB", naam: "Jordaan (GM0363)", kind: "wijk" }]);
    const bu = await call<Row[]>("politie_find_region", { query: "jordaan", level: "buurt", gemeente: "Amsterdam" });
    expect(bu.map((x) => x.code)).toEqual(["BU0363AB01", "BU0363AB02"]);
    expect(await call<Row[]>("politie_find_region", { query: "nergens", level: "buurt" })).toEqual([]);
    await inputError("politie_find_region", { query: "centrum", gemeente: "Atlantis" });
  });

  test("politie_crime_types: codes without the code prefix in the title; overlast types", async () => {
    expect(await call<Row>("politie_crime_types", { query: "1.4" })).toEqual({
      tabel: "47013NED",
      bron: "https://data.politie.nl/#/Politie/nl/dataset/47013NED/table",
      soorten: [
        { code: "1.4.5", titel: "Mishandeling" },
        { code: "1.4.6", titel: "Straatroof" },
      ],
    });
    const ov = await call<{ tabel: string; soorten: Row[] }>("politie_crime_types", { dataset: "overlast" });
    expect(ov.tabel).toBe("47021NED");
    expect(ov.soorten.map((x) => x.code)).toEqual(["0.0.0", "E33", "E35", "E38"]);
  });

  test("politie_area: a gemeente's regions; an eenheid's gemeenten; a wijk's gemeente", async () => {
    const gm = await call<Row>("politie_area", { region: "Amsterdam" });
    expect(gm).toMatchObject({
      code: "GM0363",
      kind: "GM",
      provincie: "Noord-Holland (PV27)",
      eenheid: "Amsterdam (RE) (RE05)",
      landsdeel: "West-Nederland (LD) (LD03)",
      veiligheidsregio: "Amsterdam-Amstelland (VR13)",
      inwoners: 931_000,
    });
    const re = await call<Row>("politie_area", { region: "RE03" });
    expect(re.gemeenten).toEqual(["Utrecht (gemeente) (GM0344)", "Amersfoort (GM0307)"]);
    expect(re.inwoners).toBe(371_000 + 161_000);
    const wk = await call<Row>("politie_area", { region: "WK0363AB" });
    expect(wk).toMatchObject({ kind: "WK", gemeente: "Amsterdam (GM0363)", inwoners: 19_355 });
  });

  test("politie_address: codes + the gemeente's regions; lat,lon reverse geocodes", async () => {
    const a = await call<Row>("politie_address", { location: "3511AB 99" });
    expect(a).toMatchObject({ naam: "Oudegracht 99, 3511AE Utrecht", gemeente: "GM0344", wijk: "WK034401", buurt: "BU03440001", eenheid: "Midden-Nederland (RE) (RE03)" });
    const r = await call<Row>("politie_address", { location: "52.3731, 4.8926" });
    expect(r).toMatchObject({ naam: "52.3731, 4.8926 (bij Dam 1, 1012JS Amsterdam)", buurt: "BU0363AE02" });
    const e = await inputError("politie_address", { location: "Nergensstraat 1, Nergens" });
    expect(e.hint).toContain("postcode");
  });
});

describe("api.politie.nl", () => {
  test("politie_wanted near a place: radius snapped to an allowed value, 4 pages in parallel at most", async () => {
    const o = await call<Row>("politie_wanted", { near: "Dam 1, Amsterdam", radiusKm: 3 });
    expect(o).toMatchObject({ bij: "Dam 1, 1012JS Amsterdam", straalKm: 5, totaal: 7, getoond: 7 });
    const sent = papiCalls("/v5/gezocht");
    expect(sent[0]?.searchParams.get("radius")).toBe("5.0");
    expect(sent.every((u) => u.searchParams.get("maxnumberofitems") === "25")).toBe(true);
    const item = (o.items as Row[])[0] as Row;
    expect(Object.keys(item)).toEqual(["uuid", "type", "titel", "delict", "plaats", "datum", "bijgewerkt", "opgelost", "intro", "url"]);
    expect(String(item.intro).length).toBeLessThanOrEqual(280);
  });

  test("politie_wanted search + openOnly scan client-side and report what was scanned", async () => {
    const o = await call<Row>("politie_wanted", { search: "overval", openOnly: true });
    // overvallen: i % 7 == 0 → 0, 7, …, 56 (9); opgelost: i % 5 == 0 → drops 0 and 35
    expect((o.items as Row[]).map((x) => x.uuid)).toEqual([7, 14, 21, 28, 42, 49, 56].map((i) => uid("gz", i)));
    expect(o.gescand).toBe(60);
    // one batch of 4 parallel pages (offset 75 included: the total is unknown until the first answer)
    expect(papiCalls("/v5/gezocht").length).toBe(4);
  });

  test("politie_wanted top limits the pages", async () => {
    const o = await call<Row>("politie_wanted", { top: 5, type: "getuigenoproep" });
    expect(o).toMatchObject({ totaal: 20, getoond: 5 });
    expect(o.gescand).toBeUndefined();
    expect(papiCalls("/v5/gezocht").length).toBe(1);
  });

  test("politie_missing", async () => {
    const o = await call<Row>("politie_missing", {});
    expect(o).toMatchObject({ bron: "https://api.politie.nl/v5/vermist", totaal: 10, getoond: 10 });
  });

  test("politie_case: gezocht first, vermist second, unknown uuid → input error", async () => {
    const gz = await call<Row>("politie_case", { uuid: uid("gz", 1) });
    expect(gz).toMatchObject({ uuid: uid("gz", 1), titel: "Zaak 1", tekst: "Op 1 december is & was\n\nTweede blok" });
    expect(gz.signalementen).toEqual([{ geslacht: "man", lengte: "1.80" }]);
    // empty strings, "false" and empty lists are left out
    expect(Object.keys(gz)).not.toContain("zaaknummer");
    expect(Object.keys(gz)).not.toContain("afbeeldingSlachtoffer");
    expect(Object.keys(gz)).not.toContain("lijsten");
    const vm = await call<Row>("politie_case", { uuid: uid("vm", 1) });
    expect(vm).toMatchObject({ uuid: uid("vm", 1), titel: "Vermist 1", signalementen: [], tekst: null });
    expect(papiCalls("/v5/gezocht-zaak").length).toBe(2);
    const e = await inputError("politie_case", { uuid: uid("gz", 999) });
    expect(e.hint).toContain("politie_wanted");
  });

  test("politie_news: dates validated and sent as YYYYMMDD; pages stop at `last`", async () => {
    const o = await call<Row>("politie_news", { from: "2026-12-01", top: 30 });
    expect((o.items as Row[]).length).toBe(30);
    expect(papiCalls("/v4/nieuws").map((u) => u.searchParams.get("offset"))).toEqual(["0", "25"]);
    expect(papiCalls("/v4/nieuws")[0]?.searchParams.get("fromdate")).toBe("20261201");
    await inputError("politie_news", { from: "1 december" });
    const near = await call<Row>("politie_news", { near: "3511AB 99", top: 1 });
    expect((near.items as Row[])[0]).toMatchObject({ titel: "Nieuws 0", afstandKm: expect.any(Number) });
  });

  test("politie_community_officer: the responsible officer first, malformed polygons tolerated", async () => {
    const o = await call<Row>("politie_community_officer", { location: "Dam 1, Amsterdam" });
    const ags = o.wijkagenten as Row[];
    expect(ags.map((a) => [a.naam, a.verantwoordelijk])).toEqual([
      ["Agent Dam", true],
      ["Agent Ver", false],
      ["Agent Kapot", false],
    ]);
    expect(ags[2]?.afstandKm).toBeNull();
    expect(papiCalls("/v4/wijkagenten")[0]?.searchParams.get("radius")).toBe("0.5");
  });

  test("politie_stations: address joined, HTML stripped, empty fields null", async () => {
    const o = await call<Row>("politie_stations", { location: "3511AB 99", radiusKm: 2 });
    expect(o.bureaus).toEqual([
      { naam: "Utrecht Kroonstraat", adres: "Kroonstraat 25, 3511 RC, Utrecht", afstandKm: expect.any(Number), openingstijden: "Maandag t/m vrijdag", info: null, url: "https://www.politie.nl/b/1" },
      { naam: "Zonder adres", adres: null, afstandKm: null, openingstijden: null, info: null, url: "https://www.politie.nl/b/2" },
    ]);
    expect(papiCalls("/v4/politiebureaus")[0]?.searchParams.get("radius")).toBe("2.0");
  });

  test("politie_urgent: 204 → no items, never cached", async () => {
    expect(await call<Row>("politie_urgent")).toEqual({ bron: "https://api.politie.nl/v5/urgentpolitiebericht", items: [] });
    await call("politie_urgent");
    expect(papiCalls("/v5/urgentpolitiebericht").length).toBe(2);
  });
});

describe("politie_raw", () => {
  test("cached for an hour: two identical calls are one upstream request; other params or limit are another", async () => {
    const input = { table: "47013NED", params: { $filter: "RegioS eq 'GM0363'", $top: 2 } };
    await call("politie_raw", input);
    await call("politie_raw", input);
    const data = () => h.calls.filter((c) => c.url.includes("/TypedDataSet")).length;
    expect(data()).toBe(1);
    await call("politie_raw", { ...input, params: { $filter: "RegioS eq 'GM0344'", $top: 2 } });
    expect(data()).toBe(2);
    await call("politie_raw", { ...input, limit: 7 });
    expect(data()).toBe(3);
    await h.session.run(TestClock.adjust(61 * 60_000));
    await call("politie_raw", input);
    expect(data()).toBe(4);
  });

  test("an error is not stored: the next call goes upstream again", async () => {
    const input = { table: "47013NED", params: { $filter: "RegioS eq 'GM0363'", $top: 2 } };
    useRoute(() => new Response("down", { status: 503 }));
    expect((await outcome("politie_raw", input)).isError).toBe(true);
    const failed = h.calls.length;
    expect((await outcome("politie_raw", input)).isError).toBe(true);
    expect(h.calls.length).toBeGreaterThan(failed);
  });

  test("rows trimmed, limit + 1 fetched to flag a cut-off", async () => {
    const o = await call<Row>("politie_raw", { table: "47013NED", params: { $filter: "RegioS eq 'GM0363' and Perioden eq '2025JJ00'", $select: "RegioS,SoortMisdrijf,GeregistreerdeMisdrijven_1" }, limit: 3 });
    expect(o).toMatchObject({ tabel: "47013NED", entiteit: "TypedDataSet", api: "https://dataderden.cbs.nl/ODataApi/OData/47013NED/TypedDataSet", aantal: 3, afgekapt: true });
    expect((o.rijen as Row[])[0]).toEqual({ RegioS: "GM0363", SoortMisdrijf: "0.0.0", GeregistreerdeMisdrijven_1: 19200 });
    const sent = h.calls.find((c) => c.url.includes("/TypedDataSet")) as FetchCall;
    expect(new URL(sent.url).searchParams.get("$top")).toBe("4");
  });

  test("a cut result says how to go on, with no total; an uncut one has no `let`", async () => {
    const cut = await call<Row>("politie_raw", { table: "47013NED", params: { $filter: "RegioS eq 'GM0363'" }, limit: 3 });
    expect(cut.afgekapt).toBe(true);
    expect(cut.let).toBe("first 3 rows, the host gives no count: narrow with $filter/$select, or page with feed: true and $skip=3");
    expect(cut.totaal).toBeUndefined();
    expect(Object.keys(cut).filter((k) => ["aantal", "afgekapt", "let", "rijen"].includes(k))).toEqual(["aantal", "afgekapt", "let", "rijen"]);
    const all = await call<Row>("politie_raw", { table: "47013NED", entity: "SoortMisdrijf", params: "$select=Key,Title" });
    expect(all.let).toBeUndefined();
  });

  test("feed with the caller's $skip=20 and limit 10: the note points at $skip=30", async () => {
    const o = await call<Row>("politie_raw", { table: "47013NED", feed: true, params: { $skip: 20 }, limit: 10 });
    expect(o.afgekapt).toBe(true);
    expect(o.let).toBe("first 10 rows, the host gives no count: narrow with $filter/$select, or page with feed: true and $skip=30");
  });

  test("a query string works too; a dimension entity is not capped by $top", async () => {
    const o = await call<Row>("politie_raw", { table: "47013NED", entity: "SoortMisdrijf", params: "$select=Key,Title" });
    expect(o.aantal).toBe(7);
    expect(o.afgekapt).toBeUndefined();
    expect((o.rijen as Row[])[6]).toMatchObject({ Key: "2.6.10", Title: "2.6.10 Bestrijdingsmiddelen" });
  });

  test("only Politie tables, only $ options, $skip only on the feed", async () => {
    await inputError("politie_raw", { table: "83765NED" });
    await inputError("politie_raw", { table: "47013NED", params: { filter: "x" } });
    await inputError("politie_raw", { table: "47013NED", params: { $skip: 10 } });
    await inputError("politie_raw", { table: "47013NED", entity: "../../x" });
  });

  test("upstream 500 text becomes an isError result", async () => {
    const route = fakePolitie();
    useRoute((u) => (u.pathname.endsWith("/TypedDataSet") ? new Response("Bad Request - Error in query syntax.", { status: 500 }) : route(u)));
    const r = await outcome("politie_raw", { table: "47013NED", params: { $filter: "RegioS eq 'GM0363' and" } });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Error in query syntax");
  });
});

describe("Effect port", () => {
  test.each(source.tools.map((t) => [t.name, t] as const))("%s: input schema parity with 0.2.0", (_name, t) => {
    expectParity(t);
  });
  test("politie_raw params is a record whose values are checked; radiusKm and the uuid as in 0.2.0", () => {
    expect(decodes("politie_raw", { table: "47013NED", params: { $top: 5, $filter: "a" } })).toBe(true);
    expect(decodes("politie_raw", { table: "47013NED", params: { $top: true } })).toBe(false);
    expect(decodes("politie_raw", { table: "47013NED", params: { $top: Number.NaN } })).toBe(false);
    expect(decodes("politie_wanted", { radiusKm: 0.5 })).toBe(true);
    expect(decodes("politie_wanted", { radiusKm: 26 })).toBe(false);
    expect(decodes("politie_wanted", { radiusKm: Number.POSITIVE_INFINITY })).toBe(false);
    expect(decodes("politie_case", { uuid: "  3c467367-26c4  " })).toBe(true);
  });
  test("text inputs are trimmed on decode as zod did; blank required ones get 0.2.0's message", async () => {
    const r = await outcome("politie_find_region", { query: "  " });
    expect(r.text).toBe("invalid input:\n  query: Too small: expected string to have >=1 characters");
    expect(h.calls).toHaveLength(0);
    const o = await call<{ uuid: string }>("politie_case", { uuid: `  ${uid("gz", 1)} ` });
    expect(o.uuid).toBe(uid("gz", 1));
  });
  test("tools/list bytes on the wire stay within the source's tool-size budget", async () => {
    const { names, bytes } = await wireToolsOf("politie");
    expect(names).toEqual(source.tools.map((t) => t.name));
    expect(bytes).toBeLessThanOrEqual(BUDGETS.politie as number);
  });
  /**
   * Every tool and whether one of its code paths can run an observation query: a politie TypedDataSet query
   * (query.ts, politie_raw) or a CBS one through the cbs surface (population: 03759ned / Kerncijfers wijken en
   * buurten; hierarchy: Gebieden in Nederland), as cbs counts them.
   */
  const REACHES_OBSERVATIONS: Record<string, boolean> = {
    politie_tables: false, // catalog
    politie_table_info: false, // TableInfos, DataProperties, code lists
    politie_methodology: false, // TableInfos
    politie_find_region: false, // code lists and the WijkenEnBuurten GeoDetail search
    politie_crime_types: false, // code list
    politie_area: true, // hierarchy + population
    politie_address: true, // PDOK + hierarchy
    politie_crimes: true,
    politie_nuisance: true,
    politie_clearance: true,
    politie_response_times: true,
    politie_trend: true,
    politie_year_to_date: true,
    politie_breakdown: true,
    politie_ranking: true,
    politie_geojson: true,
    politie_neighbourhood_profile: true,
    politie_wanted: false, // api.politie.nl + PDOK
    politie_missing: false,
    politie_case: false,
    politie_news: false,
    politie_community_officer: false,
    politie_stations: false,
    politie_urgent: false,
    politie_raw: true, // TypedDataSet
  };
  test("deadline: 180 s exactly for the tools that can run an observation query, the default 60 s for the rest", () => {
    expect(Object.keys(REACHES_OBSERVATIONS).sort()).toEqual(source.tools.map((t) => t.name).sort());
    for (const t of source.tools) {
      if (REACHES_OBSERVATIONS[t.name]) expect(t.deadlineSeconds, t.name).toBe(180);
      else expect(t.deadlineSeconds, t.name).toBeUndefined();
    }
    expect(CBS_TIMEOUT_MS).toBe(120_000);
    expect(CBS_MAX_BYTES).toBe(256 * 1024 * 1024);
  });
});

describe("person data is never more than 1 h stale", () => {
  function rowsLike(pattern: string): Promise<CacheRow[]> {
    return h.session.run(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        const keys = (yield* store.query("politie", `SELECT key FROM entries WHERE key LIKE '${pattern}'`)) as { key: string }[];
        const out: CacheRow[] = [];
        for (const k of keys) {
          const row = yield* store.get("politie", k.key);
          if (row) out.push(row);
        }
        return out;
      }),
    );
  }
  /** Move stored rows `ageMs` into the past, keeping their fresh and stale spans. */
  function age(rows: readonly CacheRow[], ageMs: number): Promise<void> {
    const now = Date.now();
    return h.session.run(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        for (const r of rows) {
          const shift = now - ageMs - r.fetchedAt;
          yield* store.put("politie", { ...r, body: r.read()!, fetchedAt: r.fetchedAt + shift, freshUntil: r.freshUntil + shift, staleUntil: r.staleUntil + shift });
        }
      }),
    );
  }
  const DOWN = () => new Response("down", { status: 503 });

  test.each([
    ["politie_wanted", {}, "papi:%/v5/gezocht?%"],
    ["politie_missing", {}, "papi:%/v5/vermist?%"],
    ["politie_case", { uuid: uid("gz", 1) }, "papi:%/v5/gezocht-zaak?%"],
  ] as const)("%s: stored rows stand in for 1 h only", async (name, input, pattern) => {
    const first = await outcome(name, input);
    expect(first.isError).toBe(false);
    const stored = await rowsLike(pattern);
    expect(stored.length).toBeGreaterThan(0);
    // the row is kept until its 24 h fresh time ends; the 1 h fallback limit is the route's (checked below)
    for (const r of stored) expect(r.staleUntil - r.fetchedAt).toBe(Math.max(3_600_000, r.freshUntil - r.fetchedAt));
    // 50 min old and past its TTL (the case TTL, 24 h, is cut short here): the stored rows answer an upstream 503,
    // with a stale line
    await age(
      stored.map((r) => ({ ...r, freshUntil: r.fetchedAt + 1 })),
      50 * 60_000,
    );
    useRoute(DOWN);
    const stale = await outcome(name, input);
    expect(stale.isError).toBe(false);
    expect(stale.text).toBe(first.text);
    expect(stale.stale[0]).toMatch(/^stale: politie data from .*HTTP 503/);
    // 2 h old: an error, no stale answer
    await age(await rowsLike(pattern), 2 * 3_600_000);
    const gone = await outcome(name, input);
    expect(gone.isError).toBe(true);
    expect(gone.text).toContain("HTTP 503");
  });
});
