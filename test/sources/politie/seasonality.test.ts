/**
 * politie_trend perMaand: the mean per calendar month over whole years, with an index against the mean month, from
 * the monthly cells of one query. The fake: December is twice any other month; 2024 and 2025 are whole years, 2026
 * runs to March (47022NED: to February).
 */
import { describe, expect, test } from "bun:test";
import type { FakeTable } from "../../fixtures/cbs/fake.ts";
import { fakePolitie } from "../../fixtures/politie/fake.ts";
import { T47013, T47015, T47022 } from "../../fixtures/politie/tables.ts";
import type { FetchCall } from "../../support/effect.ts";
import { call, h, inputError, useRoute, useSession } from "./harness.ts";

type Row = Record<string, unknown>;
interface Seasons {
  tabel: string;
  onderwerp: string;
  periode: string;
  reeksen: { regio: string; code: string; soort?: string; maanden: Row[] }[];
  onvolledig?: string[];
  kleineAantallen?: string[];
  let: string;
}
useSession();

function dataCalls(): FetchCall[] {
  return h.calls.filter((c) => c.url.includes("/TypedDataSet"));
}

/** December doubled; Amstelveen has no February 2025 (a secret or missing month). */
function seasonal(t: FakeTable, geo: string): FakeTable {
  return {
    ...t,
    value(o) {
      const per = o.Perioden as string;
      if (o[geo] === "GM0362" && per === "2025MM02") return null;
      const v = t.value?.(o) ?? null;
      return typeof v === "number" && per.endsWith("MM12") ? 2 * v : v;
    },
  };
}

function useSeasonal(): void {
  useRoute(fakePolitie([seasonal(T47013, "RegioS"), seasonal(T47022, "WijkenEnBuurten")]));
}

