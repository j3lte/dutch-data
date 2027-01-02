/**
 * Data and analysis tools end to end against the fake (test/fixtures/politie): table choice per geo level, one
 * filtered request per query, padded keys, month sums, per-1000 rates from CBS population, rankings, maps, profile.
 */
import { describe, expect, setSystemTime, test } from "bun:test";
import { inputJsonSchema } from "../../../src/core/schema.ts";
import { source } from "../../../src/sources/politie/index.ts";
import type { FakeTable } from "../../fixtures/cbs/fake.ts";
import { fakePolitie, PDOK_YEARS } from "../../fixtures/politie/fake.ts";
import { T47008, T47013, T47022 } from "../../fixtures/politie/tables.ts";
import { drive, json, type FetchCall } from "../../support/effect.ts";
import { Effect } from "effect";
import { dim, props, tableStamp } from "../../../src/sources/politie/meta.ts";
import { TestClock } from "effect/testing";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { withDeadline } from "../../../src/core/deadline.ts";
import { Memo } from "../../../src/core/memo.ts";
import { CAP, CATALOG_TTL, DATA_TTL, META_TTL, rowsUrl, type Pol } from "../../../src/sources/politie/client.ts";
import { and } from "../../../src/lib/odata.ts";
import { periodFilter } from "../../../src/sources/politie/selection.ts";
import { checkFeedBudget, checkPartUrls, estimateRows, geoClause, MAX_ROWS, MAX_URL, splitRegions, useFeed } from "../../../src/sources/politie/query.ts";
import { call, h, inputError, outcome, useRoute, useSession } from "./harness.ts";

type Row = Record<string, unknown>;
useSession();

function dataCalls(): FetchCall[] {
  return h.calls.filter((c) => c.url.includes("/TypedDataSet"));
}

function decoded(c: FetchCall): string {
  return decodeURIComponent(c.url);
}

/** Every row has the same keys (TOON tabulates them). */
function uniform(rows: readonly Row[]): boolean {
  const first = JSON.stringify(Object.keys(rows[0] ?? {}).sort());
  return rows.every((r) => JSON.stringify(Object.keys(r).sort()) === first);
}

describe("registry", () => {
  test("tool names, read-only, described fields, cache bound, one raw tool", () => {
    expect(source.id).toBe("politie");
    expect(source.cacheMaxMb).toBe(25);
    expect(source.tools.length).toBe(25);
    for (const t of source.tools) {
      expect(t.readOnly).toBe(true);
      expect(t.name).toMatch(/^politie_[a-z_]+$/);
      const props = (inputJsonSchema(t.parameters).properties ?? {}) as Record<string, { description?: string }>;
      for (const [k, v] of Object.entries(props)) expect([t.name, k, (v.description ?? "").length > 10]).toEqual([t.name, k, true]);
    }
    expect(source.tools.filter((t) => t.raw).map((t) => t.name)).toEqual(["politie_raw"]);
    for (const n of ["politie_crimes", "politie_neighbourhood_profile", "politie_wanted"]) expect(source.tools.some((t) => t.name === n)).toBe(true);
  });
});

