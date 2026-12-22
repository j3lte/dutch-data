/**
 * Inhabitants for per-1000 rates (cbs_query perInhabitant, politie), from CBS StatLine through the cbs cache:
 *  - GM/PV/LD/CR/NL: 03759ned "Bevolking op 1 januari" (M000352) of the period's year; the nearest year when the year
 *    is missing (new gemeenten such as Dijk en Waard 2022, years beyond the table);
 *  - an aggregate the caller knows the members of (politie-eenheid RE): the sum of its gemeenten;
 *  - WK/BU: T001036 of the newest "Kerncijfers wijken en buurten" with values (previous year as fallback). The politie
 *    wijk/buurt tables use the same indeling. WP (woonplaats): none.
 * A table needs one request per level (GM, PV, LD, CR; NL listed) and the Kerncijfers one per code list: the level
 * fetches are cached under `bevolking2:<level>:<year keys>`, so lookups for other gemeenten, in any order and from
 * any source (cbs, politie, rws), reuse them.
 */
import { Effect } from "effect";
import { num } from "../../lib/numbers.ts";
import { Cache } from "../../core/cache/cache.ts";
import { latestTable } from "./catalog.ts";
import { SOURCE_ID } from "./http.ts";
import { getCodes, getMeta, type MetaError, type MetaServices } from "./meta.ts";
import { buildQuery, run } from "./query.ts";
import type { CatEntry, Result } from "./types.ts";
import { KWB, T_BEV } from "./tables.ts";
import { vastCode } from "./util.ts";

type Cbs<A> = Effect.Effect<A, MetaError, MetaServices>;
type CbsFn<A> = Effect.fn.Return<A, MetaError, MetaServices>;

const WB = /^(WK|BU)/;
const REGIO = /^(GM|PV|LD|CR|NL)/;
const REGIO_PREFIX = /^(GM|PV|LD|CR)/;
/** Gap fill fetches every year since 2012 for these codes: only for a few. */
const MAX_GAP_CODES = 60;
/** Level requests in flight at once (at most GM, PV, LD, CR and NL). */
const LEVEL_CONCURRENCY = 4;

export interface Population {
  get(code: string, year: number): number | null;
  /** The year whose 1 January population `get` gives: the nearest one with data, for WK/BU the Kerncijfers year; null for aggregates. */
  year(code: string, year: number): number | null;
  bron: string[];
}

/** Member gemeenten of aggregate codes (e.g. politie-eenheden), summed for their population. */
export type Members = ReadonlyMap<string, readonly string[]>;

/** Inhabitants per gemeente/provincie/landsdeel/NL code and year. */
type YearMap = Map<string, Map<number, number>>;

function firstColumn(r: Result): string {
  return Object.keys(r.kolommen)[0] ?? "";
}

/** The newest Kerncijfers wijken en buurten and, when there is one, the year before (fallback for missing codes). */
const kwbTables = Effect.fn("cbs.kwbTables")(function* (): CbsFn<CatEntry[]> {
  const now = yield* latestTable(KWB);
  const prev = yield* Effect.orElseSucceed(latestTable(KWB, String(Number(now.title.slice(-4)) - 1)), () => undefined);
  return prev ? [now, prev] : [now];
});

/** The codes a Kerncijfers table has, sorted and comma-joined (a code it lacks would fail the whole request). */
const listedCodes = Effect.fn("cbs.listedCodes")(function* (tableId: string, codes: readonly string[]): CbsFn<string> {
  const known = new Set((yield* getCodes(yield* getMeta(tableId), "WijkenEnBuurten")).codes.map((c) => c.id));
  return codes.filter((c) => known.has(c)).sort().join(",");
});

/** Population values change once a year: a day in the cache keeps repeated rankings at no population request. */
const POP_TTL_S = 24 * 3600;

/** A population fetch through the cbs cache under `key`. */
function cachedPop<A>(key: string, load: Cbs<A>): Cbs<A> {
  return Effect.flatMap(Cache, (c) => c.cached({ source: SOURCE_ID, key, ttlSeconds: POP_TTL_S }, load));
}

