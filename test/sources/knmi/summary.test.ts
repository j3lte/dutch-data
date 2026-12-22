import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { addDays } from "../../../src/lib/dates.ts";
import { decadeChunks } from "../../../src/sources/knmi/period.ts";
import { parseKnmiCsv } from "../../../src/sources/knmi/csv.ts";
import { chunkTtl, bestCandidate, parseGroups } from "../../../src/sources/knmi/summary-tool.ts";
import { addChunk, bucketCount, codesFor, effectiveEnd, estimateBytes, extentOf, newState, stationRows, widenPeriod, type Ctx, type Group, type Per } from "../../../src/sources/knmi/summary.ts";
import { source } from "../../../src/sources/knmi/index.ts";
import { json, runDriven, text, world } from "../../support/effect.ts";
import { callE, defaultCell as defaultCellOf, knmiRoute, NOW, notes, rows, withoutSun, type Cell } from "./fake.ts";

const COLS = ["TG", "TN", "TX", "RH", "SQ", "SP", "FG", "FHX", "FXX"] as const;
type Day = Partial<Record<(typeof COLS)[number], number | null>>;

/** CSV of station 260 for days from `van` to `tot`; `f(date)` gives the raw values (undefined = no row). */
function csvOf(van: string, tot: string, f: (d: string) => Day | undefined): string {
  const lines = [`# STN,YYYYMMDD,${COLS.map((c) => c.padStart(5)).join(",")}`];
  for (let d = van; d <= tot; d = addDays(d, 1)) {
    const v = f(d);
    if (v) lines.push(`  260,${d.replaceAll("-", "")},${COLS.map((c) => String(v[c] ?? "").padStart(5)).join(",")}`);
  }
  return lines.join("\n");
}

function run(per: Per, van: string, tot: string, f: (d: string) => Day | undefined, groups: Group[] = ["temperatuur", "neerslag", "zon", "wind"], period?: { van: string; tot: string }) {
  const st = newState();
  addChunk(st, parseKnmiCsv(csvOf(van, tot, f)));
  const ctx: Ctx = { per, groups, period: period ?? { van, tot } };
  return { st, ...stationRows(260, st, ctx) };
}

const TEMP: Day = { TG: 10, TN: 5, TX: 15 };
const FULL: Day = { TG: 100, TN: 50, TX: 150, RH: 20, SQ: 10, SP: 50, FG: 40, FHX: 80, FXX: 120 };

describe("summary stats (table-driven)", () => {
  test("a full month: means, extremes with dates, counts, units", () => {
    const f = (d: string): Day => {
      const n = Number(d.slice(8));
      return { ...FULL, TN: n === 5 ? -120 : n === 6 ? -5 : 50, TX: n === 5 ? -10 : n === 20 ? 310 : n === 21 ? 260 : n === 22 ? 205 : 150, RH: n === 3 ? 125 : n === 4 ? 10 : n === 7 ? -1 : 9, SQ: n === 8 ? -1 : 20, FXX: n === 9 ? 250 : 120 };
    };
    const r = run("maand", "2025-12-01", "2025-12-31", f);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({
      station: 260, periode: "2025-12", compleet: true,
      tgGem: 10, tnMin: -12, tnMinDatum: "2025-12-05", txMax: 31, txMaxDatum: "2025-12-20",
      vorstdagen: 2, strengeVorstdagen: 1, ijsdagen: 1, warmeDagen: 3, zomerseDagen: 2, tropischeDagen: 1,
      rhMax: 12.5, rhMaxDatum: "2025-12-03", natteDagen: 2, zeerNatteDagen: 1,
      fhxMaxDatum: "2025-12-01", fxxMax: 25, fxxMaxDatum: "2025-12-09", fgGem: 4, spGem: 50,
      tgOntbrekend: 0, rhOntbrekend: 0, sqOntbrekend: 0, fgOntbrekend: 0,
    });
    // 28 days RH 0.9 (except the listed), trace day counts 0; the sum is exact
    expect(r.rows[0]?.rhSom).toBe(Math.round((125 + 10 + 0 + 28 * 9) * 1) / 10);
    expect(r.rows[0]?.sqSom).toBe(60.0 + 0 + 0 > 0 ? 60 : 0);
    expect(r.st.trace).toBe(true);
  });

  test("only the chosen groups appear; counts of days with the value, null when none", () => {
    const r = run("maand", "2025-12-01", "2025-12-03", () => ({ TG: 10 }), ["temperatuur"]);
    expect(Object.keys(r.rows[0] ?? {})).toEqual(["station", "periode", "compleet", "tgGem", "tnGem", "txGem", "tnMin", "tnMinDatum", "txMax", "txMaxDatum", "vorstdagen", "ijsdagen", "strengeVorstdagen", "warmeDagen", "zomerseDagen", "tropischeDagen", "tgOntbrekend"]);
    expect(r.rows[0]).toMatchObject({ tgGem: 1, tnGem: null, vorstdagen: null, compleet: false, tgOntbrekend: 0 });
  });

  test("a threshold is inclusive at 20, 25, 30 °C and exclusive at 0 °C and 1.0 mm", () => {
    const r = run("periode", "2025-07-01", "2025-07-04", (d) => ({ TX: [0, 200, 250, 300][Number(d.slice(8)) - 1] ?? 0, TN: 0, RH: d.endsWith("01") ? 9 : 10 }));
    expect(r.rows[0]).toMatchObject({ ijsdagen: 0, warmeDagen: 3, zomerseDagen: 2, tropischeDagen: 1, vorstdagen: 0, natteDagen: 3 });
  });

  test("an extreme on two days keeps the earlier date whatever order the chunks arrive in", () => {
    const f = (d: string): Day => ({ TG: 100, TX: d === "2025-07-03" || d === "2025-07-09" ? 330 : 200 });
    const a = newState();
    addChunk(a, parseKnmiCsv(csvOf("2025-07-05", "2025-07-31", f)));
    addChunk(a, parseKnmiCsv(csvOf("2025-07-01", "2025-07-04", f)));
    const out = stationRows(260, a, { per: "maand", groups: ["temperatuur"], period: { van: "2025-07-01", tot: "2025-07-31" } });
    expect(out.rows[0]).toMatchObject({ txMax: 33, txMaxDatum: "2025-07-03" });
  });
});

