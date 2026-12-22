/**
 * Regional classifications ("Gebieden in Nederland <year>": gemeente → provincie, COROP, GGD, veiligheidsregio,
 * politie-eenheid, arbeidsmarktregio, …) and the region/level/within → selection logic the shortcuts share.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type ToolInputError, UpstreamError } from "../../core/errors.ts";
import { pickYears } from "./aggregate.ts";
import { latestTable } from "./catalog.ts";
import { herindelingenByCode, type Herindeling } from "./herindeling.ts";
import { getMeta, gewijzigdOf, META_TTL_S, loadedCodes, type MetaError, type MetaServices } from "./meta.ts";
import { buildQuery, plan, run } from "./query.ts";
import { isGeo, isTime, matchCode, resolvePeriods } from "./select.ts";
import { pushTo } from "../../lib/multimap.ts";
import { GEBIEDEN, LEVEL_PREFIX, V4_DATA_FROM } from "./tables.ts";
import type { Cell, CodeList, Dim, Loaded, Meta, Result } from "./types.ts";
import { SOURCE_ID } from "./http.ts";
import { base, norm } from "../../lib/text.ts";
import { type Gebied, type GebiedColumn, gebiedColumns, gebiedFromColumns } from "./gebied.ts";
import { normaliseV3Gebieden } from "./gebieden-v3.ts";

export type { Gebied } from "./gebied.ts";

/** Regions a gemeente belongs to, nested by region type (`provincies`, `corop_gebieden`, `ggd_regio_s`, …). */
function gebiedRow(row: Record<string, Cell>, cols: readonly GebiedColumn[]): Gebied {
  return gebiedFromColumns({ code: String(row.RegioS), naam: String(row.RegioS_titel) }, row, cols, (v) => v);
}

/** The one region dimension of a Gebieden in Nederland table: `RegioS`, or `Gemeenten` before 2003 (typed a plain Dimension there, not a Geo one). */
function geoDimension(meta: Meta): Effect.Effect<string, ToolInputError> {
  const d = meta.dims.find(isGeo) ?? meta.dims.find((x) => x.id === "RegioS" || x.id === "Gemeenten");
  return d ? Effect.succeed(d.id) : inputError(`${meta.id} has no region dimension`, `Dimensions: ${meta.dims.map((x) => x.id).join(", ")}.`);
}

/** A 404 on the v4 Observations call: v4 lists 1997-2012 "Gebieden in Nederland" with metadata, but has no data for them. */
function noV4Observations(e: unknown): boolean {
  return e instanceof UpstreamError && e.status === 404 && !!e.url?.includes("/Observations");
}

/** The rows of a Gebieden in Nederland table as `Gebied`s: v4 shape for a v4 result, the v3 normaliser for a v3 one (old tables). */
function toGebieden({ r, dim }: { r: Result; dim: string }): Gebied[] {
  const cols = gebiedColumns(r.kolommen);
  return r.api === "v3" ? normaliseV3Gebieden(r.rijen, cols, dim === "Gemeenten" ? "Gemeenten" : "RegioS") : r.rijen.map((row) => gebiedRow(row, cols));
}

/** One read of every row, through v3 when `v3` (or when v4 does not list the table), else v4. Returns the dimension of the backend that answered. */
const readAll = Effect.fn("cbs.gebiedenRead")(function* (id: string, v3: boolean): Effect.fn.Return<{ r: Result; dim: string }, MetaError, MetaServices> {
  const dim = yield* geoDimension(yield* getMeta(id, v3));
  const q = yield* buildQuery(id, { [dim]: "*" }, "*", v3 ? { v3: true } : {});
  return { r: yield* run(q, yield* plan(q)), dim };
});

/**
 * Every row of one Gebieden in Nederland table. Years before 2013 (`old`) are read through v3: v4 lists most of them
 * with metadata but has no Observations. A table that v4 does list for 2013+ that answers 404 on Observations anyway
 * falls back to v3 (safety net: 7 wasted requests, not in the request estimate); any other v4 failure surfaces.
 */
