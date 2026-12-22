/**
 * The two sides of a ranking or map (`period` and `compareTo`): a side never counts a month twice, and sides of
 * unequal length are brought to the same months (an incomplete year against a whole one), else refused.
 */
import { Effect } from "effect";
import { fromPure, inputError } from "../../core/errors.ts";
import type { PolFn } from "./client.ts";
import { tableAndGroups } from "./query.ts";
import { tableFor, type DatasetName } from "./regions.ts";
import { fromIdx, label, mm, monthIdx, MONTHS, periods, resolvePeriodGroups } from "./selection.ts";

export interface Sides {
  /** Labels of each side. */
  cur: Set<string>;
  prev: Set<string>;
  /** Set when a year was narrowed to some of its months: the groups to fetch, instead of the periods asked. */
  groups?: Map<string, string[]> | undefined;
}

type Groups = ReadonlyMap<string, readonly string[]>;

/** A whole or incomplete year as periodGroups labels it. */
const YEAR_LABEL = /^\d{4}( \(t\/m .+\))?$/;

/** The month keys a side counts, a year key as its 12 months. */
function monthsOf(g: Groups): string[] {
  const out: string[] = [];
  for (const ks of g.values())
    for (const k of ks) {
      if (!k.includes("JJ")) out.push(k);
      else for (let m = 1; m <= 12; m++) out.push(mm(k.slice(0, 4), m));
    }
  return out.sort();
}

function assertNoOverlap(months: readonly string[], spec: string): void {
  if (new Set(months).size === months.length) return;
  throw inputError(`periods overlap in "${spec}": a ranking sums them and would count a month twice`, "Give periods that don't overlap, e.g. 2025 or 2025-01..2025-06.");
}

/** `2025-10..2026-03`, or one month. */
function span(months: readonly string[]): string {
  const a = label(months[0] as string);
  const b = label(months[months.length - 1] as string);
  return a === b ? a : `${a}..${b}`;
}

function refuse(short: readonly string[]): never {
  const before = short.map((k) => fromIdx(monthIdx(k) - 12));
  throw inputError(
    "period and compareTo cover a different number of months",
    `Give both sides the same number of months, e.g. period "${span(short)}" with compareTo "${span(before)}".`,
  );
}

/** The label of some months (sorted) of one year. */
function monthsLabel(months: readonly string[]): string {
  const first = Number((months[0] as string).slice(6));
  const last = Number((months[months.length - 1] as string).slice(6));
  if (months.length === 1) return label(months[0] as string);
  if (last - first + 1 !== months.length) return months.map(label).join(", ");
  return first === 1 ? `${(months[0] as string).slice(0, 4)} (t/m ${MONTHS[last - 1]})` : span(months);
}

/** The longer side (one year) cut to the months of year of the shorter one (all in one year). */
function narrow(long: Groups, short: readonly string[], avail: ReadonlySet<string>): Map<string, string[]> {
  const [name = ""] = long.keys();
  if (long.size !== 1 || !YEAR_LABEL.test(name) || new Set(short.map((k) => k.slice(0, 4))).size !== 1) return refuse(short);
  const has = new Set(monthsOf(long));
  const months = short.map((k) => `${name.slice(0, 4)}${k.slice(4)}`);
  // the same year again would compare a period with itself
  if (months[0] === short[0] || !months.every((k) => has.has(k) && avail.has(k))) return refuse(short);
  return new Map([[monthsLabel(months), months]]);
}

/** The same months on both sides would compare a period with itself. */
function assertDifferent(cur: readonly string[], prev: readonly string[], per: string, vs: string): void {
  if (cur.join() !== prev.join()) return;
  throw inputError(`period "${per}" and compareTo "${vs}" are the same months`, `Give compareTo other months, e.g. "${span(cur.map((k) => fromIdx(monthIdx(k) - 12)))}".`);
}

function sidesOf(cur: Groups, prev: Groups, groups?: Map<string, string[]>): Sides {
  return { cur: new Set(cur.keys()), prev: new Set(prev.keys()), ...(groups ? { groups } : {}) };
}

/** The sides of `period` and `compareTo` on the table a query for both would read. */
export const planSides = Effect.fn("politie.planSides")(function* (ds: DatasetName, niveau: string, per: string, vs: string | undefined): PolFn<Sides> {
  const { t } = yield* tableAndGroups(ds, niveau, vs ? `${per},${vs}` : per);
  const cur = yield* resolvePeriodGroups(t, per);
  const curMonths = monthsOf(cur);
  yield* fromPure(() => assertNoOverlap(curMonths, per));
  if (!vs) return sidesOf(cur, new Map());
  const prev = yield* resolvePeriodGroups(t, vs);
  const prevMonths = monthsOf(prev);
  yield* fromPure(() => assertNoOverlap(prevMonths, vs));
  yield* fromPure(() => assertDifferent(curMonths, prevMonths, per, vs));
  if (curMonths.length === prevMonths.length) return sidesOf(cur, prev);
  // only the monthly table has the months to narrow to
  const avail = new Set(yield* periods(yield* fromPure(() => tableFor(ds, niveau, false))));
  const curLonger = curMonths.length > prevMonths.length;
  const cut = yield* fromPure(() => (curLonger ? narrow(cur, prevMonths, avail) : narrow(prev, curMonths, avail)));
  const [a, b] = curLonger ? [cut, prev] : [cur, cut];
  return sidesOf(a, b, new Map([...a, ...b].map(([k, v]) => [k, [...v]])));
});