describe("buckets", () => {
  test("jaar and periode", () => {
    const y = run("jaar", "2024-11-01", "2025-02-28", () => TEMP, ["temperatuur"]);
    expect(y.rows.map((r) => [r.periode, r.compleet])).toEqual([["2024", false], ["2025", false]]);
    const p = run("periode", "2025-01-01", "2025-01-31", () => TEMP, ["temperatuur"]);
    expect(p.rows.map((r) => [r.periode, r.compleet])).toEqual([["2025-01-01/2025-01-31", true]]);
  });

  test("seizoen: December belongs to the next winter across years, edge buckets are incomplete", () => {
    const r = run("seizoen", "2024-11-15", "2025-12-31", () => TEMP, ["temperatuur"]);
    expect(r.rows.map((x) => [x.periode, x.compleet])).toEqual([
      ["herfst 2024", false],
      ["winter 2024/25", true],
      ["lente 2025", true],
      ["zomer 2025", true],
      ["herfst 2025", true],
      ["winter 2025/26", false],
    ]);
  });

  test("winter label crosses the century", () => {
    expect(extentOf("seizoen", "1999-12", { van: "1999-12-01", tot: "2000-02-29" }).label).toBe("winter 1999/00");
    expect(extentOf("seizoen", "2000-02", { van: "1999-12-01", tot: "2000-02-29" })).toMatchObject({ label: "winter 1999/00", van: "1999-12-01", tot: "2000-02-29" });
  });

  test("kalendermaand: the incomplete month is left out of means and day counts, which are averaged per year, extremes over all years", () => {
    const f = (d: string): Day | undefined => {
      const y = Number(d.slice(0, 4));
      if (y === 2025 && d === "2025-01-10") return { TG: null, TN: -10, TX: 40 }; // one missing TG day in 2025
      const base = y === 2023 ? 0 : y === 2024 ? 100 : 500;
      return { TG: base, TN: -10, TX: d === "2024-01-15" ? 120 : 20, RH: 20 };
    };
    const st = newState();
    for (const y of [2023, 2024, 2025]) addChunk(st, parseKnmiCsv(csvOf(`${y}-01-01`, `${y}-01-31`, f)));
    const out = stationRows(260, st, { per: "kalendermaand", groups: ["temperatuur", "neerslag"], period: { van: "2023-01-01", tot: "2025-01-31" } });
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0]).toMatchObject({ periode: "01", jaren: 2, compleet: false, tgGem: 5, vorstdagen: 31, rhSom: 62, txMax: 12, txMaxDatum: "2024-01-15", tgOntbrekend: 0 });
  });

  test("kalendermaand sorted 01..12, compleet when every occurrence is complete", () => {
    const r = run("kalendermaand", "2024-01-01", "2025-12-31", () => TEMP, ["temperatuur"]);
    expect(r.rows.map((x) => x.periode)).toEqual(["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12"]);
    expect(r.rows.every((x) => x.compleet === true && x.jaren === 2)).toBe(true);
  });

  test("a bucket without any value of the chosen groups is left out", () => {
    expect(run("maand", "2025-01-01", "2025-03-31", (d) => (d < "2025-02-01" ? { TG: 1 } : { RH: 5 }), ["temperatuur"]).rows.map((x) => x.periode)).toEqual(["2025-01"]);
  });

  test("bucketCount per mode", () => {
    const p = { van: "1901-01-01", tot: "2025-12-31" };
    expect([bucketCount("maand", p), bucketCount("jaar", p), bucketCount("seizoen", p), bucketCount("kalendermaand", p), bucketCount("periode", p)]).toEqual([1500, 125, 501, 12, 1]);
  });
});