/** Inwoners per wijk/buurt code, with the Kerncijfers year (1 January) they are from. */
type WbMap = Map<string, { v: number; year: number }>;

/** T001036 (inwoners) for `sel` into `wb`; a code already known (from a newer table) is kept. */
function fetchWijkBuurt(tableId: string, year: number, sel: string, wb: WbMap): Cbs<void> {
  const load = Effect.map(
    Effect.flatMap(buildQuery(tableId, { WijkenEnBuurten: sel }, "T001036"), (q) => run(q)),
    wijkBuurtPairs,
  );
  return Effect.map(cachedPop(`kwb-inwoners2:${tableId}:${sel}`, load), (pairs) => {
    for (const [c, v] of pairs) if (!wb.has(c)) wb.set(c, { v, year });
  });
}

function wijkBuurtPairs(r: Result): [string, number][] {
  const k = firstColumn(r);
  const fixed = vastCode(r, "WijkenEnBuurten");
  const out: [string, number][] = [];
  for (const x of r.rijen) {
    const c = typeof x.WijkenEnBuurten === "string" ? x.WijkenEnBuurten : fixed;
    const v = num(x[k]);
    if (c && v != null) out.push([c, v]);
  }
  return out;
}

/** WK/BU inhabitants: the listed codes, or every code under a WK/BU prefix (one prefix-filtered call). */
const wijkBuurtPopulation = Effect.fn("cbs.wijkBuurtPopulation")(function* (wbCodes: readonly string[], prefix: string | undefined, bron: Set<string>): CbsFn<WbMap> {
  const wb: WbMap = new Map();
  const wbPrefix = !!prefix && WB.test(prefix);
  if (!wbCodes.length && !wbPrefix) return wb;
  // the older table only fills what the newer one lacks: sequential
  for (const t of yield* kwbTables()) {
    const missing = wbCodes.filter((c) => !wb.has(c));
    if (!wbPrefix && !missing.length) break;
    const sel = wbPrefix ? `${prefix}*` : yield* listedCodes(t.id, missing);
    if (!sel) continue;
    yield* fetchWijkBuurt(t.id, Number(t.title.slice(-4)), sel, wb);
    // one population per area: a series over several years divides every year by this newest count
    bron.add(`${t.id} (${t.title}, inwoners 1 januari; the same population for every period)`);
    if (wbPrefix) break;
  }
  return wb;
});