describe("politie_crimes", () => {
  test("two gemeenten × one category × one year: one padded request, uniform rows", async () => {
    const o = await call("politie_crimes", { regions: "Amsterdam,Utrecht", category: "1.1.1", period: "2025" });
    expect(o.tabel).toBe("47013NED");
    expect(o.bron).toBe("https://data.politie.nl/#/Politie/nl/dataset/47013NED/table");
    expect(o.rijen).toEqual([
      { regio: "Utrecht (gemeente)", code: "GM0344", soort: "1.1.1 Diefstal/inbraak woning", soortCode: "1.1.1", periode: "2025", geregistreerde_misdrijven: 2880, aangiften: 1440, internetaangiften: 288 },
      { regio: "Amsterdam", code: "GM0363", soort: "1.1.1 Diefstal/inbraak woning", soortCode: "1.1.1", periode: "2025", geregistreerde_misdrijven: 5760, aangiften: 2880, internetaangiften: 576 },
    ]);
    expect(dataCalls().length).toBe(1);
    const u = decoded(dataCalls()[0] as FetchCall);
    expect(u).toContain("(RegioS eq 'GM0344' or RegioS eq 'GM0363')");
    expect(u).toContain("SoortMisdrijf eq '1.1.1 '");
    expect(u).toContain("Perioden eq '2025JJ00'");
    expect(u).toContain("$select=ID,RegioS,SoortMisdrijf,Perioden,GeregistreerdeMisdrijven_1,Aangiften_2,Internetaangiften_3");
  });

  test("default: Nederland, total, latest month; null stays null", async () => {
    const o = await call("politie_crimes", {});
    expect(o.rijen).toEqual([{ regio: "Nederland", code: "NL01", soort: "Totaal misdrijven", soortCode: "0.0.0", periode: "2026-03", geregistreerde_misdrijven: 30000, aangiften: 15000, internetaangiften: 3000 }]);
    const a = await call<{ rijen: Row[] }>("politie_crimes", { regions: "GM0307", period: "2025-01" });
    expect(a.rijen[0]?.internetaangiften).toBeNull();
  });

  test("incomplete current year sums its months; 'alle' fetches every category without a category filter", async () => {
    const o = await call<{ rijen: Row[] }>("politie_crimes", { regions: "Amsterdam", category: "alle", period: "2026" });
    expect(o.rijen.length).toBe(7);
    expect(o.rijen[0]).toMatchObject({ soortCode: "0.0.0", periode: "2026 (t/m maart)", geregistreerde_misdrijven: 80 * 10 * 3 * 3 });
    expect(decoded(dataCalls()[0] as FetchCall)).not.toContain("SoortMisdrijf eq");
  });

  test("perInhabitant: inwoners of the period's year, rates per 1000; eenheid = sum of its gemeenten", async () => {
    const o = await call<{ rijen: Row[]; bevolking: string[] }>("politie_crimes", { regions: "Utrecht,RE05", period: "2025", perInhabitant: true });
    const gm = o.rijen.find((r) => r.code === "GM0344") as Row;
    expect(gm.inwoners).toBe(371_000);
    expect(gm.geregistreerde_misdrijven_per_1000).toBe(Math.round((1000 * 9600 * 100) / 371_000) / 100);
    const re = o.rijen.find((r) => r.code === "RE05") as Row;
    expect(re.inwoners).toBe(931_000 + 96_000);
    expect(o.bevolking).toEqual(["03759ned (Bevolking op 1 januari)"]);
    expect(uniform(o.rijen)).toBe(true);
  });

  test("a year beyond the population table takes the nearest year", async () => {
    const o = await call<{ rijen: Row[] }>("politie_crimes", { regions: "Amersfoort", period: "2026", perInhabitant: true });
    expect(o.rijen[0]?.inwoners).toBe(161_000);
  });

  test("woonplaats → 47015NED (Plaatsen is a plain Dimension)", async () => {
    const o = await call("politie_crimes", { regions: "Zwolle", period: "2025" });
    expect(o.tabel).toBe("47015NED");
    expect((o.rijen as Row[])[0]).toMatchObject({ regio: "Zwolle", code: "WP1182", geregistreerde_misdrijven: 20 * 10 * 2 * 12 });
  });

  test("wijk by name → monthly 47022; whole years → yearly 47018 (string topics skipped)", async () => {
    const m = await call<{ tabel: string; rijen: Row[] }>("politie_crimes", { regions: "Jordaan", period: "laatste:2" });
    expect(m.tabel).toBe("47022NED");
    expect(m.rijen.map((r) => r.periode)).toEqual(["2026-01", "2026-02"]);
    expect(m.rijen[0]?.regio).toBe("Jordaan");
    const y = await call<{ tabel: string; rijen: Row[] }>("politie_crimes", { regions: "WK0363AB,BU0363AB01", period: "2025", perInhabitant: true });
    expect(y.tabel).toBe("47018NED");
    expect(y.rijen.map((r) => [r.code, r.regio, r.inwoners])).toEqual([
      ["BU0363AB01", "Jordaan-Noord", 9000],
      ["WK0363AB", "Jordaan", 19355],
    ]);
    expect(Object.keys(y.rijen[0] as Row)).not.toContain("gemeentenaam");
    expect(decoded(dataCalls().at(-1) as FetchCall)).toContain("WijkenEnBuurten eq 'WK0363AB  '");
  });

  test("a buurt missing from the newest Kerncijfers takes last year's population", async () => {
    const o = await call<{ rijen: Row[]; bevolking: string[] }>("politie_crimes", { regions: "BU03440001", period: "2025", perInhabitant: true });
    expect(o.rijen[0]?.inwoners).toBe(2000);
    expect(o.bevolking).toEqual([
      "86358NED (Kerncijfers wijken en buurten 2026, inwoners 1 januari; the same population for every period)",
      "86165NED (Kerncijfers wijken en buurten 2025, inwoners 1 januari; the same population for every period)",
    ]);
  });

  test("input errors: ambiguous name, unknown name, mixed levels, bad period", async () => {
    const amb = await inputError("politie_crimes", { regions: "Bergen" });
    expect(amb.hint).toContain("GM0373");
    expect(amb.hint).toContain("GM0893");
    const none = await inputError("politie_crimes", { regions: "Atlantis" });
    expect(none.hint).toContain("politie_find_region");
    await inputError("politie_crimes", { regions: "Amsterdam,WK0363AB" });
    await inputError("politie_crimes", { regions: "Amsterdam", period: "2019" });
  });

  test("level resolves a name at one level", async () => {
    const o = await call<{ rijen: Row[] }>("politie_crimes", { regions: "Utrecht", level: "provincie", period: "2025" });
    expect(o.rijen[0]?.code).toBe("PV26");
  });

  test("names that look like codes or contain other names resolve to the right region", async () => {
    // RENKUM starts with RE but is a gemeente, not a politie-eenheid code
    const renkum = await call<{ rijen: Row[] }>("politie_crimes", { regions: "Renkum", period: "2025" });
    expect(renkum.rijen[0]).toMatchObject({ regio: "Renkum", code: "GM0274" });
    expect(decoded(dataCalls().at(-1) as FetchCall)).toContain("RegioS eq 'GM0274'");
    // Friesland = the provincie Fryslân, not the buurt Lemmer-Frieslandpark
    const fr = await call<{ rijen: Row[] }>("politie_crimes", { regions: "Friesland", period: "2025" });
    expect(fr.rijen[0]?.code).toBe("PV21");
    const re = await call<{ rijen: Row[] }>("politie_crimes", { regions: "re05", period: "2025" });
    expect(re.rijen[0]?.code).toBe("RE05");
  });

  test("a wijk name in several gemeenten fails with the candidates; a gemeente in brackets picks one", async () => {
    for (const input of [{ regions: "Centrum", level: "wijk" }, { regions: "Centrum" }]) {
      const e = await inputError("politie_crimes", { ...input, period: "2025" });
      expect(e.message).toContain("matches 2");
      expect(e.hint).toContain("Centrum in Amsterdam (WK036300)");
      expect(e.hint).toContain("Centrum in Alkmaar (WK036100)");
      expect(e.hint).toContain('"Centrum (Amsterdam)"');
    }
    const o = await call<{ rijen: Row[] }>("politie_crimes", { regions: "Centrum (Amsterdam)", period: "2025" });
    expect(o.rijen[0]).toMatchObject({ code: "WK036300", regio: "Centrum" });
    const wk = await call<{ rijen: Row[] }>("politie_crimes", { regions: "Centrum (Alkmaar)", level: "wijk", period: "2025" });
    expect(wk.rijen[0]?.code).toBe("WK036100");
    // a fragment-only match alone still resolves when the name is no gemeente/provincie
    const kop = await call<{ rijen: Row[] }>("politie_crimes", { regions: "zeedijk", period: "2025" });
    expect(kop.rijen[0]?.code).toBe("BU0363AE02");
  });

  test.each([
    // the gemeente in brackets wins over a gemeente with the same base name elsewhere (Rijswijk (ZH.), GM0603);
    // a village wijk and its same-named buurt: the wijk
    ["Rijswijk (Altena)", "WK195907"],
    ["Rijswijk (GM1959)", "WK195907"],
    // an exact wijk title, not the base-name gemeente
    ["Rijswijk (NB)", "WK195907"],
    // exact region titles and type suffixes keep working
    ["Rijswijk (ZH.)", "GM0603"],
    ["Rijswijk", "GM0603"],
    ["Utrecht (PV)", "PV26"],
    ["Utrecht (VR)", "GM0344"],
    ["Groningen (PV)", "PV20"],
    ["Amsterdam (RE)", "RE05"],
    ["Bergen (NH.)", "GM0373"],
    // without its dot too: the gemeente goes before the woonplaats "Bergen (NH)", as for "Utrecht"
    ["Bergen (NH)", "GM0373"],
    ["Bergen (L)", "GM0893"],
    ["Bergen (LI)", "GM0893"],
    ["Rijswijk (ZH)", "GM0603"],
    ["Utrecht (gemeente)", "GM0344"],
    ["Centrum (Alkmaar)", "WK036100"],
  ])("'Name (Gemeente)': %s → %s", async (regions, code) => {
    const o = await call<{ rijen: Row[] }>("politie_crimes", { regions, period: "2025" });
    expect(o.rijen[0]?.code).toBe(code);
  });

  test("the woonplaats with the name of a gemeente: by level", async () => {
    const o = await call<{ rijen: Row[] }>("politie_crimes", { regions: "Bergen (NH)", level: "woonplaats", period: "2025" });
    expect(o.rijen[0]?.code).toBe("WP3047");
  });

  test("the hint searches a name without its brackets: the town is called \"Bergen L\"", async () => {
    const e = await inputError("politie_crimes", { regions: "Bergen (L)", level: "woonplaats", period: "2025" });
    expect(e.hint).toContain('politie_find_region ("Bergen")');
  });

  test("the suffix of another provincie is no match", async () => {
    // level gemeente: no wijk "Rijswijk (NB)" can answer, and Rijswijk (ZH.) is another place
    const e = await inputError("politie_crimes", { regions: "Rijswijk (NB)", level: "gemeente", period: "2025" });
    expect(e.message).toContain('"Rijswijk (NB)"');
    const o = await call<{ rijen: Row[] }>("politie_crimes", { regions: "Rijswijk (Zuid-Holland)", level: "gemeente", period: "2025" });
    expect(o.rijen[0]?.code).toBe("GM0603");
  });

  test("'Name (Gemeente)' never falls back to a same-named region elsewhere", async () => {
    // Haren in the gemeente Groningen: its wijken/buurten, not the woonplaats Haren (WP3253) elsewhere; the input
    // already has the gemeente, so the hint offers codes only
    const haren = await inputError("politie_crimes", { regions: "Haren (Groningen)", period: "2025" });
    expect(haren.message).toBe('"Haren (Groningen)" matches 3 wijken/buurten');
    expect(haren.hint).toContain("Haren-West e.o. in Groningen (WK001417)");
    expect(haren.hint).toContain("Pass a code.");
    expect(haren.hint).not.toContain("brackets");
    // no Rijswijk in Amsterdam: an error, not Rijswijk (ZH.)
    const ams = await inputError("politie_crimes", { regions: "Rijswijk (Amsterdam)", period: "2025" });
    expect(ams.message).toContain('"Rijswijk"');
    expect(ams.message).toContain("GM0363");
    // a gemeente name that fits two gemeenten: ask for the code
    const bergen = await inputError("politie_crimes", { regions: "Centrum (Bergen)", period: "2025" });
    expect(bergen.hint).toContain("GM0373");
    expect(bergen.hint).toContain("GM0893");
    // the same with level wijk
    const wk = await call<{ rijen: Row[] }>("politie_crimes", { regions: "Rijswijk (Altena)", level: "wijk", period: "2025" });
    expect(wk.rijen[0]?.code).toBe("WK195907");
  });

  test("maxRows refuses regions × categories × periods before fetching", async () => {
    const n = dataCalls().length;
    // 2 regions × 7 categories × 12 months = 168
    const e = await inputError("politie_crimes", { regions: "Amsterdam,Utrecht", category: "alle", period: "laatste:12", maxRows: 100 });
    expect(e.message).toContain("up to 168 rows");
    expect(e.hint).toContain("one category");
    await inputError("politie_trend", { regions: "Amsterdam,Utrecht", category: "alle", maxRows: 20 });
    expect(dataCalls().length).toBe(n);
    const ok = await call<{ rijen: Row[] }>("politie_crimes", { regions: "Amsterdam,Utrecht", category: "alle", period: "laatste:12", maxRows: 168 });
    expect(ok.rijen.length).toBe(168);
  });

  test("a summed period with a month missing in the source is flagged", async () => {
    const o = await call<{ rijen: Row[]; onvolledig?: string[] }>("politie_crimes", { regions: "BU0363AB02", period: "2026" });
    expect(o.rijen[0]).toMatchObject({ periode: "2026 (t/m februari)", geregistreerde_misdrijven: 2 * 10 * 3 });
    expect(o.onvolledig).toEqual(["Jordaan-Zuid (BU0363AB02) 0.0.0 2026 (t/m februari): 1 of 2 months"]);
    const full = await call<{ onvolledig?: string[] }>("politie_crimes", { regions: "BU0363AB01", period: "2026" });
    expect(full.onvolledig).toBeUndefined();
  });

  test("laatste:0 is refused", async () => {
    const e = await inputError("politie_crimes", { period: "laatste:0" });
    expect(e.hint).toContain("months");
  });
});