describe("clamping and missing days", () => {
  test("ontbrekend counts calendar days up to the end only; the month is incomplete", () => {
    const r = run("maand", "2025-12-01", "2025-12-31", (d) => (d === "2025-12-04" ? { ...TEMP, TG: null } : d <= "2025-12-10" ? TEMP : undefined), ["temperatuur"], { van: "2025-12-01", tot: "2025-12-10" });
    expect(r.rows[0]).toMatchObject({ tgOntbrekend: 1, compleet: false });
  });

  test("a month inside the clamped period without a gap is complete only when it reaches its last day", () => {
    const r = run("maand", "2025-11-01", "2025-12-10", () => TEMP, ["temperatuur"]);
    expect(r.rows.map((x) => [x.periode, x.compleet])).toEqual([["2025-11", true], ["2025-12", false]]);
  });

  test.each([
    ["period reaches the lag: newest data day decides", "2026-12-19", "2026-12-17", "2026-12-21", "2026-12-17"],
    ["no data at all: today-2 stays", "2026-12-19", "", "2026-12-21", "2026-12-19"],
    ["an old period ignores a short newest", "2010-12-31", "2000-01-01", "2026-12-21", "2010-12-31"],
  ])("effectiveEnd: %s", (_n, tot, newest, today, want) => {
    expect(effectiveEnd(tot, newest, today)).toBe(want);
  });
});

describe("helpers", () => {
  test("codesFor and parseGroups", () => {
    expect(codesFor(["temperatuur", "neerslag", "zon", "wind"])).toEqual(["TG", "TN", "TX", "RH", "SQ", "SP", "FG", "FHX", "FXX"]);
    expect(parseGroups(undefined)).toEqual(["temperatuur", "neerslag", "zon"]);
    expect(parseGroups(["Wind", "temperatuur"])).toEqual(["temperatuur", "wind"]);
    expect(() => parseGroups(["luchtdruk"])).toThrow(ToolInputError);
  });

  test("chunk TTL: closed 30 days, the chunk holding today 3 hours", () => {
    const chunks = decadeChunks({ van: "2015-01-01", tot: "2026-12-19" }, "2026-12-21");
    expect(chunks.map((c) => [c.van, chunkTtl(c)])).toEqual([["2015-01-01", 30 * 86_400], ["2021-01-01", 3 * 3_600]]);
    expect(chunkTtl(chunks[0] as never)).toBe(30 * 86_400);
    expect(chunkTtl(chunks.at(-1) as never)).toBe(3 * 3_600);
  });

  test("bestCandidate: the nearest whose years cover most of the period; the nearest on a tie", () => {
    const st = (code: number, sinds: number | null, tot: number | null) => ({ station: { code, sinds, tot } as never, afstandKm: code });
    const p = { van: "1960-01-01", tot: "2000-12-31" };
    expect(bestCandidate([st(1, 1990, null), st(2, 1950, 2005), st(3, 1950, 2005)], p)?.station.code).toBe(2);
    expect(bestCandidate([st(1, 1950, null), st(2, 1950, null)], p)?.station.code).toBe(1);
    // from 90 % of the years on, the nearer station is enough
    expect(bestCandidate([st(1, 1964, null), st(2, 1950, null)], p)?.station.code).toBe(1);
    expect(bestCandidate([st(1, 1965, null), st(2, 1950, null)], p)?.station.code).toBe(2);
    expect(bestCandidate([], p)).toBeUndefined();
  });
});

const route = knmiRoute();
const DAILY = "https://www.daggegevens.knmi.nl/klimatologie/daggegevens";
const dataCalls = () => world().calls.filter((c) => c.url.includes("daggegevens?") && !c.url.includes("stns=ALL"));

function summary(input: Record<string, unknown>, cell?: Cell) {
  return runDriven(callE("knmi_summary", input), { route: knmiRoute(cell) });
}

