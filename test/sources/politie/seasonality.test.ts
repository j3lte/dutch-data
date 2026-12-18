/**
 * politie_trend perMaand: the mean per calendar month over whole years, with an index against the mean month, from
 * the monthly cells of one query. The fake: December is twice any other month; 2024 and 2025 are whole years, 2026
 * runs to March (47022NED: to February).
 */
import { describe, expect, test } from "bun:test";
import type { FakeTable } from "../../fixtures/cbs/fake.ts";
import { fakePolitie } from "../../fixtures/politie/fake.ts";
import { T47013, T47022 } from "../../fixtures/politie/tables.ts";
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
  });

  test("a missing month counts fewer years and is listed; small counts are flagged", async () => {
    useSeasonal();
    const o = await call<Seasons>("politie_trend", { perMaand: true, regions: "Amstelveen,Bergen (L.)" });
    const by = new Map(o.reeksen.map((r) => [r.code, r]));
    expect(by.get("GM0362")?.maanden[1]).toMatchObject({ maand: "februari", gemiddelde: 50, jaren: 1 });
    expect(by.get("GM0362")?.maanden[0]).toMatchObject({ gemiddelde: 75, jaren: 2 });
    expect(o.onvolledig).toEqual(["Amstelveen (GM0362): februari 1 of 2 years"]);
    // Bergen (L.): 10 and 20 a month
    expect(o.kleineAantallen).toEqual(["Bergen (L.) (GM0893)"]);
  });

  test("a month without any value gives no index", async () => {
    const t: FakeTable = {
      ...T47013,
      value: (o) => ((o.Perioden as string).endsWith("MM07") ? null : (T47013.value?.(o) ?? null)),
    };
    useRoute(fakePolitie([t]));
    const o = await call<Seasons>("politie_trend", { perMaand: true, regions: "Amsterdam" });
    const m = o.reeksen[0]?.maanden ?? [];
    expect(m[6]).toMatchObject({ maand: "juli", gemiddelde: null, index: null, jaren: 0 });
    expect(m[0]).toMatchObject({ gemiddelde: 1200, index: null, indexPerDag: null });
    expect(o.onvolledig).toEqual(["Amsterdam (GM0363): juli no value in any year, no index"]);
  });

  test("wijk level reads the monthly wijk table", async () => {
    useSeasonal();
    const o = await call<Seasons>("politie_trend", { perMaand: true, regions: "WK0363AB" });
    expect(o.tabel).toBe("47022NED");
    expect(o.periode).toBe("2024..2025");
    expect(o.reeksen[0]?.maanden[11]).toMatchObject({ gemiddelde: 180, jaren: 2 });
  });

  test("rows planned as years × 12 per region and category; refused above maxRows with a hint", async () => {
    const e = await inputError("politie_trend", { perMaand: true, regions: "Amsterdam,Utrecht", category: "alle", maxRows: 100 });
    expect(e.message).toContain("up to 336 rows");
    expect(e.hint).toContain("years");
    expect(dataCalls().length).toBe(0);
  });

  test("a % topic and per-1000 rates are refused", async () => {
    expect((await inputError("politie_trend", { perMaand: true, regions: "Amersfoort", dataset: "reactietijd", topic: "relatief" })).message).toContain("%");
    expect((await inputError("politie_trend", { perMaand: true, perInhabitant: true })).hint).toContain("index");
  });
});
