/**
 * Inhabitants for per-1000 rates, from CBS StatLine through the cbs source (its own cache):
 *  - GM/PV/LD/NL: 03759ned "Bevolking op 1 januari" (M000352) of the period's year; the nearest year when the year
 *    is missing (new gemeenten such as Dijk en Waard 2022, years beyond the table);
 *  - RE (politie-eenheid): sum of its gemeenten (Gebieden in Nederland);
 *  - WK/BU: T001036 of the newest "Kerncijfers wijken en buurten" with values (previous year as fallback). The politie
 *    wijk/buurt tables use the same indeling. WP (woonplaats): none.
 * Everything one table needs goes into a single server-side filtered request (1–3 calls in all).
 */
import { num } from "../../lib/numbers.ts";
import { buildQuery, getCodes, getMeta, latestTable, run, vastCode, type CatEntry, type Result } from "../cbs/legacy/lib.ts";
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
async function kwbTables(): Promise<CatEntry[]> {
  const now = await latestTable(KWB);
  const prev = await latestTable(KWB, String(Number(now.title.slice(-4)) - 1)).catch(() => undefined);
  return prev ? [now, prev] : [now];
}

/** The codes a Kerncijfers table has, comma-joined (a code it lacks would fail the whole request). */
async function listedCodes(tableId: string, codes: readonly string[]): Promise<string> {
  const known = new Set((await getCodes(await getMeta(tableId), "WijkenEnBuurten")).codes.map((c) => c.id));
  return codes.filter((c) => known.has(c)).join(",");
}

/** T001036 (inwoners) for `sel` into `wb`; a code already known (from a newer table) is kept. */
async function fetchWijkBuurt(tableId: string, sel: string, wb: Map<string, number>): Promise<void> {
  const r = await run(await buildQuery(tableId, { WijkenEnBuurten: sel }, "T001036"));
  const k = firstColumn(r);
  const fixed = vastCode(r, "WijkenEnBuurten");
  for (const x of r.rijen) {
    const c = typeof x.WijkenEnBuurten === "string" ? x.WijkenEnBuurten : fixed;
    const v = num(x[k]);
    if (c && v != null && !wb.has(c)) wb.set(c, v);
  }
}

/** WK/BU inhabitants: the listed codes, or every code under a WK/BU prefix (one prefix-filtered call). */
async function wijkBuurtPopulation(wbCodes: readonly string[], prefix: string | undefined, bron: Set<string>): Promise<Map<string, number>> {
  const wb = new Map<string, number>();
  const wbPrefix = !!prefix && WB.test(prefix);
  if (!wbCodes.length && !wbPrefix) return wb;
  for (const t of await kwbTables()) {
    const missing = wbCodes.filter((c) => !wb.has(c));
    if (!wbPrefix && !missing.length) break;
    const sel = wbPrefix ? `${prefix}*` : await listedCodes(t.id, missing);
    if (!sel) continue;
    await fetchWijkBuurt(t.id, sel, wb);
    // one population per area: a series over several years divides every year by this newest count
    bron.add(`${t.id} (${t.title}, inwoners 1 januari; the same population for every period)`);
    if (wbPrefix) break;
  }
  return wb;
}

/** Member gemeenten per politie-eenheid (RE) code. */
async function eenheidMembers(codes: readonly string[]): Promise<Map<string, string[]>> {
  const reCodes = codes.filter((c) => c.startsWith("RE"));
  const reMembers = new Map<string, string[]>();
  if (!reCodes.length) return reMembers;
  const h = await hierarchy();
  for (const c of reCodes) reMembers.set(c, h.members.get(c) ?? []);
  return reMembers;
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
async function fetchBevolking(ks: readonly string[], sel: string, regio: YearMap): Promise<void> {
  const r = await run(await buildQuery(T_BEV, { RegioS: sel, Perioden: ks.join(",") }, "M000352"));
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
async function fillGaps(x: RegioRequest, regio: YearMap): Promise<void> {
  const gaps = x.listed.filter((c) => x.years.some((y) => !regio.get(c)?.has(y)));
  if (!gaps.length || gaps.length > MAX_GAP_CODES) return;
  const since = x.avail.filter((k) => k >= "2012");
  if (since.length) await fetchBevolking(since, gaps.join(","), regio);
}

/** GM/PV/LD/NL inhabitants per year from 03759ned: the listed codes, or every code under a GM/PV/LD prefix. */
async function regioPopulation(regioCodes: ReadonlySet<string>, years: readonly number[], geoPrefix: string | undefined, bron: Set<string>): Promise<YearMap> {
  const regio: YearMap = new Map();
  if (!regioCodes.size && !geoPrefix) return regio;
  const meta = await getMeta(T_BEV);
  const [pcl, rcl] = await Promise.all([getCodes(meta, "Perioden"), getCodes(meta, "RegioS")]);
  const avail = yearKeys(pcl.codes);
  const availSet = new Set(avail);
  const known = new Set(rcl.codes.map((c) => c.id));
  const yrs = years.map((y) => `${y}JJ00`).filter((k) => availSet.has(k));
  const listed = [...regioCodes].filter((c) => known.has(c));
  const sel = geoPrefix ? `${geoPrefix}*` : listed.join(",");
  const last = avail[avail.length - 1];
  if (sel && (yrs.length || last)) await fetchBevolking(yrs.length ? yrs : [last as string], sel, regio);
  bron.add(`${T_BEV} (Bevolking op 1 januari)`);
  await fillGaps({ listed, years, avail }, regio);
  return regio;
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
export async function population(codes: readonly string[], years: readonly number[], prefix?: string): Promise<Population> {
  const bron = new Set<string>();
  const wb = await wijkBuurtPopulation(codes.filter((c) => WB.test(c)), prefix, bron);
  const reMembers = await eenheidMembers(codes);
  const geoPrefix = prefix && REGIO_PREFIX.test(prefix) ? prefix : undefined;
  const regio = await regioPopulation(regioCodesOf(codes, reMembers), [...new Set(years)], geoPrefix, bron);

  function get(code: string, year: number): number | null {
    if (WB.test(code)) return wb.get(code) ?? null;
    if (code.startsWith("RE")) return memberSum(reMembers.get(code), regio, year);
    return nearestYear(regio, code, year);
  }

  return { get, bron: [...bron] };
}
