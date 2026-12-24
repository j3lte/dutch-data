/**
 * rdw_parking: the requests. RDW's parking sets are keyed on (areamanagerid, areaid): an areaid alone is not unique
 * (two managers may both use "P1"), so every join goes through that pair. A gemeente's areas are its own, those of the
 * companies named after it, and those of other managers under its id as areaid prefix (`344_P2`: Q-Park,
 * Interparking).
 */
import { Effect } from "effect";
import type { AppConfig } from "../../core/config.ts";
import type { SourceUnavailable, UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { cacheKey } from "../../lib/cache-key.ts";
import { pushTo } from "../../lib/multimap.ts";
import { sqlString } from "../../lib/sql.ts";
import { soql, type Row } from "./client.ts";
import { inList, selectOf, startsWith, type Field } from "./fields.ts";
import { beheerderRows, isGemeente, type Beheerder } from "./parking-gemeente.ts";
import { ancestors, areaKey, type AreaRef, type Entry } from "./parking-rows.ts";
import { isSite } from "./parking-soort.ts";

const DAY_SECONDS = 86_400;
const WEEK_SECONDS = 7 * DAY_SECONDS;
/** The busiest gemeente has about 700 areas; the bound only guards against a surprise. */
const AREA_LIMIT = 2_000;
const MANAGER_LIMIT = 2_000;
const JOIN_LIMIT = 5_000;
/** Above this many areas of one manager the join asks for the whole manager instead of an `in` list. */
const IN_LIST_MAX = 100;

const SPEC_FIELDS: readonly Field[] = [
  { key: "capaciteit", col: "capacity", kind: "n" },
  { key: "laadpunten", col: "chargingpointcapacity", kind: "n" },
  { key: "maxHoogteCm", col: "maximumvehicleheight", kind: "n" },
];

/** Whose areas to ask for: the gemeente (or other manager) first, then the related managers. */
export interface Scope {
  id: string;
  managers: readonly string[];
}

function cacheOf(ttlSeconds: number, key: string): { key: string; ttlSeconds: number } {
  return { key, ttlSeconds };
}

/** What follows the gemeente id in an operator's areaid: `344_P2`, once `505-DRIEVR`. */
const PREFIX_ENDS = ["_", "-"] as const;

export function scopeWhere(scope: Scope): string {
  const own = inList("areamanagerid", scope.managers);
  return isGemeente(scope.id) ? `(${[own, ...PREFIX_ENDS.map((end) => startsWith("areaid", `${scope.id}${end}`))].join(" OR ")})` : own;
}

/**
 * The rows of the scope. A gemeente's id as areaid prefix only counts for managers that are no gemeente: under another
 * gemeente it is a coincidence of numbers.
 */
export function inScope(rows: readonly Row[], scope: Scope): Row[] {
  const own = new Set(scope.managers);
  const prefixes = isGemeente(scope.id) ? PREFIX_ENDS.map((end) => `${scope.id}${end}`) : [];
  return rows.filter((r) => {
    const manager = String(r.areamanagerid);
    return own.has(manager) || (!isGemeente(manager) && prefixes.some((p) => String(r.areaid).startsWith(p)));
  });
}

/** `(areamanagerid = 'M' AND areaid in (…))` per manager, or the whole manager when it has many areas; OR-ed. */
export function joinWhere(entries: Iterable<AreaRef>, column = "areaid"): string {
  const ids = new Map<string, string[]>();
  for (const e of entries) pushTo(ids, e.manager, e.areaId);
  return [...ids]
    .map(([manager, areas]) => {
      const m = `areamanagerid = ${sqlString(manager)}`;
      return areas.length > IN_LIST_MAX ? m : `(${m} AND ${inList(column, areas)})`;
    })
    .join(" OR ");
}

export const managers = Effect.fn("rdw.parking.managers")(function* (): Effect.fn.Return<Beheerder[], UpstreamError | SourceUnavailable, Upstream | AppConfig> {
  const rows = yield* soql("gebiedsbeheerder", { select: "areamanagerid,areamanagerdesc,startdateareamanagerid,enddateareamanagerid", limit: MANAGER_LIMIT }, { cache: cacheOf(WEEK_SECONDS, "parking:managers") });
  return beheerderRows(rows);
});

/** The areas of the scope with one of the usage ids (none given: every usage). */
export const firstRound = Effect.fn("rdw.parking.first")(function* (scope: Scope, usage: readonly string[]): Effect.fn.Return<Row[], UpstreamError | SourceUnavailable, Upstream | AppConfig> {
  const inArea = scopeWhere(scope);
  const where = usage.length > 0 ? `${inArea} AND ${inList("usageid", usage)}` : inArea;
  // the key holds the filter, not the columns: a new column needs a new number, or a body cached before it answers for a day
  const areas = yield* soql("parkeergebied", { select: "areamanagerid,areaid,usageid,areaname,uuid", where, order: "areaid,usageid", limit: AREA_LIMIT }, { cache: cacheOf(DAY_SECONDS, cacheKey("parking:areas:2", where)) });
  return inScope(areas, scope);
});

/** The names and periods of the areas. */
export const gebiedRows = Effect.fn("rdw.parking.gebied")(function* (entries: readonly AreaRef[]): Effect.fn.Return<Row[], UpstreamError | SourceUnavailable, Upstream | AppConfig> {
  if (entries.length === 0) return [];
  const where = joinWhere(entries);
  return yield* soql("gebied", { select: "areamanagerid,areaid,areadesc,startdatearea,enddatearea", where, limit: JOIN_LIMIT }, { cache: cacheOf(DAY_SECONDS, cacheKey("parking:gebied", where)) });
});

/** The areas and, for zones, the areas they may hang under: a sub-area without a name or shape gets its parent's. */
function withParents(entries: readonly Entry[]): AreaRef[] {
  const out = new Map<string, AreaRef>();
  for (const { manager, areaId, usage } of entries) {
    for (const id of [areaId, ...(isSite(usage) ? [] : ancestors(areaId))]) {
      const ref = { manager, areaId: id };
      out.set(areaKey(ref), ref);
    }
  }
  return [...out.values()];
}

export const secondRound = Effect.fn("rdw.parking.second")(function* (entries: readonly Entry[]): Effect.fn.Return<{ specs: Row[]; gebied: Row[] }, UpstreamError | SourceUnavailable, Upstream | AppConfig> {
  if (entries.length === 0) return { specs: [], gebied: [] };
  const where = joinWhere(entries);
  const [specs, gebied] = yield* Effect.all(
    [
      soql("specificaties", { select: selectOf(SPEC_FIELDS, "areamanagerid", "areaid", "startdatespecifications"), where, limit: JOIN_LIMIT }, { cache: cacheOf(DAY_SECONDS, cacheKey("parking:specs", where)) }),
      gebiedRows(withParents(entries)),
    ],
    { concurrency: 2 },
  );
  return { specs, gebied };
});
