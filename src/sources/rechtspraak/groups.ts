/** Count groups for rechtspraak_count: the filters' search split per year, month, type, area, sub-area or court. */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, type ToolInputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { today } from "../../lib/dates.ts";
import type { RechtspraakError } from "./client.ts";
import { dateRange } from "./dates.ts";
import type { Filters } from "./filters.ts";
import { abolishedSince, actief, instanties, rechtsgebieden, type Instantie, type Rechtsgebied } from "./lists.ts";
import type { Zoek } from "./search.ts";

export const GROUP_BY = ["year", "month", "type", "area", "subarea", "court"] as const;
export type GroupBy = (typeof GROUP_BY)[number];
/** Max count requests per call (one per group). */
export const MAX_GROUPS = 60;

export interface Group {
  label: string;
  zoek: Zoek;
}

/** Court types counted by groupBy "court" when no court filter is given: the 20 HR/PHR/RvS/CRvB/CBb/rechtbanken/hoven. */
const MAIN_COURT_TYPES: ReadonlySet<string> = new Set(["Rechtbank", "Gerechtshof", "TypeHr", "TypeRvS", "TypeCRvB", "TypeCBb", "Parket"]);

/** [lo, hi] clipped to [a, b]. */
export function clip(lo: string, hi: string, a: string, b: string): [string, string] {
  return [lo < a ? a : lo, hi > b ? b : hi];
}

/** One period (a year or a month), its date range clipped to the requested range [a, b]. */
function periodGroup(z: Zoek, label: string, [a, b]: [string, string]): Group {
  const [lo, hi] = dateRange(label);
  return { label, zoek: { ...z, datum: clip(lo, hi, a, b) } };
}

/** Within `date`, else the last 10 years (this year included). */
function yearGroups(z: Zoek, now: string): Group[] {
  const range = z.datum ?? dateRange(`${Number(now.slice(0, 4)) - 9}..`, now);
  const out: Group[] = [];
  for (let y = Number(range[0].slice(0, 4)); y <= Number(range[1].slice(0, 4)); y++) {
    out.push(periodGroup(z, String(y), range));
    if (out.length > MAX_GROUPS) break; // the caller rejects this; don't build thousands
  }
  return out;
}

/** Within `date`, else this year up to today. */
function monthGroups(z: Zoek, now: string): Group[] {
  const range = z.datum ?? dateRange(`${now.slice(0, 4)}-01..`, now);
  const out: Group[] = [];
  for (let d = new Date(`${range[0].slice(0, 7)}-01T00:00:00Z`); d.toISOString().slice(0, 10) <= range[1]; d.setUTCMonth(d.getUTCMonth() + 1)) {
    out.push(periodGroup(z, d.toISOString().slice(0, 7), range));
    if (out.length > MAX_GROUPS) break;
  }
  return out;
}

function typeGroups(z: Zoek): Group[] {
  return (["Uitspraak", "Conclusie"] as const).map((t) => ({ label: t, zoek: { ...z, type: t } }));
}

/** Names of the chosen areas (the `area` filter); undefined without one. */
function chosenAreaNames(list: readonly Rechtsgebied[], ids: readonly string[] | undefined): Set<string> | undefined {
  if (!ids) return undefined;
  const chosen = new Set(ids);
  const names = new Set<string>();
  for (const r of list) if (chosen.has(r.id)) names.add(r.naam);
  return names;
}

/** A sub-area, of one of `parents` when given. */
function isSubArea(r: Rechtsgebied, parents: ReadonlySet<string> | undefined): boolean {
  return r.ouder !== null && (!parents || parents.has(r.ouder));
}

type GroupEffect = Effect.Effect<Group[], RechtspraakError | ToolInputError, Upstream | Cache>;

/** The sub-areas of the `area` filter; without one, the main areas (`mainByDefault`) or every sub-area. */
function areaGroups(z: Zoek, mainByDefault: boolean): GroupEffect {
  return Effect.map(rechtsgebieden(), (list) => {
    const parents = chosenAreaNames(list, z.rechtsgebieden);
    const mainAreas = mainByDefault && !parents;
    const sel = list.filter((r) => (mainAreas ? !r.ouder : isSubArea(r, parents)));
    return sel.map((r) => ({ label: r.ouder ? `${r.ouder} › ${r.naam}` : r.naam, zoek: { ...z, rechtsgebieden: [r.id] } }));
  });
}

/** groupBy area: the 4 main areas, or the sub-areas of `area`. */
function mainAreaGroups(z: Zoek): GroupEffect {
  return areaGroups(z, true);
}

/** groupBy subarea: all sub-areas, or those of `area`. */
function subAreaGroups(z: Zoek): GroupEffect {
  return areaGroups(z, false);
}

/** Each court of `court`, else the current main courts. */
function courtGroups(z: Zoek, now: string): GroupEffect {
  return Effect.map(instanties(), (list) => {
    const chosen = z.instanties ? new Set(z.instanties) : undefined;
    // no chosen court: the main courts of the period, those abolished in 2013 included when it reaches back
    const inPeriod = (i: Instantie) => actief(i, now) || abolishedSince(i, z.datum?.[0] ?? "", now);
    const sel: Instantie[] = list.filter((i) => (chosen ? chosen.has(i.id) : MAIN_COURT_TYPES.has(i.type) && inPeriod(i)));
    return sel.map((i) => ({ label: i.naam, zoek: { ...z, instanties: [i.id] } }));
  });
}

/** Period groups need no value list (pure; dateRange throws on a bad range). */
function pure(f: (z: Zoek, now: string) => Group[]): (z: Zoek, now: string) => GroupEffect {
  return (z, now) => fromPure(() => f(z, now));
}

const GROUPERS: Record<GroupBy, (z: Zoek, now: string) => GroupEffect> = {
  year: pure(yearGroups),
  month: pure(monthGroups),
  type: pure(typeGroups),
  area: mainAreaGroups,
  subarea: subAreaGroups,
  court: courtGroups,
};

/** Count groups for rechtspraak_count: one search (max=0) each. `now` defaults to today in Europe/Amsterdam. */
export function groups(per: GroupBy, f: Filters, now = today()): GroupEffect {
  return GROUPERS[per](f.zoek, now);
}