const gebiedenRows = Effect.fn("cbs.gebiedenRows")(function* (id: string, old: boolean): Effect.fn.Return<Gebied[], MetaError, MetaServices> {
  return toGebieden(yield* readAll(id, old).pipe(Effect.catchIf(noV4Observations, () => readAll(id, true))));
});

/** Every gemeente of the latest (or that year's) "Gebieden in Nederland". One call (~440 KB), cached with Modified. */
export const gebieden = Effect.fn("cbs.gebieden")(function* (year?: string): Effect.fn.Return<Gebied[], MetaError, MetaServices> {
  const t = yield* latestTable(GEBIEDEN, year);
  const cache = yield* Cache;
  const old = Number(t.title.slice(-4)) < V4_DATA_FROM;
  const fetch = Effect.map(gebiedenRows(t.id, old), (rows) => ({ stamp: t.stamp, rows }));
  const stored = yield* cache.cached({ source: SOURCE_ID, key: `gebieden:${t.id}`, ttlSeconds: META_TTL_S, valid: (v) => v.stamp === t.stamp }, fetch);
  return stored.rows;
});

export interface GebiedenBron {
  tabel: string;
  titel: string;
  bron: string;
  gewijzigd?: string;
}

/** Source of the classification. */
export function gebiedenBron(year?: string): Effect.Effect<GebiedenBron, MetaError, MetaServices> {
  return Effect.map(latestTable(GEBIEDEN, year), (t) => ({ tabel: t.id, titel: t.title, bron: `https://opendata.cbs.nl/statline/#/CBS/nl/dataset/${t.id}/table`, ...gewijzigdOf(t.modified) }));
}

export interface RegionMembers {
  soort: string;
  code: string;
  naam: string;
  aantal: number;
  inwoners?: number;
  gemeenten: { code: string; naam: string }[];
  ookGevonden?: string[];
}

const REGION_PREF = ["provincies", "corop_gebieden", "veiligheidsregio_s", "ggd_regio_s", "landsdelen"];
const REGION_SUFFIX = /\((pv|provincie|cr|corop|ggd|vr|re|ld)\)$/i;
/** "(PV)", "(VR)", … after a name: the region type (key prefix in Gebieden in Nederland) the user means. */
const SUFFIX_TYPE: Readonly<Record<string, readonly string[]>> = {
  pv: ["provincies"],
  provincie: ["provincies"],
  cr: ["corop"],
  corop: ["corop"],
  ggd: ["ggd"],
  vr: ["veiligheidsregio"],
  re: ["politie", "regionale_eenheden"],
  ld: ["landsdelen"],
};

function regionRank(key: string): number {
  const i = REGION_PREF.indexOf(key.split(":")[0] ?? "");
  return i < 0 ? 99 : i;
}

/** Gemeenten of any higher region (provincie, COROP, GGD, veiligheidsregio, arbeidsmarktregio, …), by code or name. */
export const regionMembers = Effect.fn("cbs.regionMembers")(function* (naam: string, year?: string): Effect.fn.Return<RegionMembers, MetaError, MetaServices> {
  const groups = matchingRegions(yield* gebieden(year), regionQuery(naam));
  if (!groups.size) return yield* inputError(`"${naam}" not found as a region in Gebieden in Nederland`, "Use a code (PV26, VR13, GG3406, CR17, AM…) or the exact name (e.g. \"GGD Regio Utrecht\").");
  return membersOf(groups);
});