describe("knmi_summary tool", () => {
  test("output shape: monthly values of one year, one request per chunk with the codes of every group, documented example decodes", async () => {
    const r = await summary({ stations: ["260", "De Bilt"], van: "2025", per: "maand" });
    expect(r.per).toBe("maand");
    expect(r.stations).toEqual([{ code: 260, naam: "De Bilt", dekking: 1 }]);
    expect(rows(r)).toHaveLength(12);
    expect(rows(r)[0]).toMatchObject({ station: 260, periode: "2025-01", compleet: true });
    expect(new Set(rows(r).map((x) => Object.keys(x).join()))).toHaveLength(1);
    expect(dataCalls().map((c) => c.url)).toEqual([`${DAILY}?stns=260&vars=TG:TN:TX:RH:SQ:SP:FG:FHX:FXX&start=20250101&end=20251231`]);
    expect(r.eenheden).toMatchObject({ temperatuur: "°C", neerslag: "mm", zon: "h (sq), % (sp)" });
    expect((r.eenheden as Record<string, string>).dagen).toContain("zomerseDagen TX ≥ 25 °C");
    expect((r.eenheden as Record<string, string>).dagen).toContain("zeerNatteDagen RH ≥ 10 mm");
    expect((r.bron as string[])).toEqual([`${DAILY}?stns=260&vars=TG:TN:TX:RH:SQ:SP:FG:FHX:FXX&start=20250101&end=20251231`]);
    expect(notes(r)).toContain("decade chunks");
    expect(notes(r)).toContain("not homogenised");
    expect(notes(r)).toContain("https://www.knmi.nl/nederland-nu/klimatologie/daggegevens");
    expect(notes(r)).toContain("knmi_rain has the");
  });

  test("groups pick the codes; no rain note without neerslag", async () => {
    const r = await summary({ stations: ["260"], van: "2025-12", variabelen: ["wind"], per: "periode" });
    expect(dataCalls()[0]?.url).toContain("vars=TG:TN:TX:RH:SQ:SP:FG:FHX:FXX");
    expect(rows(r)).toHaveLength(1);
    expect(rows(r)[0]).toMatchObject({ periode: "2025-12-01/2025-12-31", compleet: true });
    expect(notes(r)).not.toContain("knmi_rain has the");
  });

  test("a period reaching into the lag is clamped with a note; the month is incomplete", async () => {
    const r = await summary({ stations: ["260"], van: "2026-12", variabelen: ["temperatuur"] });
    expect(rows(r)[0]).toMatchObject({ periode: "2026-12", compleet: false, tgOntbrekend: 0 });
    expect(notes(r)).toContain("data tot 2026-12-19");
  });

  test("a period after the latest day: no data request, empty rows with a reason", async () => {
    const r = await summary({ stations: ["260"], van: "2026-12-20", per: "periode" });
    expect(rows(r)).toEqual([]);
    expect(r.stations).toEqual([{ code: 260, naam: "De Bilt", dekking: 0 }]);
    expect(r.bron).toEqual([`${DAILY}?stns=260&vars=TG:TN:TX:RH:SQ:SP:FG:FHX:FXX&start=20261220&end=20261220`]);
    expect(dataCalls()).toHaveLength(0);
    expect(notes(r)).toContain("data tot 2026-12-19");
  });

  test("every choice of variabelen shares the same requests and shows its own values only", async () => {
    // wind from 2025 on, everything else from 2024
    const cell: Cell = (s, d, h, c) => (c === "RH" ? -1 : d < "2025" && c.startsWith("F") ? null : 100);
    const out = await runDriven(
      Effect.gen(function* () {
        yield* callE("knmi_summary", { stations: ["260"], van: "2024", tot: "2025", per: "jaar" });
        const before = dataCalls().length;
        const temp = yield* callE("knmi_summary", { stations: ["260"], van: "2024", tot: "2025", per: "jaar", variabelen: ["temperatuur"] });
        const wind = yield* callE("knmi_summary", { stations: ["260"], van: "2024", tot: "2025", per: "jaar", variabelen: ["wind"] });
        return { before, after: dataCalls().length, temp, wind };
      }),
      { route: knmiRoute(cell) },
    );
    expect(out.after).toBe(out.before);
    expect(notes(out.temp)).not.toContain("-1");
    expect(rows(out.wind).map((x) => x.periode)).toEqual(["2025"]);
    expect(notes(out.wind)).toContain("first data 2025-01-01");
  });

  test("trace -1 counts as 0 and says so", async () => {
    const r = await summary({ stations: ["260"], van: "2025-12", per: "periode", variabelen: ["neerslag"] }, (s, d, h, c) => (c === "RH" ? -1 : 100 + s));
    expect(rows(r)[0]).toMatchObject({ rhSom: 0, natteDagen: 0 });
    expect(notes(r)).toContain("-1");
  });

  test("1901-2026 × 5 stations per jaar: 13 decade requests, 630 rows, within caps", async () => {
    const r = await summary({ stations: ["260", "235", "280", "310", "380"], van: "1901", tot: "2026", per: "jaar", variabelen: ["temperatuur"] });
    expect(dataCalls()).toHaveLength(13);
    expect(rows(r)).toHaveLength(5 * 126);
    expect(rows(r).length).toBeLessThanOrEqual(1_200);
    expect(JSON.stringify(rows(r)).length).toBeLessThan(200_000);
    expect(notes(r)).toContain("data tot 2026-12-19");
  }, 60_000);

  test("default groups, 5 stations, 1901-2026 per jaar: refused up-front by size, no request at all, hint never names per jaar", async () => {
    const e = await runDriven(Effect.flip(callE("knmi_summary", { stations: ["260", "235", "280", "310", "380"], van: "1901", tot: "2026", per: "jaar" })), { route });
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).message).toContain("kB of rows");
    expect(String((e as ToolInputError).hint)).not.toContain("per jaar");
    expect(String((e as ToolInputError).hint)).toContain("per periode");
    expect(world().calls).toHaveLength(0);
  });

  test("the size estimate is not below the real JSON of a full row", () => {
    const r = run("jaar", "2025-01-01", "2025-12-31", () => FULL);
    expect(estimateBytes(["temperatuur", "neerslag", "zon", "wind"], 1)).toBeGreaterThanOrEqual(JSON.stringify(r.rows[0]).length);
  });

  test("maand, jaar and seizoen widen the period to whole buckets; periode and kalendermaand do not", () => {
    const p = { van: "2025-03-10", tot: "2025-04-05" };
    expect(widenPeriod("maand", p)).toEqual({ period: { van: "2025-03-01", tot: "2025-04-30" }, note: "period widened to whole months: 2025-03-01/2025-04-30" });
    expect(widenPeriod("jaar", p).period).toEqual({ van: "2025-01-01", tot: "2025-12-31" });
    expect(widenPeriod("seizoen", { van: "2025-01-15", tot: "2025-12-05" })).toMatchObject({ period: { van: "2024-12-01", tot: "2025-11-30" }, note: "period set to whole seasons: 2024-12-01/2025-11-30" });
    expect(widenPeriod("periode", p)).toEqual({ period: p, note: null });
    expect(widenPeriod("kalendermaand", p).note).toBeNull();
    expect(widenPeriod("maand", { van: "2025-03-01", tot: "2025-04-30" }).note).toBeNull();
  });

  test("seasons belong to the year they end in: van 2025 per seizoen is winter 2024/25 … herfst 2025", () => {
    expect(widenPeriod("seizoen", { van: "2025-01-01", tot: "2025-12-31" }).period).toEqual({ van: "2024-12-01", tot: "2025-11-30" });
    expect(widenPeriod("seizoen", { van: "2025-04-15", tot: "2025-04-20" }).period).toEqual({ van: "2025-03-01", tot: "2025-05-31" });
    expect(widenPeriod("seizoen", { van: "2025-03-05", tot: "2025-04-10" }).period).toEqual({ van: "2025-03-01", tot: "2025-05-31" });
    expect(widenPeriod("seizoen", { van: "2024-12-01", tot: "2025-02-28" }).note).toBeNull();
  });

  test("van 2025 per seizoen through the tool: four seasons, no winter 2025/26", async () => {
    const r = await summary({ stations: ["260"], van: "2025", per: "seizoen", variabelen: ["temperatuur"] });
    expect(rows(r).map((x) => x.periode)).toEqual(["winter 2024/25", "lente 2025", "zomer 2025", "herfst 2025"]);
    expect(notes(r)).toContain("period set to whole seasons: 2024-12-01/2025-11-30");
  });

  test("buckets before the station's first data are left out and counted, with the first data day", async () => {
    // no rows at all before 2025-03-01: the CSV simply starts there
    const r = run("maand", "2025-03-01", "2025-06-30", () => FULL, ["temperatuur"], { van: "2025-01-01", tot: "2025-06-30" });
    expect(r.rows).toHaveLength(4);
    expect(r.leftOut).toBe(2);
    const tool = await summary({ stations: ["260"], van: "2025", per: "maand", variabelen: ["temperatuur"] }, (s, d, h, c) => (d < "2025-03-01" ? null : defaultCellOf(s, d, h, c)));
    expect(notes(tool)).toContain("station 260: 2 buckets without data left out (first data 2025-03-01)");
  });

  test("compleet ignores a chosen group the station does not measure (per its profile)", () => {
    const st = newState();
    addChunk(st, parseKnmiCsv(csvOf("2025-01-01", "2025-01-31", () => ({ TG: 10, TN: 5, TX: 15 }))));
    const p = { van: "2025-01-01", tot: "2025-01-31" };
    const all = stationRows(260, st, { per: "maand", groups: ["temperatuur", "zon"], period: p });
    const some = stationRows(260, st, { per: "maand", groups: ["temperatuur", "zon"], period: p, measured: ["temperatuur"] });
    expect(all.rows[0]?.compleet).toBe(false);
    expect(some.rows[0]?.compleet).toBe(true);
  });

  test("a mid-month period is widened: the first month is whole and compleet, with a note", async () => {
    const r = await summary({ stations: ["260"], van: "2025-03-10", tot: "2025-04-05", per: "maand", variabelen: ["temperatuur"] });
    expect(rows(r).map((x) => [x.periode, x.compleet])).toEqual([["2025-03", true], ["2025-04", true]]);
    expect(notes(r)).toContain("period widened to whole months: 2025-03-01/2025-04-30");
  });

  test("buckets without data are counted, with the first day that has data", async () => {
    const cell: Cell = (s, d, h, c) => (d < "2025-06-01" ? null : 100 + c.length);
    const r = await summary({ stations: ["260"], van: "2025", per: "maand", variabelen: ["temperatuur"] }, cell);
    expect(rows(r)).toHaveLength(7);
    expect(notes(r)).toContain("station 260: 5 buckets without data left out (first data 2025-06-01)");
  });

  test("named active station without a chosen group: unmeasured note", async () => {
    const r = await summary({ stations: ["340"], van: "2025-12", per: "periode", variabelen: ["temperatuur", "zon"] });
    expect(notes(r)).toMatch(/340 \S.* measures no zon/);
    expect(notes(r)).toContain("measures no zon: those fields are empty; use bij with variabelen to get the nearest station that measures them");
  });

  test("a station whose data stops before the period's end names its last data day", async () => {
    const cell: Cell = (s, d, h, c) => (d > "2025-09-30" ? null : 100 + c.length);
    const r = await summary({ stations: ["260"], van: "2025", per: "maand", variabelen: ["temperatuur"] }, cell);
    expect(notes(r)).toContain("station 260: 3 buckets without data left out (first data 2025-01-01, last data 2025-09-30)");
  });

  test("seizoen: only tot moves earlier, van stays: 'set'", () => {
    expect(widenPeriod("seizoen", { van: "2025-03-01", tot: "2025-07-15" })).toEqual({ period: { van: "2025-03-01", tot: "2025-05-31" }, note: "period set to whole seasons: 2025-03-01/2025-05-31" });
  });

  test("tot moving earlier says 'set', not 'widened'", () => {
    expect(widenPeriod("seizoen", { van: "2025-11-15", tot: "2026-01-10" })).toEqual({ period: { van: "2025-09-01", tot: "2025-11-30" }, note: "period set to whole seasons: 2025-09-01/2025-11-30" });
  });

  test("bij without variabelen needs only the temperature: the nearest station without zon is used", async () => {
    const { pdok } = await import("../pdok/helpers.ts");
    const r0 = withoutSun(knmiRoute(), [240]);
    const r = await runDriven(callE("knmi_summary", { bij: "Dam 1, Amsterdam", van: "2025-12", per: "periode" }), { route: (u, c) => pdok(u, c) ?? r0(u, c) });
    expect((r.stations as { code: number }[])[0]?.code).toBe(240);
    expect(notes(r)).toContain("240 Schiphol Airport measures no zon: those fields are empty; name variabelen to get the nearest station that measures them");
  });

  test("too many rows is refused before any request, with the hint", async () => {
    const e = await runDriven(Effect.flip(callE("knmi_summary", { stations: ["260"], van: "1901", tot: "2026", per: "maand" })), { route });
    expect(e).toBeInstanceOf(ToolInputError);
    expect(String((e as ToolInputError).hint)).toContain("per jaar");
    expect(world().calls).toHaveLength(0);
  });

  test.each([
    ["van required", { stations: ["260"] }],
    ["both choices", { stations: ["260"], bij: "Utrecht", van: "2025" }],
    ["unknown group", { stations: ["260"], van: "2025", variabelen: ["luchtdruk"] }],
    ["six stations", { stations: ["1", "2", "3", "4", "5", "6"], van: "2025" }],
  ])("bad input: %s", async (_n, input) => {
    expect(await runDriven(Effect.flip(callE("knmi_summary", input)), { route })).toBeDefined();
  });

  test("upstream 500 on a chunk → error, not an empty result", async () => {
    const bad = (u: URL, c: never) => (u.searchParams.get("stns") === "ALL" ? route(u, c) : text("boom", 500));
    const e = await runDriven(Effect.flip(callE("knmi_summary", { stations: ["260"], van: "2025" })), { route: bad as never });
    expect(e).toBeInstanceOf(UpstreamError);
  });

  test("chunk cache: a closed decade is fetched once, the chunk holding today again after 3 hours", async () => {
    const both = Effect.gen(function* () {
      yield* callE("knmi_summary", { stations: ["260"], van: "2015", tot: "2026", per: "jaar", variabelen: ["temperatuur"] });
      return yield* callE("knmi_summary", { stations: ["260"], van: "2015", tot: "2026", per: "jaar", variabelen: ["temperatuur"] }, NOW + 4 * 3_600_000);
    });
    await runDriven(both, { route });
    const urls = dataCalls().map((c) => c.url);
    expect(urls.filter((u) => u.includes("start=20150101"))).toHaveLength(1);
    expect(urls.filter((u) => u.includes("start=20210101"))).toHaveLength(2);
  });

  test("bij: the candidate with the best history; no extra data request", async () => {
    const { pdok } = await import("../pdok/helpers.ts");
    const r = await runDriven(callE("knmi_summary", { bij: "Dam 1, Amsterdam", van: "2025-12", per: "periode" }), { route: (u, c) => pdok(u, c) ?? route(u, c) });
    expect(r.plaats).toBeDefined();
    expect(dataCalls()).toHaveLength(1);
    expect((r.stations as Record<string, unknown>[])[0]).toHaveProperty("afstandKm");
  });

  test("bij: every nearer station passed over for its years is named", async () => {
    const { pdok } = await import("../pdok/helpers.ts");
    const r = await runDriven(callE("knmi_summary", { bij: "Dam 1, Amsterdam", van: "1930", tot: "2000", per: "periode", variabelen: ["temperatuur"] }), { route: (u, c) => pdok(u, c) ?? route(u, c) });
    const chosen = (r.stations as { code: number; afstandKm: number }[])[0];
    const note = (r.notities as string[]).find((n) => n.includes("less of the period")) ?? "";
    expect(chosen).toBeDefined();
    expect(note.match(/\(\d+(\.\d+)? km/g)).toHaveLength(2);
  });

  test("description and size: says what it answers, not homogenised, from 1901", () => {
    const t = source.tools.find((x) => x.name === "knmi_summary");
    expect(t?.description).toContain("1901");
    expect(t?.description).toContain("Not homogenised");
    expect(t?.description).toContain("kalendermaand");
    expect(source.tools.reduce((n, x) => n + x.description.length, 0)).toBeLessThan(2_400);
  });
});
void json;