describe("other datasets", () => {
  test("politie_nuisance: overlast types for a gemeente", async () => {
    const o = await call<{ tabel: string; rijen: Row[] }>("politie_nuisance", { regions: "Utrecht", category: "alle", period: "2025" });
    expect(o.tabel).toBe("47021NED");
    expect(o.rijen.map((r) => [r.soortCode, r.geregistreerde_overlast])).toEqual([
      ["0.0.0", 40 * 5 * 2 * 12],
      ["E33", 40 * 3 * 2 * 12],
      ["E35", 40 * 2 * 2 * 12],
      ["E38", 0],
    ]);
  });

  test("politie_clearance: summed months recompute the %, hidden ophelderingen stay null", async () => {
    const y = await call<{ rijen: Row[] }>("politie_clearance", { regions: "NL01", period: "2023" });
    expect(y.rijen[0]).toMatchObject({ geregistreerde_misdrijven: 120_000, ophelderingen: 30_000, ophelderingen_pct: 25 });
    const h = await call<{ rijen: Row[] }>("politie_clearance", { regions: "RE05", period: "2025" });
    expect(h.rijen[0]).toMatchObject({ periode: "2025 (t/m juni)", ophelderingen: null, ophelderingen_pct: null });
  });

  test("politie_response_times: no category dimension; % recomputed from buckets over summed months", async () => {
    const o = await call<{ tabel: string; rijen: Row[] }>("politie_response_times", { regions: "Utrecht,Amstelveen", period: "2026-01..2026-02" });
    expect(o.tabel).toBe("47008NED");
    expect(o.rijen.length).toBe(4);
    expect(Object.keys(o.rijen[0] as Row)).not.toContain("soort");
    // Jan–Mar: 80 + 40 + 80 meldingen, 64 + 24 + 64 within 15 minutes → 76 % (the mean of the monthly % is 73.3)
    const three = await call<{ rijen: Row[] }>("politie_response_times", { regions: "Amersfoort", period: "2026" });
    expect(three.rijen[0]).toMatchObject({ totaal: 200, reactietijd_0_tot_15_minuten: 152, reactietijd_0_tot_15_minuten_relatief: 76 });
  });
});