/** The preferred matching region with its gemeenten, summed inwoners and the other matches. */
function membersOf(groups: ReadonlyMap<string, Gebied[]>): RegionMembers {
  const [bestKey, best] = bestRegion(groups);
  const [soortKey = "", code = "", rnaam = ""] = bestKey.split(":");
  let inwoners = 0;
  for (const r of best) inwoners += typeof r.inwonertal === "number" ? r.inwonertal : 0;
  const out: RegionMembers = {
    soort: soortKey.replace(/_s$/, "'s").replace(/_/g, " "),
    code,
    naam: rnaam,
    aantal: best.length,
    gemeenten: best.map((r) => ({ code: r.code, naam: r.naam })),
  };
  if (inwoners) out.inwoners = inwoners;
  if (groups.size > 1) out.ookGevonden = [...groups.keys()].filter((k) => k !== bestKey);
  return out;
}

/** A region name or code as matched against the region objects of Gebieden in Nederland. */
export interface RegionQuery {
  up: string;
  /** base() of the name. */
  n: string;
  /** Region type key prefixes from a "(PV)"/"(VR)"/… suffix; undefined: any type. */
  types: readonly string[] | undefined;
}

export function regionQuery(naam: string): RegionQuery {
  const suffix = naam.trim().match(REGION_SUFFIX)?.[1]?.toLowerCase();
  return { up: naam.toUpperCase().trim(), n: base(naam), types: suffix ? SUFFIX_TYPE[suffix] : undefined };
}

/** Region type `k` and region `v` of a gemeente match the query: by code, or by base name. */
export function isRegionMatch(rq: RegionQuery, k: string, v: Record<string, Cell>): boolean {
  // "Utrecht (VR)" only matches veiligheidsregio's (a handful of type prefixes)
  if (rq.types && !rq.types.some((t) => k.startsWith(t))) return false;
  return v.code === rq.up || (typeof v.naam === "string" && base(v.naam) === rq.n);
}

/** Matching regions → their gemeenten, keyed `<type>:<code>:<name>` (a few region types per row). */
function matchingRegions(rows: readonly Gebied[], rq: RegionQuery): Map<string, Gebied[]> {
  const groups = new Map<string, Gebied[]>();
  for (const r of rows)
    for (const k in r) {
      const v = r[k];
      if (!v || typeof v !== "object") continue;
      if (isRegionMatch(rq, k, v)) pushTo(groups, `${k}:${v.code}:${v.naam}`, r);
    }
  return groups;
}

/** The preferred region type among the matches (provincie over COROP over veiligheidsregio, …); first wins on a tie. */
function bestRegion(groups: ReadonlyMap<string, Gebied[]>): [string, Gebied[]] {
  let bestKey = "";
  let best: Gebied[] = [];
  for (const [k, members] of groups)
    if (!bestKey || regionRank(k) < regionRank(bestKey)) {
      bestKey = k;
      best = members;
    }
  return [bestKey, best];
}

/** Geo levels for `level` (selection prefixes). */
export const LEVELS = ["gemeente", "provincie", "wijk", "buurt", "corop", "landsdeel", "woonplaats"] as const;
export type Level = (typeof LEVELS)[number];
/** Hierarchy order: a parent for `within` is looked up among the levels above the listed one. */
const ORDER = ["NL", "LD", "PV", "CR", "GM", "WK", "BU"];

export interface GeoInput {
  /** Explicit regions (selection string); wins over level/within. */
  regions?: string | undefined;
  /** List every area of this level. */
  level?: Level | undefined;
  /** Parent area for `level` (default level gemeente). */
  within?: string | undefined;
  /** The periods asked (default the latest): a region outside the table's hierarchy has that year's gemeenten. */
  period?: string | undefined;
  compareTo?: string | undefined;
  /** Takes what the result should say about the selection. */
  notes?: string[] | undefined;
}

