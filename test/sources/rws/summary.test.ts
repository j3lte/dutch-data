import { describe, expect, test } from "bun:test";
import type { RawWaarneming } from "../../../src/sources/rws/observations.ts";
import { type CompactEntry, compactSeries } from "../../../src/sources/rws/compact.ts";
import { addChunk, finishSummary, newSummary, percentile } from "../../../src/sources/rws/summary.ts";

const MIN10 = 600_000;
const DAY = 86_400_000;

/** One DD-API series from `start` every `stepMs`, values from `v` (null = the API's 999 999 999). */
function series(startIso: string, n: number, v: (i: number) => number | null, stepMs = MIN10, extra: Partial<RawWaarneming["AquoMetadata"]> = {}, code: (i: number) => string = () => "00"): RawWaarneming {
  const start = Date.parse(startIso);
  return {
    AquoMetadata: { ProcesType: "meting", Hoedanigheid: { Code: "NAP" }, ...extra },
    MetingenLijst: Array.from({ length: n }, (_, i) => ({ Tijdstip: new Date(start + i * stepMs).toISOString(), Meetwaarde: { Waarde_Numeriek: v(i) ?? 999_999_999 }, WaarnemingMetadata: { Kwaliteitswaardecode: code(i) } })),
  };
}

/** The compact entries of raw DD-API series, as the cache stores them. */
function compact(list: RawWaarneming[]): CompactEntry[] {
  return compactSeries({ Succesvol: true, WaarnemingenLijst: list }).entries;
}

function run(list: RawWaarneming[], van: string, tot: string, opts: { boven?: number; onder?: number } = {}) {
  const a = Date.parse(van);
  const b = Date.parse(tot);
  const s = newSummary(opts);
  addChunk(s, compact(list), a, b);
  return finishSummary(s, b);
}

describe("percentile", () => {
  test("linear between closest ranks", () => {
    const xs = Float64Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(percentile(xs, 0.5)).toBe(5.5);
    expect(percentile(xs, 0.1)).toBeCloseTo(1.9, 10);
    expect(percentile(xs, 0.9)).toBeCloseTo(9.1, 10);
    expect(percentile(Float64Array.from([7]), 0.9)).toBe(7);
  });
});

describe("summary", () => {
  test("min/max with their times, mean, percentiles, n; a full day of 10 minutes has 144 slots", () => {
    const [r] = run([series("2024-01-01T00:00:00+01:00", 145, (i) => i)], "2024-01-01T00:00:00+01:00", "2024-01-02T00:00:00+01:00");
    // the API's period is inclusive: the point at tot is left out, so a day is 144 values
    expect(r?.samenvatting).toEqual({ min: 0, minTijd: "2024-01-01T00:00:00+01:00", max: 143, maxTijd: "2024-01-01T23:50:00+01:00", gem: 71.5, p10: 14.3, p50: 71.5, p90: 128.7, n: 144, ontbrekend: 0, twijfelachtig: 0, nietNormaal: 0 });
    expect(r).toMatchObject({ eersteTijd: "2024-01-01T00:00:00+01:00", laatsteTijd: "2024-01-01T23:50:00+01:00" });
    expect(r?.stapMinuten).toBe(10);
    expect(r).toMatchObject({ procestype: "meting", hoedanigheid: "NAP" });
  });
  test("ties: the earliest time of the min and the max", () => {
    const [r] = run([series("2024-01-01T00:00:00+01:00", 6, (i) => (i % 2 ? 5 : 1))], "2024-01-01T00:00:00+01:00", "2024-01-01T01:00:00+01:00");
    expect(r?.samenvatting).toMatchObject({ minTijd: "2024-01-01T00:00:00+01:00", maxTijd: "2024-01-01T00:10:00+01:00" });
  });
  test("gaps: missing values (999 999 999) and absent timestamps count in ontbrekend, never filled", () => {
    const pts = series("2024-01-01T00:00:00+01:00", 144, (i) => (i < 10 ? null : 100));
    pts.MetingenLijst = pts.MetingenLijst?.filter((_, i) => i < 100 || i >= 120); // 20 slots absent
    const [r] = run([pts], "2024-01-01T00:00:00+01:00", "2024-01-02T00:00:00+01:00");
    expect(r?.samenvatting).toMatchObject({ n: 114, ontbrekend: 30, min: 100, max: 100, gem: 100 });
    expect(r?.stapMinuten).toBe(10);
  });
  test("a series without any value: nulls, everything counted as missing", () => {
    const [r] = run([series("2024-01-01T00:00:00+01:00", 6, () => null)], "2024-01-01T00:00:00+01:00", "2024-01-01T01:00:00+01:00");
    expect(r?.samenvatting).toEqual({ min: null, minTijd: null, max: null, maxTijd: null, gem: null, p10: null, p50: null, p90: null, n: 0, ontbrekend: 6, twijfelachtig: 0, nietNormaal: 0 });
  });
  test("chunk boundaries: the point both chunks return is counted once; state carries over", () => {
    const a = Date.parse("2024-01-01T00:00:00+01:00");
    const mid = a + DAY;
    const b = a + 2 * DAY;
    const s = newSummary({ boven: 150 });
    // each chunk inclusive of both ends, like the DD-API
    addChunk(s, compact([series("2024-01-01T00:00:00+01:00", 145, (i) => i)]), a, mid);
    addChunk(s, compact([series("2024-01-02T00:00:00+01:00", 145, (i) => 144 + i)]), mid, b);
    const [r] = finishSummary(s, b);
    expect(r?.samenvatting).toMatchObject({ n: 288, ontbrekend: 0, min: 0, max: 287, maxTijd: "2024-01-02T23:50:00+01:00", gem: 143.5 });
    expect(r?.boven).toMatchObject({ aantalMetingen: 137, dagenMetOverschrijding: 1, eerste: "2024-01-02T01:10:00+01:00" });
  });
  test("several series (method, processing) are kept apart and labelled", () => {
    const daily = series("2024-01-01T00:00:00+01:00", 3, () => 3000, DAY, { WaardeBewerkingsMethode: { Code: "GEM24H", Omschrijving: "Etmaalgemiddelde" }, WaardeBepalingsMethode: { Code: "other:F230", Omschrijving: "Q-f" } });
    const tenMin = series("2024-01-01T00:00:00+01:00", 432, () => 3100, MIN10, { WaardeBewerkingsMethode: { Code: "NVT", Omschrijving: "NVT" }, WaardeBepalingsMethode: { Code: "other:F230", Omschrijving: "Q-f" } });
    const r = run([daily, tenMin], "2024-01-01T00:00:00+01:00", "2024-01-04T00:00:00+01:00", { boven: 2000 });
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ methode: "Q-f", bewerking: "Etmaalgemiddelde", stapMinuten: 1440, samenvatting: { n: 3, ontbrekend: 0 }, boven: { aantalMetingen: 3, uren: 72 } });
    expect(r[1]).toMatchObject({ methode: "Q-f", stapMinuten: 10, samenvatting: { n: 432 }, boven: { aantalMetingen: 432, uren: 72 } });
    expect(r[1]?.bewerking).toBeUndefined();
  });
});