describe("analyses", () => {
  test("politie_trend: yearly series, % change, incomplete year without change", async () => {
    const o = await call<{ onderwerp: string; reeksen: { regio: string; jaren: Row[] }[] }>("politie_trend", { regions: "Amsterdam", category: "1.1.1" });
    expect(o.onderwerp).toBe("geregistreerde_misdrijven");
    expect(o.reeksen[0]?.jaren).toEqual([
      { jaar: "2024", waarde: 2880, verschilPct: null },
      { jaar: "2025", waarde: 5760, verschilPct: 100 },
      { jaar: "2026 (t/m maart)", waarde: 2160, verschilPct: null },
    ]);
  });

  test("politie_trend perInhabitant: the % change uses the rate", async () => {
    const o = await call<{ reeksen: { jaren: Row[] }[] }>("politie_trend", { regions: "GM0344", from: "2024", to: "2025", perInhabitant: true });
    const [a, b] = o.reeksen[0]?.jaren as [Row, Row];
    expect(a).toMatchObject({ jaar: "2024", inwoners: 370_000, per1000: 12.97 });
    expect(b).toMatchObject({ jaar: "2025", inwoners: 371_000, per1000: 25.88, verschilPct: 99.5 });
  });

  test("politie_year_to_date: January–latest month vs a year earlier, in one request", async () => {
    const o = await call<{ periode: Row; rijen: Row[] }>("politie_year_to_date", { regions: "Amsterdam" });
    expect(o.periode).toEqual({ nu: "2026-01..2026-03", vorig: "2025-01..2025-03", soort: "jaar tot nu toe" });
    expect(o.rijen).toEqual([{ regio: "Amsterdam", code: "GM0363", soort: "Totaal misdrijven", nu: 7200, vorig: 4800, verschil: 2400, verschilPct: 50 }]);
    expect(dataCalls().length).toBe(1);
    const r = await call<{ periode: Row; rijen: Row[] }>("politie_year_to_date", { regions: "Amsterdam", rolling: true, perInhabitant: true });
    expect(r.periode.nu).toBe("2025-04..2026-03");
    expect(r.rijen[0]).toMatchObject({ nu: 800 * 9 * 2 + 800 * 3 * 3, inwoners: 931_000 });
    await inputError("politie_year_to_date", { regions: "Amsterdam", dataset: "reactietijd", topic: "relatief" });
  });

  test("politie_year_to_date: a month without a value is unknown, not 0 (merged gemeente, gap)", async () => {
    // Amstelveen merged away at the end of 2025: no 2026 months; Amersfoort misses February 2026
    const t: FakeTable = {
      ...T47008,
      value(o) {
        const per = o.Perioden as string;
        if (o.RegioS === "GM0362" && per.startsWith("2026")) return null;
        if (o.RegioS === "GM0307" && per === "2026MM02") return null;
        return T47008.value?.(o) ?? null;
      },
    };
    useRoute(fakePolitie([t]));
    const o = await call<{ rijen: Row[]; onvolledig?: string[] }>("politie_year_to_date", { regions: "Amstelveen,Amersfoort,Amsterdam", dataset: "reactietijd", topic: "totaal" });
    const by = new Map(o.rijen.map((r) => [r.code, r]));
    // no month known: null, no −100 %
    expect(by.get("GM0362")).toMatchObject({ nu: null, vorig: 1 * (2 + 1 + 2), verschil: null, verschilPct: null });
    // 2 of 3 months: the sums are kept, but 2 months vs 3 is no change
    expect(by.get("GM0307")).toMatchObject({ nu: 40 * (2 + 2), vorig: 40 * (2 + 1 + 2), verschil: null, verschilPct: null });
    expect(by.get("GM0363")).toMatchObject({ nu: 300 * 5, vorig: 300 * 5, verschil: 0, verschilPct: 0 });
    // unknown is null, partial is flagged
    expect(o.onvolledig).toEqual(["Amersfoort (GM0307) nu: 2 of 3 months"]);
  });

  test("politie_breakdown: categories ranked with shares, total separate", async () => {
    const o = await call<{ regio: string; perioden: { periode: string; totaal: number; soorten: Row[] }[] }>("politie_breakdown", { region: "Utrecht", period: "2025", top: 2 });
    expect(o.regio).toBe("Utrecht (gemeente)");
    expect(o.perioden[0]?.totaal).toBe(9600);
    expect(o.perioden[0]?.soorten).toEqual([
      { code: "1.2.3", soort: "1.2.3 Diefstal van brom-, snor-, fietsen", waarde: 3840, aandeelPct: 40 },
      { code: "1.1.1", soort: "1.1.1 Diefstal/inbraak woning", waarde: 2880, aandeelPct: 30 },
    ]);
    await inputError("politie_breakdown", { region: "Amsterdam,Utrecht" });
    await inputError("politie_breakdown", { region: "Amsterdam", dataset: "reactietijd" });
  });

  test("politie_ranking: all gemeenten by prefix, junk areas dropped, absolute-count note", async () => {
    const o = await call<{ ranking: Row[]; filter: string; aantalGebieden: number; let: string }>("politie_ranking", { period: "2025", top: 3 });
    expect(o.filter).toBe("GM");
    expect(o.ranking.map((r) => r.code)).toEqual(["GM0363", "GM0344", "GM0307"]);
    expect(o.aantalGebieden).toBe(6);
    expect(o.let).toContain("perInhabitant");
    expect(decoded(dataCalls()[0] as FetchCall)).toContain("startswith(RegioS,'GM')");
  });

  test("politie_ranking within a provincie per inwoner (one population call for the member list)", async () => {
    const o = await call<{ ranking: Row[]; filter: string; minimumInwoners: number }>("politie_ranking", { within: "Utrecht (PV)", period: "2025", perInhabitant: true });
    expect(o.filter).toBe("Utrecht (PV)");
    expect(o.minimumInwoners).toBe(5000);
    expect(o.ranking).toEqual([
      { rang: 1, regio: "Utrecht (gemeente)", code: "GM0344", nu: 9600, inwoners: 371_000, per1000: 25.88 },
      { rang: 2, regio: "Amersfoort", code: "GM0307", nu: 2400, inwoners: 161_000, per1000: 14.91 },
    ]);
    const asc = await call<{ ranking: Row[] }>("politie_ranking", { within: "Midden-Nederland (RE)", period: "2025", perInhabitant: true, ascending: true });
    expect(asc.ranking.map((r) => r.code)).toEqual(["GM0307", "GM0344"]);
  });

  test("politie_ranking compareTo: risers by %, minBase on the earlier period", async () => {
    const o = await call<{ ranking: Row[]; periode: Row; minimumBasis: number }>("politie_ranking", { level: "provincie", period: "2025", compareTo: "2024", top: 1 });
    expect(o.periode).toEqual({ nu: ["2025"], vorig: ["2024"] });
    expect(o.minimumBasis).toBe(20);
    expect(o.ranking[0]).toMatchObject({ vorig: expect.any(Number), verschilPct: 100 });
    // straatroof 2024: Amsterdam 960, Utrecht 480, Amersfoort 120 → only the first two reach minBase 200
    const hi = await call<{ ranking: Row[] }>("politie_ranking", { level: "gemeente", category: "1.4.6", period: "2025", compareTo: "2024", minBase: 200 });
    expect(hi.ranking.map((r) => r.code).sort()).toEqual(["GM0344", "GM0363"]);
  });

  test("politie_ranking and politie_geojson rank one category: 'alle' is the total, never the total plus its sub-types", async () => {
    const total = await call<{ ranking: Row[]; soort: string }>("politie_ranking", { level: "provincie", period: "2025" });
    const alle = await call<{ ranking: Row[]; soort: string }>("politie_ranking", { level: "provincie", period: "2025", category: "alle" });
    expect(alle.soort).toBe("Totaal misdrijven");
    // Noord-Holland 2025: 150 × 10 (total) × 2 (year) × 12 months, not the sum over every category
    expect(alle.ranking[0]).toMatchObject({ code: "PV27", nu: 150 * 10 * 2 * 12 });
    expect(alle.ranking).toEqual(total.ranking);
    // one category by fragment: named in `soort`
    const one = await call<{ ranking: Row[]; soort: string }>("politie_ranking", { level: "provincie", period: "2025", category: "straatroof" });
    expect(one.soort).toBe("1.4.6 Straatroof");
    expect(one.ranking[0]).toMatchObject({ code: "PV27", nu: 150 * 1 * 2 * 12 });
    const map = await call<{ metadata: Row; features: { properties: Row }[] }>("politie_geojson", { level: "provincie", period: "2025", category: "alle" });
    expect(map.metadata.soort).toBe("Totaal misdrijven");
    expect(map.features.find((f) => f.properties.code === "PV27")?.properties.waarde).toBe(150 * 10 * 2 * 12);
  });

  test("politie_ranking and politie_geojson refuse a category spec of several types, before fetching data", async () => {
    const n = dataCalls().length;
    const prefix = await inputError("politie_ranking", { level: "provincie", period: "2025", category: "1.4" });
    expect(prefix.message).toBe('category "1.4" matches 2 types; areas are compared on one');
    expect(prefix.hint).toContain("1.4.5 Mishandeling");
    expect(prefix.hint).toContain("1.4.6 Straatroof");
    await inputError("politie_ranking", { level: "provincie", period: "2025", category: "diefstal" });
    await inputError("politie_ranking", { level: "provincie", period: "2025", category: "1.1.1,1.2.3" });
    await inputError("politie_geojson", { level: "provincie", period: "2025", category: "1.4" });
    expect(dataCalls().length).toBe(n);
  });

  test("politie_ranking buurten within a gemeente: titles + gemeente for the shown rows only", async () => {
    const o = await call<{ tabel: string; ranking: Row[]; filter: string }>("politie_ranking", { level: "buurt", within: "Amsterdam", period: "2025", top: 2 });
    expect(o.tabel).toBe("47018NED");
    expect(o.filter).toBe("BU0363");
    expect(o.ranking).toEqual([
      { rang: 1, regio: "Jordaan-Noord", code: "BU0363AB01", nu: 960, gemeente: "Amsterdam" },
      { rang: 2, regio: "Kop Zeedijk", code: "BU0363AE02", nu: 720, gemeente: "Amsterdam" },
    ]);
    const titleCalls = h.calls.filter((c) => c.url.includes("/WijkenEnBuurten") && decoded(c).includes("Key eq"));
    expect(titleCalls.length).toBe(1);
  });

  test("politie_ranking buurten per inwoner drop small buurten", async () => {
    const o = await call<{ ranking: Row[]; minimumInwoners: number }>("politie_ranking", { level: "buurt", within: "Amsterdam", period: "2025", perInhabitant: true });
    expect(o.minimumInwoners).toBe(500);
    expect(o.ranking.map((r) => r.code)).toEqual(["BU0363AB01"]);
  });

  test("politie_ranking reactietijd %: weighed by meldingen, small gemeenten dropped", async () => {
    const o = await call<{ ranking: Row[]; minimumBasis: number }>("politie_ranking", { dataset: "reactietijd", topic: "relatief", period: "2025", ascending: true });
    expect(o.minimumBasis).toBe(20);
    expect(o.ranking.map((r) => [r.code, r.nu])).toEqual([
      ["GM0307", 70],
      ["GM0363", 75],
      ["GM0344", 80],
    ]);
  });

  test("politie_ranking: a % over several periods is the share of the summed counts, not a sum of percentages", async () => {
    // Jan–Mar 2026 (each month its own label): GM0344 430/500, GM0307 152/200, GM0363 1215/1500; Amstelveen base 5 < 20
    const want = [
      ["GM0307", 76, 200],
      ["GM0363", 81, 1500],
      ["GM0344", 86, 500],
    ];
    for (const period of ["laatste:3", "2026"]) {
      const o = await call<{ ranking: Row[]; aantalGebieden: number; minimumBasis: number }>("politie_ranking", { dataset: "reactietijd", topic: "relatief", period, ascending: true });
      expect([period, o.ranking.map((r) => [r.code, r.nu, r.basis])]).toEqual([period, want]);
      expect(o.aantalGebieden).toBe(3);
      expect(o.minimumBasis).toBe(20);
    }
    // ophelderingen_pct: 25 % in each year stays 25 % over two years
    const oph = await call<{ ranking: Row[] }>("politie_ranking", { dataset: "opheldering", level: "eenheid", topic: "ophelderingen_pct", period: "2023,2024" });
    expect(oph.ranking.map((r) => [r.code, r.nu])).toEqual([
      ["RE03", 25],
      ["RE05", 25],
    ]);
  });

  test("politie_ranking: a % topic without known counts is refused over more than one period", async () => {
    const t: FakeTable = {
      ...T47008,
      measures: [...T47008.measures, { id: "Reactietijd15Tot30MinutenRelatief_4", title: "Reactietijd 15 tot 30 minuten, relatief", unit: "%", type: "Double" }],
    };
    useRoute(fakePolitie([t]));
    const e = await inputError("politie_ranking", { dataset: "reactietijd", topic: "15 tot 30", period: "laatste:3" });
    expect(e.message).toContain("can't be combined");
    const one = await call<{ ranking: Row[] }>("politie_ranking", { dataset: "reactietijd", topic: "15 tot 30", period: "2026-01" });
    expect(one.ranking.length).toBe(4);
  });

  test("politie_trend: a % topic gets a value for the incomplete current year", async () => {
    const o = await call<{ reeksen: { code: string; jaren: Row[] }[] }>("politie_trend", { regions: "Amersfoort", dataset: "reactietijd", topic: "relatief", from: "2025" });
    expect(o.reeksen[0]?.jaren).toEqual([
      { jaar: "2025", waarde: 70, verschilPct: null },
      { jaar: "2026 (t/m maart)", waarde: 76, verschilPct: null },
    ]);
  });

  test("politie_trend: wijken with the same name stay separate series", async () => {
    const o = await call<{ reeksen: { regio: string; code: string; jaren: Row[] }[] }>("politie_trend", { regions: "WK036300,WK036100", from: "2024", to: "2025" });
    expect(o.reeksen.map((r) => [r.regio, r.code, r.jaren.length])).toEqual([
      ["Centrum", "WK036300", 2],
      ["Centrum", "WK036100", 2],
    ]);
  });

  test("politie_ranking input errors", async () => {
    await inputError("politie_ranking", { level: "provincie", within: "Utrecht (PV)" });
    await inputError("politie_ranking", { within: "Amsterdam" });
    await inputError("politie_ranking", { level: "woonplaats", perInhabitant: true });
  });

  test("politie_geojson: boundaries joined to values, rounded, capped by value", async () => {
    const o = await call<{ type: string; metadata: Row; features: { geometry: { coordinates: number[][][] }; properties: Row }[] }>("politie_geojson", {
      within: "Utrecht (PV)",
      period: "2025",
      perInhabitant: true,
    });
    expect(o.type).toBe("FeatureCollection");
    expect(o.features.map((f) => f.properties)).toEqual([
      { code: "GM0344", naam: "Utrecht", waarde: 9600, inwoners: 371_000, per1000: 25.88 },
      { code: "GM0307", naam: "Amersfoort", waarde: 2400, inwoners: 161_000, per1000: 14.91 },
    ]);
    expect(o.metadata).toMatchObject({ tabel: "47013NED", features: 2, featuresTotaal: 2, zonderWaarde: 0, precisie: 3, minimumInwonersVoorPer1000: 5000 });
    // boundaries of the newest PDOK release, found by probing (cached: no probe on the next call)
    expect(o.metadata.grenzen).toBe(`https://service.pdok.nl/cbs/gebiedsindelingen/${PDOK_YEARS.gebiedsindelingen} (gemeente_gegeneraliseerd)`);
    const ring = o.features[0]?.geometry.coordinates[0] as number[][];
    for (const [x = 0, y = 0] of ring) {
      expect(Math.round(x * 1000) / 1000).toBe(x);
      expect(Math.round(y * 1000) / 1000).toBe(y);
    }
    // 401 vertices upstream
    expect(ring.length).toBeLessThan(300);
    expect(ring.length).toBeGreaterThan(4);

    const capped = await call<{ metadata: Row; features: { properties: Row }[] }>("politie_geojson", { level: "buurt", within: "Amsterdam", period: "2025", maxFeatures: 2 });
    expect(capped.features.map((f) => f.properties.code)).toEqual(["BU0363AB01", "BU0363AE02"]);
    expect(capped.metadata).toMatchObject({ features: 2, featuresTotaal: 3 });
    expect(capped.metadata.grenzen).toBe(`https://service.pdok.nl/cbs/wijkenbuurten/${PDOK_YEARS.wijkenbuurten} (buurten)`);
    const probes = h.calls.filter((c) => c.url.includes("GetCapabilities")).length;
    await call("politie_geojson", { level: "provincie", period: "2025" });
    expect(h.calls.filter((c) => c.url.includes("GetCapabilities")).length).toBe(probes);
    expect(String(capped.metadata.let)).toContain("Afgekapt");
    await inputError("politie_geojson", { level: "buurt" });
    await inputError("politie_geojson", { level: "eenheid" });
  });

  test("politie_neighbourhood_profile: buurt vs wijk vs gemeente over the same 12 months, top types, wijkagent", async () => {
    const o = await call<Row>("politie_neighbourhood_profile", { location: "Dam 1, Amsterdam" });
    expect(o.locatie).toBe("Dam 1, 1012JS Amsterdam");
    expect(o.periode12m).toBe("2025-03..2026-02");
    const v = o.vergelijking as Row[];
    expect(v.map((x) => [x.code, x.inwoners])).toEqual([
      ["BU0363AE02", 400],
      ["WK0363AE", 4000],
      ["GM0363", 931_000],
    ]);
    // 10 months of 2025 (×2) and 2 of 2026 (×3), total factor 10
    expect(v[0]?.misdrijven12m).toBe(3 * 10 * (10 * 2 + 2 * 3));
    expect(o.let).toContain("Weinig inwoners");
    expect((o.misdrijvenBuurt as Row).top).toEqual([
      { soort: "Diefstal van brom-, snor-, fietsen", aantal: 288 },
      { soort: "Diefstal/inbraak woning", aantal: 216 },
      { soort: "Mishandeling", aantal: 144 },
      { soort: "Straatroof", aantal: 72 },
    ]);
    expect((o.overlastBuurt as Row).totaal).toBe(3 * 5 * 2 * 12);
    expect(o.wijkagenten).toEqual([{ naam: "Agent Dam", werkgebied: "Wallen Noord", url: "https://www.politie.nl/mijn-buurt/wijkagenten/dam" }]);
    await inputError("politie_neighbourhood_profile", { location: "Utrecht" });
  });

  test("politie_neighbourhood_profile without the wijkagenten: unknown and said so, not none", async () => {
    const full = fakePolitie();
    useRoute((u) => (u.pathname === "/v4/wijkagenten" ? json({ iterator: { total: 3 } }) : full(u)));
    const o = await call<Row>("politie_neighbourhood_profile", { location: "Dam 1, Amsterdam" });
    expect(o.wijkagenten).toBeNull();
    expect(o.let).toContain("De wijkagenten konden niet worden opgehaald");
    expect(o.vergelijking).toHaveLength(3);
  });

  test("politie_neighbourhood_profile in January: last year's published months, labelled as incomplete", async () => {
    setSystemTime(new Date("2027-01-01T10:00:00Z"));
    const o = await call<Row>("politie_neighbourhood_profile", { location: "Dam 1, Amsterdam" });
    const crimes = o.misdrijvenBuurt as { periode: string; top: Row[] };
    expect(crimes.periode).toMatch(/^2026 \(t\/m \w+\)$/);
    // the fixture has 2 months of 2026 (×3) against 12 of 2025 (×2): 2·3 / 12·2 of the whole year's 288
    expect(crimes.top[0]).toEqual({ soort: "Diefstal van brom-, snor-, fietsen", aantal: 72 });
    expect((o.overlastBuurt as Row).periode).toMatch(/^2026 \(t\/m \w+\)$/);
  });
});

