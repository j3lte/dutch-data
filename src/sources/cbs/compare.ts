/**
 * compareTo: one value per series in two periods (`period` and `compareTo`), paired into one row with the
 * difference and the difference in %, then ranked on the change. Both periods come in one request; the pairing is
 * client-side because CBS has no server-side difference. Used by cbs_query and cbs_population.
 */
import { Effect } from "effect";
import { fromPure, inputError } from "../../core/errors.ts";
import { num } from "../../lib/numbers.ts";
import { getMeta, loadedCodes, type MetaError, type MetaServices } from "./meta.ts";
import { column, MAX_ROWS, planWithin, run, type Plan } from "./query.ts";
import { isGeo, isTime, resolvePeriods } from "./select.ts";
import { attachInwoners, inwonersByPeriod, rateColumn, withRates, type Aggregator, type RateTarget } from "./rates.ts";
import { change } from "./trend.ts";
import type { Cell, CodeList, Column, Dim, Loaded, Measure, Meta, Query, Result, Row } from "./types.ts";
import { addNote, memberColumns, rankOn, withoutKeys } from "./util.ts";

export type ChangeKey = "verschil" | "verschil_pct";

/** The two periods compared, as codes and titles, and the time filter that fetches both. */
export interface ComparePeriods {
  time: string;
  cur: string;
  prev: string;
  curTitle: string;
  prevTitle: string;
  /** The geo dimension, for the herindelingen note. */
  geo?: string | undefined;
  /** `prev,cur`: the time dimension's filter. */
  filter: string;
  /** Decimals of the value compared (the measure's; 1 for a mean age). */
  decimals?: number | undefined;
  /** The caller's default ranking (a mean age ranks on years); else verschil for a %, verschil_pct for counts. */
  sortBy?: ChangeKey | undefined;
}

export interface RankOptions {
  sortBy?: string | undefined;
  top?: number | undefined;
  ascending?: boolean | undefined;
}

/** Codes that herindelingen renumber: gemeenten, wijken, buurten. */
const MUNICIPAL = /^(GM|WK|BU)/;
const ONE_PERIOD_HINT =
  "compareTo takes one period of the same frequency as period: e.g. 2015 (a year), 2015-03 (a month) or 2015Q1 (a quarter); period omitted = the latest of that frequency.";
/** A CBS period code's frequency: `2025KW01` → KW. */
const KIND_NAME: Readonly<Record<string, string>> = { JJ: "year", HJ: "half year", KW: "quarter", MM: "month" };
/** `%` and `procent`: a change of a percentage is in procentpunten, and a % of a % misleads. */
const PERCENT = /^\s*(%|procent)/i;

function kindOf(code: string): string {
  return code.slice(4, 6);
}

function kindName(code: string): string {
  return KIND_NAME[kindOf(code)] ?? `"${kindOf(code)}" period`;
}

/**
 * `compareTo` and `period` (omitted: the latest period of compareTo's frequency), each exactly one code of the time
 * dimension, of the same frequency (a year minus a quarter means nothing), compareTo the earlier one.
 */
export function pickPeriods(t: Dim, cl: CodeList, period: string | undefined, compareTo: string): ComparePeriods {
  const prev = onePeriod(cl, compareTo, "compareTo");
  const cur = period === undefined ? latestOfKind(cl, kindOf(prev)) : onePeriod(cl, period, "period");
  if (cur === prev) throw inputError(`period and compareTo must differ (both ${cur})`, "compareTo is the earlier period to compare with, e.g. 2015.");
  if (kindOf(cur) !== kindOf(prev))
    throw inputError(`period ${cur} is a ${kindName(cur)}, compareTo ${prev} a ${kindName(prev)}`, "Compare periods of the same frequency, or leave period out: the latest period of compareTo's frequency.");
  // same frequency: the codes (YYYY + kind + number) order chronologically as strings
  if (prev > cur) throw inputError(`compareTo must be earlier than period (${prev} is after ${cur})`, "Swap them; ascending true ranks the biggest falls first.");
  const title = new Map(cl.codes.map((c) => [c.id, c.title]));
  return { time: t.id, cur, prev, curTitle: title.get(cur) ?? cur, prevTitle: title.get(prev) ?? prev, filter: `${prev},${cur}` };
}

/** The newest code of one frequency (code lists are in table order: oldest first). */
function latestOfKind(cl: CodeList, kind: string): string {
  let last = "";
  for (const c of cl.codes) if (kindOf(c.id) === kind) last = c.id;
  return last;
}

function onePeriod(cl: CodeList, expr: string, field: string): string {
  const codes = resolvePeriods(cl.codes, expr);
  if (codes.length !== 1) throw inputError(`${field} "${expr}" gives ${codes.length} periods; compareTo needs one period on each side`, ONE_PERIOD_HINT);
  return codes[0] as string;
}