describe("completeness per group", () => {
  // April 2023 has temperature only and April 2024 everything
  const april = (d: string): Day | undefined => {
    if (d.slice(5, 7) !== "04") return undefined;
    return d < "2024" ? { TG: 80, TN: 40, TX: d === "2023-04-15" ? 255 : 120 } : FULL;
  };
  const over = { van: "2023-01-01", tot: "2024-12-31" };

  test("a kalendermaand keeps a group's months when another group is missing, and says jaren per group", () => {
    const out = run("kalendermaand", over.van, over.tot, april, ["temperatuur", "neerslag"], over);
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0]).toMatchObject({ periode: "04", compleet: false, tgJaren: 2, rhJaren: 1, tgGem: 9, txMax: 25.5, txMaxDatum: "2023-04-15", rhSom: 60 });
    expect(out.rows[0]).not.toHaveProperty("jaren");
    expect(run("kalendermaand", over.van, over.tot, april, ["temperatuur"], over).rows[0]).toMatchObject({ jaren: 2, compleet: true, tgGem: 9 });
  });

  test("a kalendermaand without any complete month still has the extremes", () => {
    const f = (d: string): Day | undefined => (d.slice(0, 7) !== "2024-04" || d === "2024-04-02" ? undefined : FULL);
    const out = run("kalendermaand", over.van, over.tot, f, ["temperatuur"], over);
    expect(out.rows[0]).toMatchObject({ periode: "04", jaren: 0, compleet: false, tgGem: null, txGem: null, vorstdagen: null, txMax: 15, txMaxDatum: "2024-04-01" });
  });

  test.each(["TN", "TX", "FHX", "FXX", "SP"] as const)("a month with a day without %s is not compleet", (code) => {
    const r = run("maand", "2025-12-01", "2025-12-31", (d) => ({ ...FULL, [code]: d === "2025-12-10" ? null : FULL[code] }));
    expect(r.rows[0]?.compleet).toBe(false);
  });

  test("gusts that were never measured do not make a month incomplete", () => {
    const r = run("maand", "2025-12-01", "2025-12-31", () => ({ ...FULL, FHX: null, FXX: null }));
    expect(r.rows[0]).toMatchObject({ compleet: true, fgGem: 4, fxxMax: null });
    const calendar = run("kalendermaand", "2025-12-01", "2025-12-31", () => ({ ...FULL, FXX: null }), ["wind"]);
    expect(calendar.rows[0]).toMatchObject({ compleet: true, jaren: 1 });
  });

  test("a gap in the gusts leaves the wind mean of that month in", () => {
    const r = run("kalendermaand", "2025-12-01", "2025-12-31", (d) => ({ ...FULL, FXX: d === "2025-12-10" ? null : 120 }), ["wind"]);
    expect(r.rows[0]).toMatchObject({ jaren: 1, compleet: false, fgGem: 4 });
  });
});