describe("transport", () => {
  test("the ODataApi row cap falls back to the ODataFeed pages", async () => {
    // 4 buurten × 7 categories × 26 months = 728 rows, over the fake's cap of 500 for 47022NED
    const regions = "BU0363AB01,BU0363AB02,BU0363AE02,BU03440001";
    const o = await call<{ rijen: Row[] }>("politie_crimes", { regions, category: "alle", period: "laatste:26", maxRows: 1000 });
    expect(o.rijen.length).toBe(728);
    const feed = h.calls.filter((c) => c.url.includes("/ODataFeed/"));
    expect(feed.length).toBeGreaterThan(1);
  });

  test("query results are cached: a repeat call makes no data request", async () => {
    await call("politie_crimes", { regions: "Amsterdam", period: "2025" });
    const n = h.calls.length;
    await call("politie_crimes", { regions: "Amsterdam", period: "2025" });
    expect(h.calls.length).toBe(n);
  });

  test("upstream failure → isError result", async () => {
    useRoute(() => json({ "odata.error": { message: { value: "boom" } } }, 503));
    const r = await outcome("politie_crimes", { regions: "GM0363" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("politie upstream error");
  });
});

describe("cached summed cells", () => {
  /** Every stored politie cache entry whose key starts with `prefix`, its text. */
  function stored(prefix: string): Promise<{ key: string; text: string }[]> {
    return h.session.run(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        const keys = ((yield* store.query("politie", "SELECT key FROM entries")) as { key: string }[]).filter((k) => k.key.startsWith(prefix));
        const out: { key: string; text: string }[] = [];
        for (const k of keys) out.push({ key: k.key, text: (yield* store.get("politie", k.key))?.read() ?? "" });
        return out;
      }),
    );
  }
  const BUURTEN = "BU0363AB01,BU0363AB02,BU0363AE02,BU03440001";

  test("characterisation: an incomplete year sums its months into the same rows, cold and from the cache", async () => {
    const cold = await call<{ rijen: Row[] }>("politie_crimes", { regions: BUURTEN, category: "alle", period: "2026" });
    const warm = await call<{ rijen: Row[] }>("politie_crimes", { regions: BUURTEN, category: "alle", period: "2026" });
    expect(cold.rijen.length).toBe(28);
    // recorded before the change: the sums of the raw rows
    expect(cold.rijen[0]).toEqual({ regio: "Domplein-Neude", code: "BU03440001", soort: "Totaal misdrijven", soortCode: "0.0.0", periode: "2026 (t/m februari)", geregistreerde_misdrijven: 300 });
    expect(cold.rijen[1]).toMatchObject({ soortCode: "1.1.1", geregistreerde_misdrijven: 90 });
    expect(warm).toEqual(cold);
    // a partial sum (a month missing) is still flagged from the cached cells
    const r = await call<{ onvolledig: string[]; ranking: Row[] }>("politie_ranking", { level: "buurt", within: "Amsterdam", period: "2026", top: 3 });
    const again = await call<{ onvolledig: string[]; ranking: Row[] }>("politie_ranking", { level: "buurt", within: "Amsterdam", period: "2026", top: 3 });
    expect(r.onvolledig).toEqual(["Jordaan-Zuid (BU0363AB02)"]);
    expect(r.ranking.map((x) => [x.code, x.nu])).toEqual([["BU0363AB01", 240], ["BU0363AE02", 180]]);
    expect(again).toEqual(r);
  });

  test("summed cells stay 30 days fresh and are a fallback for a day more", async () => {
    await call("politie_crimes", { regions: BUURTEN, category: "alle", period: "2026" });
    const rows = await h.session.run(
      Effect.flatMap(CacheStore, (st) => st.query("politie", "SELECT (fresh_until - fetched_at)/1000 AS fresh, (stale_until - fetched_at)/1000 AS stale FROM entries WHERE key LIKE 'cells:%'")),
    );
    expect(rows).toEqual([{ fresh: 30 * 86_400, stale: 31 * 86_400 }]);
  });

  test("without a real stamp (catalog down) the cells keep the old lifetime: 1 day fresh, the default fallback", async () => {
    const ok = fakePolitie();
    useRoute((u) => (u.pathname.includes("ODataCatalog") ? new Response("down", { status: 500 }) : ok(u)));
    await call("politie_crimes", { regions: BUURTEN, category: "alle", period: "2026" });
    const rows = await h.session.run(
      Effect.flatMap(CacheStore, (st) => st.query("politie", "SELECT key, (fresh_until - fetched_at)/1000 AS fresh, (stale_until - fetched_at)/1000 AS stale FROM entries WHERE key LIKE 'cells:%'")),
    );
    expect(rows).toEqual([{ key: expect.stringMatching(/^cells:\?:/), fresh: 86_400, stale: 30 * 86_400 }]);
  });

  test("the cached value for a monthly query holds one cell per region and category, not the raw rows", async () => {
    await call("politie_crimes", { regions: BUURTEN, category: "alle", period: "2026" });
    expect((await stored("rows:")).filter((r) => r.key.includes("TypedDataSet"))).toEqual([]);
    const cells = (await stored("cells:")).filter((r) => r.key.includes("TypedDataSet"));
    expect(cells.length).toBe(1);
    // 4 buurten × 7 categories = 28 cells for 84 raw rows (3 months)
    expect((JSON.parse(cells[0]?.text ?? "null") as { entries: unknown[] }).entries.length).toBe(28);
  });

  describe("keys follow the table's Modified stamp", () => {
    const republished = (o: Partial<FakeTable>): FakeTable => ({ ...T47013, modified: "2026-12-15", ...o });
    const crimes = () => call<{ rijen: Row[] }>("politie_crimes", { regions: "Utrecht", category: "1.1.1", period: "2025" });
    const dataCalls = () => h.calls.filter((c) => c.url.includes("/TypedDataSet")).length;
    /** Move the TestClock past the 12 h catalog TTL, short of the 24 h data TTL. */
    const pastCatalogTtl = () => h.session.run(TestClock.adjust("13 hours"));

    test("the same stamp: data stays cached past the catalog's 12 h", async () => {
      useRoute(fakePolitie([republished({})]));
      await crimes();
      await pastCatalogTtl();
      h.calls.length = 0;
      await crimes();
      expect(dataCalls()).toBe(0);
    });

    test("a new stamp in the catalog: old cells are not served, new topic names show", async () => {
      useRoute(fakePolitie([republished({})]));
      const before = await crimes();
      await pastCatalogTtl();
      useRoute(fakePolitie([republished({ time: "09:30:00", measures: T47013.measures.map((m) => (m.id === "GeregistreerdeMisdrijven_1" ? { ...m, title: "Misdrijven (herzien)" } : m)) })]));
      const after = await crimes();
      expect(dataCalls()).toBeGreaterThan(0);
      expect((await stored("cells:")).length).toBe(2); // one entry per published stamp
      expect(Object.keys(before.rijen[0] ?? {})).toContain("geregistreerde_misdrijven");
      expect(Object.keys(after.rijen[0] ?? {})).toContain("misdrijven_herzien");
      expect(Object.keys(after.rijen[0] ?? {})).not.toContain("geregistreerde_misdrijven");
    });

    test("a regions list too long for one URL: parts of at most MAX_URL, each cells key stamped, same rows and onvolledig in any order", async () => {
      // two buurten missing February, listed in the table in reverse code order: table order ≠ sorted part order
      const gap = (code: string) => (o: { WijkenEnBuurten?: unknown; Perioden?: unknown; Measure?: unknown }) =>
        o.WijkenEnBuurten === code && o.Perioden === "2026MM02" && o.Measure === "GeregistreerdeMisdrijven_1";
      const wb = T47022.dims.map((d) => (d.id === "WijkenEnBuurten" ? { ...d, codes: [{ id: "BU9999ZZ99", title: "Zuid" }, { id: "BU0100AA01", title: "Noord" }, ...d.codes] } : d));
      const table: FakeTable = {
        ...T47022,
        modified: "2026-12-15",
        time: "09:30:00",
        dims: wb,
        value: (o) => (gap("BU9999ZZ99")(o) || gap("BU0100AA01")(o) ? null : (T47022.value?.(o) ?? 1)),
      };
      useRoute(fakePolitie([table]));
      const fillers = Array.from({ length: 179 }, (_, i) => `BU0344${String(i + 100).padStart(4, "0")}`);
      const codes = ["BU9999ZZ99", "BU0100AA01", ...fillers];
      const ask = (regions: string[]) => call<{ rijen: Row[]; onvolledig?: string[] }>("politie_crimes", { regions: regions.join(","), period: "2026", maxRows: 1000 });
      const alone = await ask(["BU9999ZZ99", "BU0100AA01"]);
      expect(alone.onvolledig?.length).toBe(2);
      h.calls.length = 0;
      const split = await ask(codes);
      const data = h.calls.filter((c) => c.url.includes("/TypedDataSet"));
      expect(data.length).toBeGreaterThan(1);
      for (const c of data) expect(c.url.length).toBeLessThanOrEqual(MAX_URL);
      const keys = (await stored("cells:")).map((r) => r.key);
      for (const k of keys) expect(k).toStartWith("cells:2026-12-15T09:30:00:");
      // the table lists BU9999ZZ99 first: one request would too, though the parts run in code order
      expect(split.rijen).toEqual(alone.rijen);
      expect(split.onvolledig).toEqual(alone.onvolledig);
      const reversed = await ask([...codes].reverse());
      expect(reversed.rijen).toEqual(split.rijen);
      expect(reversed.onvolledig).toEqual(split.onvolledig);
    });

    test("one region over a 179-month period and many categories: refused with a hint, no data request", async () => {
      const months = Array.from({ length: 179 }, (_, i) => ({ id: `${2012 + Math.floor(i / 12)}MM${String((i % 12) + 1).padStart(2, "0")}`, title: `m${i}` }));
      const extra = [1, 2, 3, 4, 5, 6].map((n) => ({ id: `9.1.${n}`, title: `9.1.${n} Extra ${n}` }));
      const dims = T47022.dims.map((d) => (d.id === "Perioden" ? { ...d, codes: months } : d.id === "SoortMisdrijf" ? { ...d, codes: [...d.codes, ...extra] } : d));
      useRoute(fakePolitie([{ ...T47022, dims }]));
      const e = await inputError("politie_crimes", { regions: "BU0363AB01", category: "1.1.1,1.2.3,1.4.5,1.4.6,3.9.1,2.6.10,9.1.1,9.1.2,9.1.3,9.1.4", period: "2012-01..2026-11" });
      expect(e.message).toMatch(/the request would be \d+ characters, the host limit is about 8 000/);
      expect(e.hint).toContain("fewer months");
      expect(h.calls.filter((c) => c.url.includes("/TypedDataSet"))).toEqual([]);
    });

    test("a failing catalog on a cold cache: props and dim still load, under the sentinel stamp", async () => {
      const ok = fakePolitie();
      useRoute((u) => (u.pathname.includes("ODataCatalog") ? json({ "odata.error": { message: { value: "down" } } }, 400) : ok(u)));
      const run = <A>(e: Pol<A>) => h.session.run(drive(e));
      expect((await run(props("47013NED"))).length).toBeGreaterThan(0);
      expect((await run(dim("47013NED", "RegioS"))).length).toBeGreaterThan(0);
      expect(await run(tableStamp("47013NED"))).toBe("?");
      expect((await stored("props:")).map((r) => r.key)).toEqual(["props:47013NED@?"]);
    });

    test("a catalog that keeps failing is asked once per minute, not once per stamp lookup", async () => {
      const ok = fakePolitie();
      useRoute((u) => (u.pathname.includes("ODataCatalog") ? new Response("down", { status: 500 }) : ok(u)));
      const catalogCalls = () => h.calls.filter((c) => c.url.includes("ODataCatalog")).length;
      const run = <A>(e: Pol<A>) => h.session.run(drive(e));
      expect(await run(tableStamp("47013NED"))).toBe("?");
      const one = catalogCalls();
      expect(one).toBeGreaterThan(0);
      // a whole tool call looks the stamp up many times (query, props, dims, titles): no new catalog request
      await crimes();
      expect(await run(tableStamp("47022NED"))).toBe("?");
      expect(catalogCalls()).toBe(one);
      // after the minute it is tried again
      await h.session.run(TestClock.adjust("61 seconds"));
      await run(tableStamp("47013NED"));
      expect(catalogCalls()).toBe(2 * one);
    });

    test("a catalog call that a deadline cut is not remembered: the next call asks again", async () => {
      const ok = fakePolitie();
      let catalogs = 0;
      useRoute((u) => (u.pathname.includes("ODataCatalog") && ++catalogs === 1 ? new Promise<Response>(() => {}) : ok(u)));
      const run = <A>(e: Pol<A>) => h.session.run(drive(e));
      expect(await h.session.run(drive(tableStamp("47013NED").pipe(withDeadline("t", 12))))).toBe("?");
      expect(await run(tableStamp("47013NED"))).not.toBe("?");
    });

    test("a catalog load that a deadline cut fails with that error, so a shared load can run it again for a longer caller", async () => {
      const ok = fakePolitie();
      useRoute((u) => (u.pathname.includes("ODataCatalog") ? new Promise<Response>(() => {}) : ok(u)));
      const failures: unknown[] = [];
      const memo: Parameters<typeof Memo.of>[0] = { get: (_key, _ttl, load) => load.pipe(Effect.tapError((e) => Effect.sync(() => failures.push(e)))) };
      expect(await h.session.run(drive(tableStamp("47013NED").pipe(withDeadline("t", 12), Effect.provideService(Memo, memo))))).toBe("?");
      expect(failures).toMatchObject([{ _tag: "UpstreamError", reason: "deadline" }]);
    });

    test("a table absent from the catalog gets the sentinel stamp", async () => {
      expect(await h.session.run(drive(tableStamp("99999NED")))).toBe("?");
    });

    test("TTLs: data 30 days (the stamp is in the key), metadata 7 days, catalog 12 h", () => {
      expect([DATA_TTL, META_TTL, CATALOG_TTL]).toEqual([30 * 86_400, 7 * 86_400, 12 * 3_600]);
    });
  });

  test("the same regions in another order hit the cache; the output follows table order whatever the input order", async () => {
    const a = await call<{ rijen: Row[] }>("politie_crimes", { regions: "BU0363AB01,BU03440001", category: "1.1.1", period: "2025" });
    const n = h.calls.length;
    const b = await call<{ rijen: Row[] }>("politie_crimes", { regions: "BU03440001,BU0363AB01", category: "1.1.1", period: "2025" });
    expect(h.calls.slice(n).filter((c) => c.url.includes("/TypedDataSet"))).toEqual([]);
    // the rows come in table order whatever the order asked for
    expect(b).toEqual(a);
  });

  test("a nationwide buurt query over many months is refused with a hint", async () => {
    const e = await inputError("politie_ranking", { level: "buurt", period: "laatste:12" });
    expect(e.message).toContain("rows");
    expect(e.hint).toContain("within");
    expect(e.hint).toContain("complete year");
    expect(dataCalls()).toEqual([]);
  });

  test("not refused: nationwide wijk over months, a listed-region query, a nationwide buurt complete year", async () => {
    await call("politie_ranking", { level: "wijk", period: "laatste:12" });
    await call("politie_crimes", { regions: BUURTEN, category: "alle", period: "laatste:12" });
    await call("politie_ranking", { level: "buurt", period: "2025" });
    expect(dataCalls().length).toBeGreaterThan(0);
  });
});

