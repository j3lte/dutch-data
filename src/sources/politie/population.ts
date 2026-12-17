/**
 * Inhabitants for per-1000 rates, from CBS StatLine through the cbs source (its own cache):
 *  - GM/PV/LD/NL: 03759ned "Bevolking op 1 januari" (M000352) of the period's year; the nearest year when the year
 *    is missing (new gemeenten such as Dijk en Waard 2022, years beyond the table);
 *  - RE (politie-eenheid): sum of its gemeenten (Gebieden in Nederland);
 *  - WK/BU: T001036 of the newest "Kerncijfers wijken en buurten" with values (previous year as fallback). The politie
 *    wijk/buurt tables use the same indeling. WP (woonplaats): none.
 * Everything one table needs goes into a single server-side filtered request (1–3 calls in all).
 */
import { Effect } from "effect";
import { num } from "../../lib/numbers.ts";
import { buildQuery, getCodes, getMeta, latestTable, run, vastCode, type CatEntry, type Result } from "../cbs/lib.ts";
import type { Pol } from "./client.ts";
import { hierarchy } from "./regions.ts";

const T_BEV = "03759ned";
const KWB = /^Kerncijfers wijken en buurten \d{4}$/;
const WB = /^(WK|BU)/;
const REGIO = /^(GM|PV|LD|NL)/;
const REGIO_PREFIX = /^(GM|PV|LD)/;
/** Gap fill fetches every year since 2012 for these codes: only for a few. */
const MAX_GAP_CODES = 60;

export interface Population {
  get(code: string, year: number): number | null;
  bron: string[];
}

/** Inhabitants per gemeente/provincie/landsdeel/NL code and year. */
type YearMap = Map<string, Map<number, number>>;

function firstColumn(r: Result): string {
  return Object.keys(r.kolommen)[0] ?? "";
}

/** The newest Kerncijfers wijken en buurten and, when there is one, the year before (fallback for missing codes). */
function kwbTables(): Pol<CatEntry[]> {
  return Effect.gen(function* () {
    const now = yield* latestTable(KWB);
    const prev = yield* Effect.orElseSucceed(latestTable(KWB, String(Number(now.title.slice(-4)) - 1)), () => undefined);
    return prev ? [now, prev] : [now];
  });
}

/** The codes a Kerncijfers table has, comma-joined (a code it lacks would fail the whole request). */
function listedCodes(tableId: string, codes: readonly string[]): Pol<string> {
  return Effect.gen(function* () {
    const known = new Set((yield* getCodes(yield* getMeta(tableId), "WijkenEnBuurten")).codes.map((c) => c.id));
    return codes.filter((c) => known.has(c)).join(",");
  });
}

/** T001036 (inwoners) for `sel` into `wb`; a code already known (from a newer table) is kept. */
function fetchWijkBuurt(tableId: string, sel: string, wb: Map<string, number>): Pol<void> {
  return Effect.map(
    Effect.flatMap(buildQuery(tableId, { WijkenEnBuurten: sel }, "T001036"), (q) => run(q)),
    (r) => addWijkBuurt(r, wb),
  );
}

function addWijkBuurt(r: Result, wb: Map<string, number>): void {
  const k = firstColumn(r);
  const fixed = vastCode(r, "WijkenEnBuurten");
  for (const x of r.rijen) {
    const c = typeof x.WijkenEnBuurten === "string" ? x.WijkenEnBuurten : fixed;
    const v = num(x[k]);
    if (c && v != null && !wb.has(c)) wb.set(c, v);
  }
}