describe("messy upstream series", () => {
  const VAN = "2024-01-01T00:00:00+01:00";
  const TOT = "2024-01-02T00:00:00+01:00";
  test("one series split over overlapping entries with the same key: each timestamp counted once", () => {
    // like Lobith Q at the end of 2024: the whole day, then its last 6 values again in a second entry
    const whole = series(VAN, 144, (i) => i);
    const again = series("2024-01-01T23:00:00+01:00", 6, (i) => 138 + i);
    const [r] = run([whole, again], VAN, TOT, { boven: 137 });
    expect(r?.samenvatting).toMatchObject({ n: 144, ontbrekend: 0, gem: 71.5 });
    expect(r?.boven).toMatchObject({ aantalMetingen: 6, uren: 1 });
  });
  test("an entry out of order: times, ties and steps come from the sorted series", () => {
    const later = series("2024-01-01T12:00:00+01:00", 72, () => 5);
    const earlier = series(VAN, 72, (i) => (i === 3 ? 9 : 5));
    const [r] = run([later, earlier], VAN, TOT, { boven: 4 });
    expect(r?.stapMinuten).toBe(10);
    expect(r?.samenvatting).toMatchObject({ n: 144, ontbrekend: 0, min: 5, minTijd: "2024-01-01T00:00:00+01:00", maxTijd: "2024-01-01T00:30:00+01:00" });
    expect(r?.boven).toMatchObject({ eerste: "2024-01-01T00:00:00+01:00", laatste: "2024-01-01T23:50:00+01:00", aantalMetingen: 144 });
  });
  test("quality: 50 (doubtful) and 99 are left out and counted; other non-00 codes are kept and counted", () => {
    const pts = series(VAN, 144, (i) => (i === 10 ? 9999 : i === 11 ? 3 : 1), MIN10, {}, (i) => (i === 10 ? "50" : i === 11 ? "25" : i === 12 ? "99" : "00"));
    const [r] = run([pts], VAN, TOT);
    expect(r?.samenvatting).toMatchObject({ max: 3, n: 142, twijfelachtig: 1, nietNormaal: 1, ontbrekend: 1 });
  });
  test("a series that stops early: ontbrekend counts gaps inside its own span; eersteTijd/laatsteTijd show the coverage", () => {
    const pts = series(VAN, 72, () => 1);
    pts.MetingenLijst?.splice(10, 2);
    const [r] = run([pts], VAN, TOT);
    expect(r).toMatchObject({ eersteTijd: "2024-01-01T00:00:00+01:00", laatsteTijd: "2024-01-01T11:50:00+01:00" });
    expect(r?.samenvatting).toMatchObject({ n: 70, ontbrekend: 2 });
  });
  test("the step changes mid-period: each value counts until the next, at most one step", () => {
    // hourly 00:00-11:00 (12 values, the most common interval), then every 10 minutes 12:00-13:50 (12 values)
    const hourly = series(VAN, 12, () => 10, 3_600_000);
    const tenMin = series("2024-01-01T12:00:00+01:00", 12, () => 10);
    const [r] = run([hourly, tenMin], VAN, "2024-01-01T14:00:00+01:00", { boven: 0 });
    expect(r?.stapMinuten).toBe(60);
    // 12 × 1 h + 12 × 10 min, not 24 × the step
    expect(r?.boven?.uren).toBe(14);
  });
});