describe("politie_trend perMaand", () => {
  test("national default: 12 months over the whole years, index against the mean month, one request", async () => {
    useSeasonal();
    const o = await call<Seasons>("politie_trend", { perMaand: true });
    expect(o.tabel).toBe("47013NED");
    expect(o.onderwerp).toBe("geregistreerde_misdrijven");
    // default 5 years, but the table has only 2024 and 2025 whole; 2026 (to March) is left out
    expect(o.periode).toBe("2024..2025");
    expect(o.let).toContain("2026");
    // 5 asked, 2 whole years exist: said, not silent
    expect(o.let).toContain("2 whole years");
    const s = o.reeksen[0];
    expect(o.reeksen.length).toBe(1);
    expect(s).toMatchObject({ regio: "Nederland", code: "NL01", soort: "Totaal misdrijven" });
    expect(s?.maanden.length).toBe(12);
    // January: (10 000 + 20 000) / 2; the mean month is (11 × 15 000 + 30 000) / 12 = 16 250
    expect(s?.maanden[0]).toEqual({ maand: "januari", gemiddelde: 15_000, perDag: 483.87, index: 92.3, indexPerDag: 90.8, jaren: 2 });
    // February is as busy per month, but has fewer days (29 in 2024, 28 in 2025)
    expect(s?.maanden[1]).toMatchObject({ maand: "februari", gemiddelde: 15_000, perDag: 526.32, index: 92.3, indexPerDag: 98.7 });
    expect(s?.maanden[11]).toMatchObject({ maand: "december", gemiddelde: 30_000, index: 184.6, jaren: 2 });
    expect(dataCalls().length).toBe(1);
    const url = decodeURIComponent(dataCalls()[0]?.url ?? "");
    expect(url).toContain("2024MM01");
    expect(url).toContain("2025MM12");
    expect(url).not.toContain("2026MM01");
  });

  test("years, from and to pick whole years; an incomplete or unknown year is refused", async () => {
    useSeasonal();
    const one = await call<Seasons>("politie_trend", { perMaand: true, years: 1, category: "1.1.1" });
    expect(one.periode).toBe("2025");
    expect(one.reeksen[0]?.maanden[0]).toMatchObject({ gemiddelde: 6000, jaren: 1 });
    const fromTo = await call<Seasons>("politie_trend", { perMaand: true, from: "2024", to: "2024" });
    expect(fromTo.periode).toBe("2024");
    expect((await inputError("politie_trend", { perMaand: true, to: "2026" })).message).toContain("2026");
    expect((await inputError("politie_trend", { perMaand: true, from: "2020" })).message).toContain("2020");
    // a to before the first whole year names to, not a from nobody gave
    expect((await inputError("politie_trend", { perMaand: true, to: "2010" })).message).toBe("to 2010 is before the first whole year 2024 in 47013NED");
  });

  test("years with from is refused; years without perMaand is refused; years above what exists is noted", async () => {
    useSeasonal();
    expect((await inputError("politie_trend", { perMaand: true, from: "2024", years: 2 })).hint).toContain("from");
    expect((await inputError("politie_trend", { years: 3 })).hint).toContain("perMaand");
    const o = await call<Seasons>("politie_trend", { perMaand: true, years: 15 });
    expect(o.periode).toBe("2024..2025");
    expect(o.let).toContain("15 asked");
    const one = await call<Seasons>("politie_trend", { perMaand: true, years: 2 });
    expect(one.let).not.toContain("asked");
  });

  test("perDag uses each year's own days: February 29 in 2024, 28 in 2025", async () => {
    useSeasonal();
    const a = await call<Seasons>("politie_trend", { perMaand: true, from: "2024", to: "2024" });
    const b = await call<Seasons>("politie_trend", { perMaand: true, from: "2025", to: "2025" });
    expect(a.reeksen[0]?.maanden[1]).toMatchObject({ gemiddelde: 10_000, perDag: 344.83 });
    expect(b.reeksen[0]?.maanden[1]).toMatchObject({ gemiddelde: 20_000, perDag: 714.29 });
  });

  test("woonplaats reads 47015NED", async () => {
    useRoute(fakePolitie([seasonal(T47015, "Plaatsen")]));
    const o = await call<Seasons>("politie_trend", { perMaand: true, regions: "WP1182" });
    expect(o.tabel).toBe("47015NED");
    expect(o.reeksen[0]?.maanden[11]).toMatchObject({ gemiddelde: 600, jaren: 2 });
  });

  test("a year missing a month is left out of that series (no trend bias) and listed; small totals are flagged", async () => {
    useSeasonal();
    const o = await call<Seasons>("politie_trend", { perMaand: true, regions: "Amstelveen,Bergen (L.),Amsterdam" });
    const by = new Map(o.reeksen.map((r) => [r.code, r]));
    // 2025 lacks February: only 2024 counts for every month, not 2 years in January and 1 in February
    expect(by.get("GM0362")?.maanden[1]).toMatchObject({ maand: "februari", gemiddelde: 50, jaren: 1 });
    expect(by.get("GM0362")?.maanden[0]).toMatchObject({ gemiddelde: 50, index: 92.3, jaren: 1 });
    expect(by.get("GM0363")?.maanden[0]).toMatchObject({ gemiddelde: 1200, jaren: 2 });
    expect(o.onvolledig).toEqual(["Amstelveen (GM0362): 2025 left out (februari missing)"]);
    // flagged on the count behind a month mean (mean month × years < 100): Bergen (L.) 16 × 2, Amstelveen 54 × 1;
    // Amsterdam 1 300 × 2 is not
    expect(o.kleineAantallen).toEqual(["Amstelveen (GM0362)", "Bergen (L.) (GM0893)"]);
  });

  test("a small series with a month missing every year still gets flagged and indexed", async () => {
    const t: FakeTable = {
      ...T47022,
      value: (o) => (o.WijkenEnBuurten === "WK036100" && (o.Perioden as string).endsWith("MM03") ? null : (T47022.value?.(o) ?? null)),
    };
    useRoute(fakePolitie([t]));
    const o = await call<Seasons>("politie_trend", { perMaand: true, regions: "WK036100" });
    expect(o.kleineAantallen).toEqual(["Centrum (WK036100)"]);
    expect(o.reeksen[0]?.maanden[0]).toMatchObject({ gemiddelde: 30, index: 100, jaren: 2 });
  });

  test("a month without any value: no index for that month, the base over the known months", async () => {
    const t: FakeTable = {
      ...T47013,
      value: (o) => ((o.Perioden as string).endsWith("MM07") ? null : (T47013.value?.(o) ?? null)),
    };
    useRoute(fakePolitie([t]));
    const o = await call<Seasons>("politie_trend", { perMaand: true, regions: "Amsterdam" });
    const m = o.reeksen[0]?.maanden ?? [];
    expect(m[6]).toMatchObject({ maand: "juli", gemiddelde: null, index: null, jaren: 0 });
    // the base is the mean of the 11 known months
    expect(m[0]).toMatchObject({ gemiddelde: 1200, index: 100, indexPerDag: 98, jaren: 2 });
    expect(o.onvolledig).toEqual(["Amsterdam (GM0363): no year has all 12 months, each month averages the years it has; juli no value in any year"]);
  });

  test("notes stay short: a series with no value at all, many empty months counted", async () => {
    const t: FakeTable = {
      ...T47013,
      value(o) {
        const m = Number((o.Perioden as string).slice(6));
        if (o.SoortMisdrijf === "1.4.6") return null;
        if (o.SoortMisdrijf === "1.4.5" && m >= 3 && m <= 7) return null;
        return T47013.value?.(o) ?? null;
      },
    };
    useRoute(fakePolitie([t]));
    const o = await call<Seasons>("politie_trend", { perMaand: true, regions: "Amsterdam", category: "1.4.5,1.4.6" });
    expect(o.onvolledig).toEqual([
      "Amsterdam (GM0363) 1.4.5: no year has all 12 months, each month averages the years it has; 5 months no value in any year",
      "Amsterdam (GM0363) 1.4.6: no value in any month",
    ]);
  });

  test("wijk level reads the monthly wijk table", async () => {
    useSeasonal();
    const o = await call<Seasons>("politie_trend", { perMaand: true, regions: "WK0363AB" });
    expect(o.tabel).toBe("47022NED");
    expect(o.periode).toBe("2024..2025");
    expect(o.reeksen[0]?.maanden[11]).toMatchObject({ gemiddelde: 180, jaren: 2 });
  });

  test("rows planned as 12 per region and category (the output); refused above maxRows with a hint", async () => {
    const e = await inputError("politie_trend", { perMaand: true, regions: "Amsterdam,Utrecht", category: "alle", maxRows: 100 });
    expect(e.message).toContain("up to 168 rows");
    expect(e.hint).toContain("raise maxRows");
    expect(dataCalls().length).toBe(0);
    // one region, every category, default maxRows: 7 × 12 output rows (the real table: 59 × 12 = 708)
    const ok = await call<Seasons>("politie_trend", { perMaand: true, regions: "Amsterdam", category: "alle", maxRows: 84 });
    expect(ok.reeksen.length).toBe(7);
  });

  test("a % topic (before any data request) and per-1000 rates are refused", async () => {
    expect((await inputError("politie_trend", { perMaand: true, regions: "Amersfoort", dataset: "reactietijd", topic: "relatief" })).message).toContain("%");
    expect(dataCalls().length).toBe(0);
    expect((await inputError("politie_trend", { perMaand: true, perInhabitant: true })).hint).toContain("index");
  });
});