/** GM/PV/LD/CR/NL codes to look up: the listed ones plus every aggregate's member gemeenten. */
function regioCodesOf(codes: readonly string[], reMembers: Members): Set<string> {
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

/** One 03759ned request: the regions `sel` of a level for the period keys `ks`, cached under the level and the keys. */
interface LevelRequest {
  /** GM, PV, LD, CR (the whole level) or NL (the listed codes). */
  level: string;
  sel: string;
  /** The sorted codes of a listed selection: part of its cache key. */
  codes?: string | undefined;
}

/**
 * M000352 (Bevolking op 1 januari) for the period keys `ks` and the regions of `r` into `regio`. One cache entry per
 * level and year, so a 2024 call and a 2024+2026 call share 2024. When any year misses, ONE request reads all of `ks`
 * for the level and each year's rows are split out and stored under its own key (a cold gap fill is one request).
 */
const fetchBevolking = Effect.fn("cbs.fetchBevolking")(function* (ks: readonly string[], r: LevelRequest, regio: YearMap): CbsFn<void> {
  const all = yield* Effect.cached(
    Effect.map(
      Effect.flatMap(buildQuery(T_BEV, { RegioS: r.sel, Perioden: ks.join(",") }, "M000352"), (q) => run(q)),
      bevolkingTriples,
    ),
  );
  yield* Effect.forEach(
    ks,
    (k) => {
      const year = Number(k.slice(0, 4));
      const load = Effect.map(all, (ts) => ts.filter((t) => t[1] === year));
      const key = `bevolking2:${r.level}:${k}${r.codes ? `:${r.codes}` : ""}`;
      return Effect.map(cachedPop(key, load), (ts) => {
        for (const [code, y, v] of ts) put(regio, code, y, v);
      });
    },
    { concurrency: "unbounded", discard: true },
  );
});

/** The level fetches that cover `codes` plus the whole `levels`: one per level present, NL listed; in a fixed order. */
function levelRequests(codes: readonly string[], levels: readonly string[]): LevelRequest[] {
  const whole = new Set(levels);
  const nl: string[] = [];
  for (const c of codes) {
    if (c.startsWith("NL")) nl.push(c);
    else whole.add(c.slice(0, 2));
  }
  const out: LevelRequest[] = [...whole].sort().map((level) => ({ level, sel: `${level}*` }));
  if (nl.length) out.push({ level: "NL", sel: [...nl].sort().join(","), codes: [...nl].sort().join(",") });
  return out;
}

function bevolkingTriples(r: Result): [string, number, number][] {
  const k = firstColumn(r);
  const fr = vastCode(r, "RegioS");
  const fp = vastCode(r, "Perioden");
  const out: [string, number, number][] = [];
  for (const x of r.rijen) {
    const code = typeof x.RegioS === "string" ? x.RegioS : fr;
    const per = typeof x.Perioden === "string" ? x.Perioden : fp;
    const v = num(x[k]);
    if (code && per && v != null) out.push([code, Number(per.slice(0, 4)), v]);
  }
  return out;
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
  needed?: Needed | undefined;
}

/** The years a code is wanted for, when not all of them: an abolished gemeente has no figures after it ended. */
export type Needed = ReadonlyMap<string, ReadonlySet<number>>;

/**
 * The table's year keys to fetch for the asked years: each year's own key, else the nearest one (a year beyond the
 * table such as 2027, or 9999 for a table without time: the newest; ties go to the earlier year). Sorted, once each.
 */
export function tableYears(years: readonly number[], avail: readonly string[]): string[] {
  const out = new Set<string>();
  // avail is ~40 year keys and years a handful: constant work per year
  for (const y of years) {
    let best: string | undefined;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const k of avail) {
      const d = Math.abs(Number(k.slice(0, 4)) - y);
      if (d < bestDist) {
        best = k;
        bestDist = d;
      }
    }
    if (best) out.add(best);
  }
  return [...out].sort();
}

/** Gemeenten that didn't exist in a fetched year (Dijk en Waard before 2022): fetch all years, then take the nearest. */
const fillGaps = Effect.fn("cbs.fillGaps")(function* (x: RegioRequest, regio: YearMap): CbsFn<void> {
  // a handful of years per code (x.years is small): constant work per code
  function wanted(c: string): readonly number[] {
    const own = x.needed?.get(c);
    return own ? tableYears([...own], x.avail).map((k) => Number(k.slice(0, 4))) : x.years;
  }
  const gaps = x.listed.filter((c) => wanted(c).some((y) => !regio.get(c)?.has(y)));
  if (!gaps.length || gaps.length > MAX_GAP_CODES) return;
  const since = x.avail.filter((k) => k >= "2012");
  if (!since.length) return;
  yield* Effect.forEach(levelRequests(gaps, []), (r) => fetchBevolking(since, r, regio), { concurrency: LEVEL_CONCURRENCY, discard: true });
});

/** GM/PV/LD/NL inhabitants per year from 03759ned: the listed codes, or every code under a GM/PV/LD prefix. */
const regioPopulation = Effect.fn("cbs.regioPopulation")(function* (regioCodes: ReadonlySet<string>, years: readonly number[], geoPrefix: string | undefined, bron: Set<string>, needed?: Needed): CbsFn<YearMap> {
  const regio: YearMap = new Map();
  if (!regioCodes.size && !geoPrefix) return regio;
  const meta = yield* getMeta(T_BEV);
  const [pcl, rcl] = yield* Effect.all([getCodes(meta, "Perioden"), getCodes(meta, "RegioS")], { concurrency: "unbounded" });
  yield* fetchRegio({ regioCodes, years, geoPrefix, avail: yearKeys(pcl.codes), known: new Set(rcl.codes.map((c) => c.id)), needed }, regio);
  bron.add(`${T_BEV} (Bevolking op 1 januari)`);
  return regio;
});