describe("exceedance", () => {
  test("boven: strictly above; hours = values × step; first and last; local days", () => {
    // 2024-07-01 22:00 local (+02:00) to 2024-07-02 02:00: 24 values, 23:00-00:50 above 100
    const pts = series("2024-07-01T22:00:00+02:00", 24, (i) => (i >= 6 && i < 18 ? 120 : i === 5 ? 100 : 90));
    const [r] = run([pts], "2024-07-01T22:00:00+02:00", "2024-07-02T02:00:00+02:00", { boven: 100 });
    expect(r?.boven).toEqual({ drempel: 100, aantalMetingen: 12, uren: 2, dagenMetOverschrijding: 2, eerste: "2024-07-01T23:00:00+02:00", laatste: "2024-07-02T00:50:00+02:00" });
  });
  test("days are Europe/Amsterdam days, not UTC days", () => {
    // 2024-07-02 00:30 local is still 07-01 in UTC: one local day only
    const pts = series("2024-07-02T00:00:00+02:00", 6, () => 200);
    const [r] = run([pts], "2024-07-02T00:00:00+02:00", "2024-07-02T01:00:00+02:00", { boven: 100 });
    expect(r?.boven?.dagenMetOverschrijding).toBe(1);
  });
  test("onder: strictly below; none: zero hours, no times", () => {
    const pts = series("2024-01-01T00:00:00+01:00", 6, (i) => i);
    const [r] = run([pts], "2024-01-01T00:00:00+01:00", "2024-01-01T01:00:00+01:00", { onder: 2, boven: 50 });
    expect(r?.onder).toEqual({ drempel: 2, aantalMetingen: 2, uren: 0.33, dagenMetOverschrijding: 1, eerste: "2024-01-01T00:00:00+01:00", laatste: "2024-01-01T00:10:00+01:00" });
    expect(r?.boven).toEqual({ drempel: 50, aantalMetingen: 0, uren: 0, dagenMetOverschrijding: 0, eerste: null, laatste: null });
  });
  test("missing values never count as an exceedance", () => {
    const [r] = run([series("2024-01-01T00:00:00+01:00", 6, () => null)], "2024-01-01T00:00:00+01:00", "2024-01-01T01:00:00+01:00", { onder: 0 });
    expect(r?.onder?.aantalMetingen).toBe(0);
  });

  test("look-alike rows are told apart by parameter, eenheid and meetapparaat; distinct rows stay as they were", () => {
    const m = (parameter: string, extra: Partial<RawWaarneming["AquoMetadata"]> = {}): Partial<RawWaarneming["AquoMetadata"]> => ({ Parameter: { Code: parameter }, ...extra });
    const same = run([series("2024-01-01T00:00:00Z", 6, (i) => i, MIN10, m("A")), series("2024-01-01T00:00:00Z", 6, (i) => i, MIN10, m("B"))], "2024-01-01T00:00:00Z", "2024-01-01T01:00:00Z");
    expect(same.map((r) => r.parameter)).toEqual(["A", "B"]);
    const distinct = run([series("2024-01-01T00:00:00Z", 6, (i) => i, MIN10, m("A")), series("2024-01-01T00:00:00Z", 6, (i) => i, MIN10, m("B", { ProcesType: "verwachting" }))], "2024-01-01T00:00:00Z", "2024-01-01T01:00:00Z");
    expect(distinct.every((r) => !("parameter" in r))).toBe(true);
  });
});

describe("summary of a direction", () => {
  test("gem is the vector mean; min, max and percentiles are left out", () => {
    const a = Date.parse("2024-01-01T00:00:00+01:00");
    const s = newSummary({}, true);
    addChunk(s, compact([series("2024-01-01T00:00:00+01:00", 144, (i) => (i % 2 ? 20 : 350))]), a, a + DAY);
    const [r] = finishSummary(s, a + DAY);
    expect(r?.samenvatting).toEqual({ gem: 5, n: 144, ontbrekend: 0, twijfelachtig: 0, nietNormaal: 0 });
  });
});