/** regions / level / within → selection string for the geo dimension of a table (undefined: not given, or no geo dim). */
export const geoSel = Effect.fn("cbs.geoSel")(function* (meta: Meta, o: GeoInput, loaded?: Loaded): Effect.fn.Return<string | undefined, MetaError, MetaServices> {
  const gd = meta.dims.find(isGeo);
  if (!gd) return undefined;
  if (o.regions?.trim()) return o.regions;
  if (!o.level && !o.within) return undefined;
  const lvl = o.level ? LEVEL_PREFIX[o.level] : "GM";
  const cl = yield* loadedCodes(loaded, meta, gd.id);
  yield* fromPure(() => assertLevel(meta.id, cl, lvl, o.level));
  if (!o.within) return `${lvl}*`;
  const within = o.within;
  const parent = yield* fromPure(() => withinParent(gd, cl, lvl, within));
  const local = descendantPrefix(lvl, parent) ?? provincieGroup(cl, lvl, parent);
  return local ?? (yield* gemeentenOf({ meta, gd, cl, lvl, parent, within, level: o.level, asked: o }, loaded));
});

/** A level the table lacks (wijken in a gemeente table) would select nothing and look like "no data": refuse it. */
function assertLevel(table: string, cl: CodeList, lvl: string, level: Level | undefined): void {
  const prefixes = new Set<string>();
  for (const c of cl.codes) prefixes.add(c.id.slice(0, 2));
  if (prefixes.has(lvl)) return;
  const levels = LEVELS.filter((l) => prefixes.has(LEVEL_PREFIX[l]));
  throw inputError(
    `${table} has no ${level ?? "gemeente"} codes`,
    `Levels in this table: ${levels.join(", ") || "none"}.${lvl === "WK" || lvl === "BU" ? " For wijken and buurten use cbs_neighbourhood (Kerncijfers wijken en buurten)." : ""}`,
  );
}

/** The code of the `within` area; for level gemeente an unknown name passes through as is. */
function withinParent(gd: Dim, cl: CodeList, lvl: string, within: string): string {
  try {
    // the parent is a higher level than the one listed: "Zeeland" → PV29, not the old gemeente Zeeland
    const rank = ORDER.indexOf(lvl);
    const higher = cl.codes.filter((c) => {
      const i = ORDER.indexOf(c.id.slice(0, 2));
      return i >= 0 && i < rank;
    });
    try {
      return matchCode(gd, higher.length ? higher : cl.codes, within);
    } catch {
      return matchCode(gd, cl.codes, within);
    }
  } catch (e) {
    if (lvl !== "GM") throw e;
    return within; // a region the table doesn't carry (GGD, veiligheidsregio, …) → Gebieden in Nederland
  }
}

/** Wijken/buurten of a gemeente and buurten of a wijk share the parent's code digits: a prefix selection. */
export function descendantPrefix(lvl: string, parent: string): string | undefined {
  if (parent.startsWith("GM") && (lvl === "WK" || lvl === "BU")) return `${lvl}${parent.slice(2)}*`;
  if (parent.startsWith("WK") && lvl === "BU") return `BU${parent.slice(2)}*`;
  return undefined;
}

/** Gemeenten in a provincie: the table's own hierarchy (v4 group GMPVxx) when it has one. */
function provincieGroup(cl: CodeList, lvl: string, parent: string): string | undefined {
  if (!parent.startsWith("PV") || lvl !== "GM") return undefined;
  const id = `GMPV${parent.slice(2)}`;
  return cl.groups.some((x) => x.id === id) ? `@${id}` : undefined;
}

interface WithinInput {
  meta: Meta;
  gd: Dim;
  cl: CodeList;
  lvl: string;
  parent: string;
  within: string;
  level: Level | undefined;
  asked: GeoInput;
}

/** The classification years of the periods asked; [] (today's) for a table without periods. */
const periodYears = Effect.fn("cbs.periodYears")(function* (meta: Meta, o: GeoInput, loaded?: Loaded): Effect.fn.Return<number[], MetaError, MetaServices> {
  const time = meta.dims.find(isTime);
  if (!time) return [];
  const cl = yield* loadedCodes(loaded, meta, time.id);
  const codes = yield* fromPure(() => [o.period || "laatste", o.compareTo].flatMap((p) => (p ? resolvePeriods(cl.codes, p) : [])));
  const years = yield* pickYears([...new Set(codes.map((c) => Number(c.slice(0, 4))))]);
  return [...new Set(years.values())].sort((a, b) => a - b);
});