/** What regioPopulation looks up, against the table's own years and region codes. */
interface RegioLookup {
  regioCodes: ReadonlySet<string>;
  years: readonly number[];
  geoPrefix: string | undefined;
  avail: string[];
  known: Set<string>;
  needed?: Needed | undefined;
}

/** The asked years (or the latest) per level, then the gaps. */
const fetchRegio = Effect.fn("cbs.fetchRegio")(function* (x: RegioLookup, regio: YearMap): CbsFn<void> {
  const { years, geoPrefix, avail, known } = x;
  const keys = tableYears(years, avail);
  const listed = [...x.regioCodes].filter((c) => known.has(c));
  const requests = levelRequests(listed, geoPrefix ? [geoPrefix.slice(0, 2)] : []);
  if (!requests.length || !keys.length) return;
  // independent level requests: in parallel (the shared map is only written on the one thread)
  yield* Effect.forEach(requests, (r) => fetchBevolking(keys, r, regio), { concurrency: LEVEL_CONCURRENCY, discard: true });
  yield* fillGaps({ listed, years: keys.map((k) => Number(k.slice(0, 4))), avail, needed: x.needed }, regio);
});

/** The year of a code's population nearest to `year` (exact first; ties go to the earlier year), or null. */
export function nearestYearOf(regio: YearMap, code: string, year: number): number | null {
  const m = regio.get(code);
  if (!m) return null;
  if (m.has(year)) return year;
  // a code has at most ~15 years: scanning them is constant work per lookup
  let best: number | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const y of m.keys()) {
    const d = Math.abs(y - year);
    if (d < bestDist || (d === bestDist && best !== null && y < best)) {
      best = y;
      bestDist = d;
    }
  }
  return best;
}

/** A code's population in `year`, else in the nearest year it has. */
export function nearestYear(regio: YearMap, code: string, year: number): number | null {
  const y = nearestYearOf(regio, code, year);
  return y === null ? null : (regio.get(code)?.get(y) ?? null);
}

/** An aggregate (eenheid): the sum of its gemeenten; unknown when one of them is. */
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

/**
 * Population per code and year; `prefix` (GM, BU0363, …) asks for a whole level in one prefix-filtered call;
 * `members`: aggregate codes summed from their gemeenten.
 */
export const populationOf = Effect.fn("cbs.populationOf")(function* (codes: readonly string[], years: readonly number[], prefix?: string, members: Members = new Map(), needed?: Needed): CbsFn<Population> {
  const bron = new Set<string>();
  const wb = yield* wijkBuurtPopulation(codes.filter((c) => WB.test(c)), prefix, bron);
  const geoPrefix = prefix && REGIO_PREFIX.test(prefix) ? prefix : undefined;
  const regio = yield* regioPopulation(regioCodesOf(codes, members), [...new Set(years)], geoPrefix, bron, needed);
  return lookup(wb, members, regio, [...bron]);
});

/** The population lookup over what was fetched. */
function lookup(wb: WbMap, members: Members, regio: YearMap, bron: string[]): Population {
  function get(code: string, year: number): number | null {
    if (WB.test(code)) return wb.get(code)?.v ?? null;
    if (members.has(code)) return memberSum(members.get(code), regio, year);
    return nearestYear(regio, code, year);
  }
  function yearOf(code: string, year: number): number | null {
    if (WB.test(code)) return wb.get(code)?.year ?? null;
    return members.has(code) ? null : nearestYearOf(regio, code, year);
  }

  return { get, year: yearOf, bron };
}