/** The periods compared, from the table's time dimension; refused when the table has none. */
export const comparePeriods = Effect.fn("cbs.comparePeriods")(function* (meta: Meta, period: string | undefined, compareTo: string, loaded?: Loaded): Effect.fn.Return<ComparePeriods, MetaError, MetaServices> {
  const t = meta.dims.find(isTime);
  if (!t) return yield* inputError(`${meta.id} has no time dimension to compare`, "Drop compareTo.");
  const cl = yield* loadedCodes(loaded, meta, t.id);
  const p = yield* fromPure(() => pickPeriods(t, cl, period?.trim() || undefined, compareTo));
  p.geo = meta.dims.find(isGeo)?.id;
  return p;
});

/**
 * Rows of the two periods → one row per series (every column except the time columns, `value` and `drop`): the
 * series columns, then waarde, vorige_waarde, verschil, verschil_pct. A side without a row or with null gives null
 * changes. Series in order of first appearance; O(n).
 */
export function pairRows(rows: readonly Row[], spec: ComparePeriods, value: string, drop: readonly string[] = []): Row[] {
  const skip = new Set([spec.time, `${spec.time}_titel`, value, ...drop]);
  const series = new Map<string, Row>();
  for (const r of rows) {
    const p = r[spec.time];
    if (p !== spec.cur && p !== spec.prev) continue;
    const { rest, key } = seriesOf(r, skip);
    let out = series.get(key);
    if (!out) series.set(key, (out = { ...rest, waarde: null, vorige_waarde: null }));
    out[p === spec.cur ? "waarde" : "vorige_waarde"] = num(r[value]);
  }
  const out: Row[] = [];
  for (const row of series.values()) out.push(Object.assign(row, change(row.waarde as number | null, row.vorige_waarde as number | null, spec.decimals)));
  return out;
}

/** The row without the `skip` keys, and a key over the remaining values (a handful of dimension columns). */
function seriesOf(r: Row, skip: ReadonlySet<string>): { rest: Row; key: string } {
  return withoutKeys(r, skip);
}

/** Sort on the change (highest first unless ascending), rows without one last in both directions; cut to `top`. */
export function rankChange(rows: readonly Row[], o: RankOptions): { rows: Row[]; missing: number; key: ChangeKey } {
  const key: ChangeKey = o.sortBy === "verschil" ? "verschil" : "verschil_pct";
  return { ...rankOn(rows, key, o), key };
}

/** Turn a two-period result into the compared one (in place): paired, ranked rows, change columns, notes. */
export function applyCompare(r: Result, spec: ComparePeriods, value: string, col: Column, o: RankOptions, drop: readonly string[] = []): Result {
  const pctUnit = isPercent(col.eenheid);
  const sortBy = o.sortBy ?? spec.sortBy ?? (pctUnit ? "verschil" : "verschil_pct");
  const ranked = rankChange(pairRows(r.rijen, spec, value, drop), { ...o, sortBy });
  r.rijen = ranked.rows;
  r.kolommen = changeColumns(col, spec);
  r.vast[spec.time] = `${spec.curTitle} (${spec.cur})`;
  r.vergelekenMet = `${spec.prevTitle} (${spec.prev})`;
  // run() counts dropped region × period rows (abolished codes); the missing-value note below speaks for this answer
  delete r.legeRijenWeggelaten;
  if (ranked.missing) addNote(r, `${ranked.missing} row${ranked.missing === 1 ? "" : "s"} without ${ranked.key} (a value missing in a period, or a 0 base) sorted last`);
  if (spec.geo && ranked.rows.some((x) => MUNICIPAL.test(String(x[spec.geo as string] ?? ""))))
    addNote(r, "herindelingen distort pairs: a gemeente merged in between has a value on one side only, the one that absorbed it grows by its inwoners (wijk/buurt codes change too)");
  return r;
}

function isPercent(unit: string | undefined): boolean {
  return !!unit && PERCENT.test(unit);
}

function changeColumns(col: Column, spec: ComparePeriods): Record<string, Column> {
  const unit = isPercent(col.eenheid) ? { eenheid: "procentpunt" } : col.eenheid ? { eenheid: col.eenheid } : {};
  return {
    waarde: { ...col, titel: `${col.titel}, ${spec.curTitle}` },
    vorige_waarde: { ...col, titel: `${col.titel}, ${spec.prevTitle}` },
    verschil: { id: "berekend", titel: "waarde min vorige_waarde", ...unit },
    verschil_pct: { id: "berekend", titel: "verschil in % van |vorige_waarde|", eenheid: "%" },
  };
}