/** The region's members in one year, or undefined when that year's classification lacks it. */
const membersIfAny = Effect.fn("cbs.membersIfAny")(function* (parent: string, year: number): Effect.fn.Return<string[] | undefined, MetaError, MetaServices> {
  const groups = matchingRegions(yield* gebieden(String(year)), regionQuery(parent));
  return groups.size ? membersOf(groups).gemeenten.map((g) => g.code) : undefined;
});

/** The gemeenten that became one of `codes` after `since`, through chains; `stop` are neither added nor followed. */
export function predecessorsSince(her: Readonly<Record<string, Herindeling[]>>, codes: readonly string[], since: string, stop: ReadonlySet<string>): string[] {
  const seen = new Set(codes);
  const queue = [...codes];
  // each gemeente is queued once, with a handful of herindelingen
  for (let i = 0; i < queue.length; i++)
    for (const h of her[queue[i] as string] ?? []) {
      if (h.datum <= since) continue;
      for (const p of h.codes)
        if (!seen.has(p) && !stop.has(p)) {
          seen.add(p);
          queue.push(p);
        }
    }
  return queue.slice(codes.length);
}

/** Code of the gemeente's provincie in its classification (`PV26`). */
function provincieOf(g: Gebied): Cell | undefined {
  return (g.provincies as Record<string, Cell> | undefined)?.code;
}

/**
 * Gemeenten of a year in another provincie than the ones already in `members`: without that year's region to compare
 * with, a predecessor there counts as not having been in it (Leerdam, in Zuid-Holland, before Vijfheerenlanden).
 */
function inOtherProvincies(then: readonly Gebied[], members: readonly string[]): Set<string> {
  const known = new Set(members);
  const provincies = new Set(then.filter((g) => known.has(g.code)).map(provincieOf));
  return new Set(then.filter((g) => !provincies.has(provincieOf(g))).map((g) => g.code));
}

interface Members {
  codes: string[];
  /** What `let` should say when the gemeenten are not those of every year alike. */
  note?: string | undefined;
}

/**
 * The members over a range of classification years. Only the first and the last are read (each is up to 8 requests),
 * plus one request for the herindelingen: at most 17, however long the range. A gemeente that existed only in between
 * is found as a predecessor of a last-year member. Missed: a gemeente that moved into the region and out of it again
 * between those two years without a herindeling.
 */
const membersOverYears = Effect.fn("cbs.membersOverYears")(function* (parent: string, first: number, last: number): Effect.fn.Return<Members, MetaError, MetaServices> {
  const [a, b] = yield* Effect.all([membersIfAny(parent, first), membersIfAny(parent, last)], { concurrency: 2 });
  // neither has it: the input error of the last year
  if (!a && !b) return { codes: (yield* regionMembers(parent, String(last))).gemeenten.map((g) => g.code) };
  if (!b) return { codes: a as string[], note: `not in the Gebieden in Nederland of ${last}; the gemeenten of ${first}` };
  const her = yield* herindelingenByCode();
  const since = `${first}-01-01`;
  const then = yield* gebieden(String(first));
  if (!a) return { codes: [...b, ...predecessorsSince(her, b, since, inOtherProvincies(then, b))], note: `not in the Gebieden in Nederland of ${first}; the gemeenten of ${last} and their predecessors in the same provincie` };
  // a predecessor that already existed in the first year, outside the region, was not a member then
  const existed = new Set(then.map((g) => g.code));
  const codes = [...new Set([...a, ...b, ...predecessorsSince(her, b, since, existed)])];
  const same = a.length === codes.length && b.length === codes.length;
  return { codes, note: same ? undefined : `the gemeenten of ${first} to ${last} combined` };
});