describe("completeness per column", () => {
  const over = { van: "2023-01-01", tot: "2024-12-31" };
  // April 2023 lacks TN on one day, April 2024 lacks TX on one day
  const april = (d: string): Day | undefined => {
    if (d.slice(5, 7) !== "04") return undefined;
    return { ...FULL, TG: d < "2024" ? 80 : 100, TN: d === "2023-04-10" ? null : d < "2024" ? 40 : 60, TX: d === "2024-04-10" ? null : d < "2024" ? 120 : 140 };
  };

  test("each mean and count takes the months complete for its own column", () => {
    const out = run("kalendermaand", over.van, over.tot, april, ["temperatuur"], over);
    expect(out.rows[0]).toMatchObject({ jaren: 2, compleet: false, tgGem: 9, tnGem: 6, txGem: 12, vorstdagen: 0, warmeDagen: 0 });
    expect(out.fewer).toEqual(["TN", "TX"]);
  });

  test("sunshine percentage rests on its own months", () => {
    const f = (d: string): Day | undefined => (d.slice(5, 7) !== "04" ? undefined : { ...FULL, SP: d === "2023-04-10" ? null : d < "2024" ? 10 : 70 });
    const out = run("kalendermaand", over.van, over.tot, f, ["zon"], over);
    expect(out.rows[0]).toMatchObject({ jaren: 2, spGem: 70 });
    expect(out.fewer).toEqual(["SP"]);
  });

  test("a month with TN and TX but no TG is a row", () => {
    const f = (): Day => ({ TN: 40, TX: 120 });
    const month = run("maand", "2025-04-01", "2025-04-30", f, ["temperatuur"]);
    expect(month.leftOut).toBe(0);
    expect(month.rows[0]).toMatchObject({ compleet: false, tgGem: null, tnGem: 4, txMax: 12, tgOntbrekend: 30 });
    expect(run("kalendermaand", "2025-04-01", "2025-04-30", f, ["temperatuur"]).rows[0]).toMatchObject({ jaren: 0, tnGem: 4, txGem: 12 });
  });

  test("a group with data and no complete month still counts when the years are compared", () => {
    const f = (d: string): Day | undefined => (d.slice(5, 7) !== "04" ? undefined : { ...FULL, RH: d.endsWith("-10") ? null : 20 });
    const out = run("kalendermaand", over.van, over.tot, f, ["temperatuur", "neerslag"], over);
    expect(out.rows[0]).toMatchObject({ tgJaren: 2, rhJaren: 0 });
  });

  test("an unmeasured group that shows values decides compleet", () => {
    const st = newState();
    addChunk(st, parseKnmiCsv(csvOf("2025-01-01", "2025-01-31", (d) => ({ ...FULL, RH: d < "2025-01-20" ? 20 : null }))));
    const ctx: Ctx = { per: "maand", groups: ["temperatuur", "neerslag"], period: { van: "2025-01-01", tot: "2025-01-31" }, measured: ["temperatuur"] };
    expect(stationRows(260, st, ctx).rows[0]?.compleet).toBe(false);
  });

  test("a row that nothing in it explains names the column with missing days", () => {
    const f = (d: string): Day => ({ ...FULL, FXX: d === "2025-12-10" ? null : 120 });
    expect(run("maand", "2025-12-01", "2025-12-31", f, ["wind"]).gaps).toEqual({ columns: ["FXX"], periods: ["2025-12"] });
    expect(run("kalendermaand", "2025-12-01", "2025-12-31", f, ["wind"]).gaps).toEqual({ columns: ["FXX"], periods: ["12"] });
    // a gap in the main column shows as ...Ontbrekend
    expect(run("maand", "2025-12-01", "2025-12-31", (d) => ({ ...FULL, FG: d === "2025-12-10" ? null : 40 }), ["wind"]).gaps).toBeUndefined();
  });

  test("dekking is rounded down: 1 only when nothing is missing", () => {
    const out = run("jaar", "2025-01-01", "2025-12-31", (d) => (d === "2025-05-05" ? undefined : FULL), ["temperatuur"]);
    expect(out.dekking).toBe(0.99);
  });
});