/** sortBy verschil/verschil_pct needs compareTo; with compareTo only those two rank (value/pct are for age bands). */
export function checkSortBy(sortBy: string | undefined, compareTo: string | undefined): void {
  const onChange = sortBy === "verschil" || sortBy === "verschil_pct";
  if (onChange && !compareTo) throw inputError(`sortBy ${sortBy} ranks a change`, "Add compareTo (the period to compare with), e.g. 2015.");
  if (sortBy && !onChange && compareTo) throw inputError(`sortBy ${sortBy} does not rank a change`, "With compareTo, sortBy is verschil or verschil_pct.");
}

/**
 * compareTo on a filter set: the time filter (period, or the time dimension in filters, case-insensitive) is replaced
 * by the two periods compared.
 */
export const compareFilter = Effect.fn("cbs.compareFilter")(function* (table: string, f: Record<string, string>, compareTo: string, v3?: boolean, loaded?: Loaded): Effect.fn.Return<ComparePeriods, MetaError, MetaServices> {
  const meta = loaded?.meta ?? (yield* getMeta(table, v3));
  const t = meta.dims.find(isTime);
  const key = t ? Object.keys(f).find((k) => k.toLowerCase() === t.id.toLowerCase()) : undefined;
  const cmp = yield* comparePeriods(meta, key ? f[key] : undefined, compareTo, loaded);
  if (key) delete f[key];
  f[cmp.time] = cmp.filter;
  return cmp;
});

/** The one numeric measure a change is computed on; refused before any data request. */
export function changeMeasure(ms: readonly Measure[]): Measure {
  const m = ms[0];
  if (ms.length !== 1 || !m) throw inputError(`compareTo compares one measure; the measures matched ${ms.length}`, `Pick one: ${ms.map((x) => `${x.id}=${x.title}`).join("; ").slice(0, 400)}.`);
  if (m.type === "String") throw inputError(`${m.id} is text, not a number`, "Pick a numeric measure for compareTo.");
  return m;
}

/** A percentage ranks on its change in procentpunten: verschil_pct would rank a % of a %. */
export function checkPercentSort(m: Measure, sortBy: string | undefined): void {
  if (sortBy === "verschil_pct" && isPercent(m.unit))
    throw inputError(`${m.title} is a percentage: its change is verschil, in procentpunten`, "Use sortBy verschil (the default for a %); verschil_pct would be a % of a %.");
}

/** The measure a change is computed on, checked against sortBy; refused before any data request. */
export function compareMeasure(ms: readonly Measure[], sortBy: string | undefined): Measure {
  const m = changeMeasure(ms);
  checkPercentSort(m, sortBy);
  return m;
}

/** perInhabitant with compareTo: the regions' rates are compared instead of the counts. */
export interface CompareRates {
  target: RateTarget;
  minInhabitants?: number | undefined;
}

export interface CompareOptions extends RankOptions {
  maxRows?: number | undefined;
  rates?: CompareRates | undefined;
  aggregate?: Aggregator | undefined;
}

/**
 * Fetch both periods (planned as rows × 2: `top` only shortens the answer) and pair them. With `rates`, each period's
 * count is divided by its own year's population first, and per1000 is what is compared.
 */
export const runCompare = Effect.fn("cbs.runCompare")(function* (q: Query, cmp: ComparePeriods, o: CompareOptions): Effect.fn.Return<Result, MetaError, MetaServices> {
  const m = yield* fromPure(() => compareMeasure(q.measures, o.sortBy));
  // four columns take the place of the value and the period's two, rates add both periods' inwoners; summed regions
  // of one gemeente gain their code and name (aantalGemeenten is not part of a pair)
  const extra = (_: Query, p: Plan): number => (o.rates ? 3 : 1) + (o.aggregate && cmp.geo ? memberColumns(p.counts, cmp.geo) - 1 : 0);
  const fetched = yield* run(q, yield* planWithin(q, o.maxRows ?? MAX_ROWS, { rows: (p) => p.rows, extra, fixed: q.meta.dims.filter(isTime).map((d) => d.id) }));
  const agg = o.aggregate ? yield* o.aggregate(fetched) : undefined;
  const r = agg?.result ?? fetched;
  // the number of member gemeenten may differ between the years: not part of a series
  const drop = agg ? ["aantalGemeenten"] : [];
  if (!o.rates) {
    const plain = applyCompare(r, { ...cmp, decimals: m.decimals }, m.key, column(m), o, drop);
    if (agg) yield* agg.markChanges(plain, cmp);
    return plain;
  }
  const t = o.rates.target;
  // a plain compareTo lists every region; the default floor is for rankings
  yield* withRates(r, m, t, { minInhabitants: o.rates.minInhabitants, ranked: o.top !== undefined || o.sortBy !== undefined, population: agg?.population });
  const inw = inwonersByPeriod(r, t);
  const out = applyCompare(r, { ...cmp, decimals: 2 }, "per1000", rateColumn(m), o, [m.key, "inwoners", ...drop]);
  attachInwoners(out, t, inw, cmp.cur, cmp.prev);
  if (agg) yield* agg.markChanges(out, cmp);
  return out;
});