/** The members of the region in the classification years of the periods asked. */
const membersIn = Effect.fn("cbs.membersIn")(function* (parent: string, years: readonly number[]): Effect.fn.Return<Members, MetaError, MetaServices> {
  const first = years[0];
  const last = years.at(-1);
  if (first !== undefined && last !== undefined && first !== last) return yield* membersOverYears(parent, first, last);
  const m = yield* regionMembers(parent, first === undefined ? undefined : String(first));
  return { codes: m.gemeenten.map((g) => g.code) };
});

/** Gemeenten of a higher region via Gebieden in Nederland (only those the table has); other combinations are refused. */
const gemeentenOf = Effect.fn("cbs.gemeentenOf")(function* (w: WithinInput, loaded?: Loaded): Effect.fn.Return<string, MetaError, MetaServices> {
  if (w.lvl !== "GM" || w.parent.startsWith("GM"))
    return yield* inputError(`within "${w.within}" (${w.parent}) with level ${w.level ?? "gemeente"} is not supported`, `Select the ${w.gd.id} codes directly, e.g. filters {"${w.gd.id}": "GM*"} or a list of codes.`);
  const have = new Set(w.cl.codes.map((c) => c.id));
  const years = yield* periodYears(w.meta, w.asked, loaded);
  const all = yield* membersIn(w.parent, years);
  const members = all.codes.filter((c) => have.has(c));
  if (all.note) w.asked.notes?.push(`within ${w.within}: ${all.note}`);
  if (!members.length) return yield* inputError(`none of the gemeenten of ${w.within} are in ${w.meta.id}`);
  return members.join(",");
});

export type RegionLookup =
  | (Gebied & GebiedenBron)
  | ({ gemeenten: Gebied[] } & GebiedenBron)
  | (RegionMembers & GebiedenBron)
  | ({ gemeenten: { code: string; naam: string; provincie: string | null }[] } & GebiedenBron);

const REGION_CODE = /^[A-Z]{2}\d+/;

/**
 * A gemeente's regions (by name or GM code), the member gemeenten of a higher region, or (no name) every gemeente
 * with its provincie.
 */
export const regionLookup = Effect.fn("cbs.regionLookup")(function* (naam: string | undefined, year?: string): Effect.fn.Return<RegionLookup, MetaError, MetaServices> {
  const [rows, bron] = yield* Effect.all([gebieden(year), gebiedenBron(year)], { concurrency: "unbounded" });
  if (!naam?.trim()) return allGemeenten(rows, bron);
  const hit = asRegionName(naam) ? undefined : gemeenteHit(rows, naam, bron);
  return hit ?? { ...(yield* regionMembers(naam, year)), ...bron };
});

/** Every gemeente with its provincie. */
function allGemeenten(rows: readonly Gebied[], bron: GebiedenBron): RegionLookup {
  return {
    ...bron,
    gemeenten: rows.map((r) => {
      const pv = r.provincies;
      return { code: r.code, naam: r.naam, provincie: pv && typeof pv === "object" && typeof pv.naam === "string" ? pv.naam : null };
    }),
  };
}

/** A region suffix ("(PV)") or a region code other than GM: look among the higher regions, not the gemeenten. */
function asRegionName(naam: string): boolean {
  const up = naam.toUpperCase().trim();
  return REGION_SUFFIX.test(naam.trim()) || (!up.startsWith("GM") && REGION_CODE.test(up));
}

/** The gemeente by code or name (exact, else base name); several hits all listed; undefined when none. */
function gemeenteHit(rows: readonly Gebied[], naam: string, bron: GebiedenBron): RegionLookup | undefined {
  const up = naam.toUpperCase().trim();
  const n = norm(naam);
  let hit = rows.filter((r) => r.code === up || norm(r.naam) === n);
  if (!hit.length) {
    const b = base(naam);
    hit = rows.filter((r) => base(r.naam) === b);
  }
  if (hit.length === 1) return { ...(hit[0] as Gebied), ...bron };
  if (hit.length > 1) return { gemeenten: hit, ...bron };
  return undefined;
}