describe("knmi_summary notes on completeness", () => {
  test("name the columns that lack days and those that rest on other years", async () => {
    const cell: Cell = (_s, d, _h, c) => (c === "FXX" && d === "2025-04-10" ? null : c === "TN" && d === "2025-04-10" ? null : 100);
    const wind = await summary({ stations: ["260"], van: "2025-04", variabelen: ["wind"] }, cell);
    expect(notes(wind)).toContain("station 260: compleet false where FXX lacks days (2025-04).");
    const calendar = await summary({ stations: ["260"], van: "2024-04", tot: "2025-04", variabelen: ["temperatuur"], per: "kalendermaand" }, cell);
    expect(notes(calendar)).toContain("station 260: TN rests on other years than jaren in some calendar months.");
    expect(notes(calendar)).toContain("fewer years");
  });
});

describe("gap notes", () => {
  const gusts = (d: string): Day => ({ ...FULL, FXX: d.endsWith("-10") ? null : 120 });

  test("a chosen group the station lacks does not hide the column that makes a row incomplete", () => {
    const st = newState();
    addChunk(st, parseKnmiCsv(csvOf("2025-01-01", "2025-01-31", (d) => ({ ...gusts(d), RH: null }))));
    const ctx: Ctx = { per: "maand", groups: ["neerslag", "wind"], period: { van: "2025-01-01", tot: "2025-01-31" }, measured: ["wind"] };
    expect(stationRows(260, st, ctx).gaps).toEqual({ columns: ["FXX"], periods: ["2025-01"] });
  });

  test("seasons stay in time order, calendar months in month order", () => {
    const seasons = run("seizoen", "2023-12-01", "2024-11-30", gusts, ["wind"]).gaps?.periods;
    expect(seasons).toEqual(["winter 2023/24", "lente 2024", "zomer 2024", "herfst 2024"]);
    const months = run("kalendermaand", "2023-12-01", "2024-02-29", gusts, ["wind"]).gaps?.periods;
    expect(months).toEqual(["01", "02", "12"]);
  });

  test("the same number of other months is named too", () => {
    const f = (d: string): Day => ({ ...FULL, TG: d === "2023-04-05" ? null : 100, TN: d === "2024-04-05" ? null : 50 });
    expect(run("kalendermaand", "2023-04-01", "2024-04-30", (d) => (d.slice(5, 7) === "04" ? f(d) : undefined), ["temperatuur"], { van: "2023-01-01", tot: "2024-12-31" }).fewer).toEqual(["TN", "TX"]);
  });

  test("every calendar month is named in the note", async () => {
    const cell: Cell = (_s, d, _h, c) => (c === "TG" && d.endsWith("-10") ? null : 100);
    const r = await summary({ stations: ["260"], van: "2024", variabelen: ["temperatuur"], per: "kalendermaand" }, cell);
    expect(notes(r)).toContain("lacks days (01, 02, 03, 04, 05, 06, 07, 08, 09, 10, 11, 12).");
  });
});