/** WK/BU inhabitants: the listed codes, or every code under a WK/BU prefix (one prefix-filtered call). */
function wijkBuurtPopulation(wbCodes: readonly string[], prefix: string | undefined, bron: Set<string>): Pol<Map<string, number>> {
  return Effect.gen(function* () {
    const wb = new Map<string, number>();
    const wbPrefix = !!prefix && WB.test(prefix);
    if (!wbCodes.length && !wbPrefix) return wb;
    // the older table only fills what the newer one lacks: sequential
    for (const t of yield* kwbTables()) {
      const missing = wbCodes.filter((c) => !wb.has(c));
      if (!wbPrefix && !missing.length) break;
      const sel = wbPrefix ? `${prefix}*` : yield* listedCodes(t.id, missing);
      if (!sel) continue;
      yield* fetchWijkBuurt(t.id, sel, wb);
      // one population per area: a series over several years divides every year by this newest count
      bron.add(`${t.id} (${t.title}, inwoners 1 januari; the same population for every period)`);
      if (wbPrefix) break;
    }
    return wb;
  });
}

/** Member gemeenten per politie-eenheid (RE) code. */
function eenheidMembers(codes: readonly string[]): Pol<Map<string, string[]>> {
  return Effect.gen(function* () {
    const reCodes = codes.filter((c) => c.startsWith("RE"));
    const reMembers = new Map<string, string[]>();
    if (!reCodes.length) return reMembers;
    const h = yield* hierarchy();
    for (const c of reCodes) reMembers.set(c, h.members.get(c) ?? []);
    return reMembers;
  });
}

/** GM/PV/LD/NL codes to look up: the listed ones plus every eenheid's member gemeenten. */
function regioCodesOf(codes: readonly string[], reMembers: ReadonlyMap<string, readonly string[]>): Set<string> {
  const regioCodes = new Set<string>();
  for (const c of codes) if (REGIO.test(c)) regioCodes.add(c);
  for (const ms of reMembers.values()) for (const g of ms) regioCodes.add(g);
  return regioCodes;
}

function put(regio: YearMap, code: string, year: number, v: number): void {
  let m = regio.get(code);
  if (!m) {
    m = new Map();
    regio.set(code, m);
  }
  m.set(year, v);
}

/** M000352 (Bevolking op 1 januari) for the period keys `ks` and the regions `sel` into `regio`. */
function fetchBevolking(ks: readonly string[], sel: string, regio: YearMap): Pol<void> {
  return Effect.map(
    Effect.flatMap(buildQuery(T_BEV, { RegioS: sel, Perioden: ks.join(",") }, "M000352"), (q) => run(q)),
    (r) => addBevolking(r, regio),
  );
}

function addBevolking(r: Result, regio: YearMap): void {
  const k = firstColumn(r);
  const fr = vastCode(r, "RegioS");
  const fp = vastCode(r, "Perioden");
  for (const x of r.rijen) {
    const code = typeof x.RegioS === "string" ? x.RegioS : fr;
    const per = typeof x.Perioden === "string" ? x.Perioden : fp;
    const v = num(x[k]);
    if (code && per && v != null) put(regio, code, Number(per.slice(0, 4)), v);
  }
}

/** Year keys (JJ00) of the population table, sorted. */
function yearKeys(codes: readonly { id: string }[]): string[] {
  const avail: string[] = [];
  for (const c of codes) if (c.id.endsWith("JJ00")) avail.push(c.id);
  return avail.sort();
}

/** What a 03759ned lookup needs: the regions and years asked for, and the table's own years (sorted). */
interface RegioRequest {
  /** Codes the table has. */
  listed: string[];
  years: readonly number[];
  avail: string[];
}

/** Years beyond the table (e.g. 2027) or gemeenten that didn't exist yet: fetch all years, then take the nearest. */
function fillGaps(x: RegioRequest, regio: YearMap): Pol<void> {
  // a handful of years per code (x.years is small): constant work per code
  const gaps = x.listed.filter((c) => x.years.some((y) => !regio.get(c)?.has(y)));
  if (!gaps.length || gaps.length > MAX_GAP_CODES) return Effect.void;
  const since = x.avail.filter((k) => k >= "2012");
  return since.length ? fetchBevolking(since, gaps.join(","), regio) : Effect.void;
}