describe("straight to the feed", () => {
  const apiData = () => dataCalls().filter((c) => c.url.includes("/ODataApi/"));
  const feedData = () => dataCalls().filter((c) => c.url.includes("/ODataFeed/"));

  test("a nationwide buurt query (estimated over 10 000 rows) makes no ODataApi data request", async () => {
    await call("politie_ranking", { level: "buurt", period: "2025" });
    expect(apiData()).toEqual([]);
    expect(feedData().length).toBeGreaterThan(0);
  });

  test("a nationwide wijk query over several months (3 500 × 4 months) goes to the feed too", async () => {
    await call("politie_ranking", { level: "wijk", period: "laatste:4" });
    expect(apiData()).toEqual([]);
    expect(feedData().length).toBeGreaterThan(0);
  });

  test("a small query stays on the ODataApi", async () => {
    await call("politie_crimes", { regions: "Amsterdam", period: "2025" });
    expect(apiData().length).toBe(1);
    expect(feedData()).toEqual([]);
  });

  test.each([
    ["exactly 10 000 estimated rows stays on the ODataApi", 10_000, false],
    ["10 001 goes to the feed", 10_001, true],
  ])("%s", (_n, rows, feed) => {
    // 1 category, 1 period key: the estimate is the number of regions
    const geos = Array.from({ length: rows }, (_, i) => ({ code: `BU${i}`, naam: "", kind: "BU" }));
    expect(useFeed({ geos }, 1, null)).toBe(feed);
  });
});