/** GM/PV/LD/NL inhabitants per year from 03759ned: the listed codes, or every code under a GM/PV/LD prefix. */
function regioPopulation(regioCodes: ReadonlySet<string>, years: readonly number[], geoPrefix: string | undefined, bron: Set<string>): Pol<YearMap> {
  return Effect.gen(function* () {
    const regio: YearMap = new Map();
    if (!regioCodes.size && !geoPrefix) return regio;
    const meta = yield* getMeta(T_BEV);
    const [pcl, rcl] = yield* Effect.all([getCodes(meta, "Perioden"), getCodes(meta, "RegioS")], { concurrency: "unbounded" });
    yield* fetchRegio({ regioCodes, years, geoPrefix, avail: yearKeys(pcl.codes), known: new Set(rcl.codes.map((c) => c.id)) }, regio);
    bron.add(`${T_BEV} (Bevolking op 1 januari)`);
    return regio;
  });
}

/** What regioPopulation looks up, against the table's own years and region codes. */
interface RegioLookup {
  regioCodes: ReadonlySet<string>;
  years: readonly number[];
  geoPrefix: string | undefined;
  avail: string[];
  known: Set<string>;
}

/** The asked years (or the latest), then the gaps. */
function fetchRegio(x: RegioLookup, regio: YearMap): Pol<void> {
  return Effect.gen(function* () {
    const { years, geoPrefix, avail, known } = x;
    const availSet = new Set(avail);
    const yrs = years.map((y) => `${y}JJ00`).filter((k) => availSet.has(k));
    const listed = [...x.regioCodes].filter((c) => known.has(c));
    const sel = geoPrefix ? `${geoPrefix}*` : listed.join(",");
    const last = avail[avail.length - 1];
    if (sel && (yrs.length || last)) yield* fetchBevolking(yrs.length ? yrs : [last as string], sel, regio);
    yield* fillGaps({ listed, years, avail }, regio);
  });
}

/** A code's population in `year`, else in the nearest year it has. */
export function nearestYear(regio: YearMap, code: string, year: number): number | null {
  const m = regio.get(code);
  if (!m) return null;
  const exact = m.get(year);
  if (exact !== undefined) return exact;
  // a code has at most ~15 years: scanning them is constant work per lookup; ties go to the earlier year
  let best: number | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const [y, v] of m) {
    const d = Math.abs(y - year);
    if (d < bestDist) {
      best = v;
      bestDist = d;
    }
  }
  return best;
}

/** An eenheid: the sum of its gemeenten; unknown when one of them is. */
export function memberSum(ms: readonly string[] | undefined, regio: YearMap, year: number): number | null {
  if (!ms?.length) return null;
  let sum = 0;
  for (const g of ms) {
    const v = nearestYear(regio, g, year);
    if (v == null) return null;
    sum += v;
  }
  return sum;
}

/** Population per code and year; `prefix` (GM, BU0363, …) asks for a whole level in one prefix-filtered call. */
export function population(codes: readonly string[], years: readonly number[], prefix?: string): Pol<Population> {
  return Effect.gen(function* () {
    const bron = new Set<string>();
    const wb = yield* wijkBuurtPopulation(codes.filter((c) => WB.test(c)), prefix, bron);
    const reMembers = yield* eenheidMembers(codes);
    const geoPrefix = prefix && REGIO_PREFIX.test(prefix) ? prefix : undefined;
    const regio = yield* regioPopulation(regioCodesOf(codes, reMembers), [...new Set(years)], geoPrefix, bron);
    return lookup(wb, reMembers, regio, [...bron]);
  });
}

/** The population lookup over what was fetched. */
function lookup(wb: ReadonlyMap<string, number>, reMembers: ReadonlyMap<string, string[]>, regio: YearMap, bron: string[]): Population {
  function get(code: string, year: number): number | null {
    if (WB.test(code)) return wb.get(code) ?? null;
    if (code.startsWith("RE")) return memberSum(reMembers.get(code), regio, year);
    return nearestYear(regio, code, year);
  }

  return { get, bron };
}