describe("request URL length", () => {
  const months = Array.from({ length: 179 }, (_, i) => `${2012 + Math.floor(i / 12)}MM${String(i % 12 + 1).padStart(2, "0")}`);
  // the longest list of buurt codes a 2 000-character `regions` argument holds ("BU03440001," = 11 characters)
  const geos = Array.from({ length: 181 }, (_, i) => ({ code: `BU0344${String(i).padStart(4, "0")}`, naam: "", kind: "BU" }));
  const base = { ds: "misdrijven" as const };
  const urlOf = (part: { geos?: typeof geos }): string =>
    rowsUrl("47022NED", "TypedDataSet", { $filter: and(geoClause("WijkenEnBuurten", { ...base, ...part }), periodFilter(months)), $select: "WijkenEnBuurten,SoortMisdrijf,Perioden,GeregistreerdeMisdrijven_1" });

  test("181 buurten × 179 months in one request is over the host limit (reproduced: about 14 KB, dataderden refuses 8 069)", () => {
    expect(urlOf({ geos }).length).toBeGreaterThan(14_000);
    expect(MAX_URL).toBeLessThan(8_069);
  });

  test("the regions are split so every request URL is within MAX_URL, covering each region once", () => {
    const parts = splitRegions({ ...base, geos }, urlOf);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(urlOf(p).length).toBeLessThanOrEqual(MAX_URL);
    expect(parts.flatMap((p) => (p.geos ?? []).map((g) => g.code)).sort()).toEqual(geos.map((g) => g.code));
  });

  test("the same regions in another order split the same way", () => {
    const a = splitRegions({ ...base, geos }, urlOf);
    const b = splitRegions({ ...base, geos: [...geos].reverse() }, urlOf);
    expect(b.map((p) => p.geos?.map((g) => g.code))).toEqual(a.map((p) => p.geos?.map((g) => g.code)));
  });

  test("a URL that fits, or no listed regions, stays one request", () => {
    expect(splitRegions({ ...base, geos: geos.slice(0, 10) }, urlOf).length).toBe(1);
    expect(splitRegions({ ...base, prefix: "BU" }, urlOf).length).toBe(1);
  });

  test("the maximum: all 181 codes of a 2 000-character argument split into parts that each fit, and one region fits alone", () => {
    const parts = splitRegions({ ...base, geos }, urlOf);
    expect(parts.reduce((n, p) => n + (p.geos?.length ?? 0), 0)).toBe(181);
    for (const p of parts) expect(urlOf(p).length).toBeLessThanOrEqual(MAX_URL);
    expect(urlOf({ geos: geos.slice(0, 1) }).length).toBeLessThan(MAX_URL);
  });

  test("a smaller max splits further, with every part within it", () => {
    const parts = splitRegions({ ...base, geos }, urlOf, 7_000);
    expect(parts.length).toBeGreaterThan(splitRegions({ ...base, geos }, urlOf).length);
    for (const p of parts) expect(urlOf(p).length).toBeLessThanOrEqual(7_000);
  });

  test("parts sort by code units, not by locale", () => {
    const mixed = ["BU1", "BU_2", "Bu3", "BU10"].map((code) => ({ code, naam: "", kind: "BU" }));
    const parts = splitRegions({ ...base, geos: mixed }, urlOf, 0);
    expect(parts.flatMap((p) => p.geos?.map((g) => g.code) ?? [])).toEqual(["BU1", "BU10", "BU_2", "Bu3"]);
  });

  describe("checkPartUrls", () => {
    test("within the limit passes; one part over it is refused with a hint", () => {
      expect(() => checkPartUrls([100, MAX_URL])).not.toThrow();
      expect(() => checkPartUrls([])).not.toThrow();
      expect(() => checkPartUrls([100, MAX_URL + 1])).toThrow("the request would be 7301 characters, the host limit is about 8 000");
    });
  });
});

describe("row budget", () => {
  test.each([
    ["exactly MAX_ROWS passes", 100_000, true],
    ["one over is refused", 100_001, false],
    ["exactly the ODataApi cap (10 000) passes", 10_000, true],
    ["10 001 passes too (the feed carries it)", 10_001, true],
  ])("%s", (_n, est, ok) => {
    const f = () => checkFeedBudget(est);
    if (ok) expect(f).not.toThrow();
    else expect(f).toThrow();
  });
  test("estimateRows: every shape is areas × periods × categories", () => {
    const q = { ds: "misdrijven" as const, prefix: "BU" };
    expect(estimateRows(q, 11, null)).toBe(15_000 * 11);
    expect(estimateRows(q, 1, null)).toBe(15_000);
    expect(estimateRows({ ...q, geos: [{ code: "BU1", naam: "", kind: "BU" }] }, 11, null)).toBe(11);
    expect(estimateRows({ ...q, prefix: "BU0363" }, 11, null)).toBe(550 * 11);
    expect(estimateRows({ ...q, prefix: "WK" }, 11, null)).toBe(3_500 * 11);
    expect(MAX_ROWS).toBeGreaterThan(CAP);
  });
});
