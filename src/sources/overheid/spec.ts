/**
 * One normalized query spec for every protocol (Socrata, ArcGIS, OGC API Features, WFS, CSV), its parsing from tool
 * input, and the client-side engine for what a server can't do: filter → group/aggregate → order → select →
 * offset/limit, in one streaming pass (rows are fed one by one; grouping keeps running aggregates, not values).
 */
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { ownKey, setKey } from "../../lib/keys.ts";
import { sqlString } from "../../lib/sql.ts";

export type Row = Record<string, unknown>;
export type Op = "=" | "!=" | ">" | ">=" | "<" | "<=" | "~";
export interface Cond {
  veld: string;
  op: Op;
  waarde: string;
}
export type AggFn = "count" | "sum" | "avg" | "min" | "max";
export interface Agg {
  fn: AggFn;
  veld?: string;
}
export interface Order {
  veld: string;
  desc: boolean;
}
export interface Spec {
  filters: Cond[];
  /** Native expression for the backend (SoQL / ArcGIS SQL); ANDed with filters. */
  where?: string;
  select?: readonly string[];
  group?: readonly string[];
  agg?: Agg;
  order?: Order;
  limit: number;
  offset?: number;
  count?: boolean;
  /** minLon,minLat,maxLon,maxLat (WGS84) */
  bbox?: readonly number[];
  geo?: boolean;
  /** Layer / collection / feature type. */
  laag?: string;
}
export interface Result {
  request: string;
  totaal?: number;
  /** Lower bound when only part of the matches could be counted (a client-side scan stopped at its cap). */
  totaalMinimaal?: number;
  rijen: Row[];
  let?: string[];
  laag?: string;
  /** Feature sources: the server may have more matches than were fetched. Internal, never in the output. */
  meer?: boolean;
}

/** An aggregate over all matching rows: it is answered as one row under its own name. A plain count is `totaal`. */
export function aggregateOnly(s: Spec): boolean {
  return !s.group && s.agg !== undefined && s.agg.fn !== "count";
}

/** The columns rows are grouped by: none for an aggregate without `group`; undefined when rows are answered. */
export function groupBy(s: Spec): readonly string[] | undefined {
  return s.group ?? (aggregateOnly(s) ? [] : undefined);
}

export const GROUPS_CUT = "niet alle groepen getoond (limit): verhoog limit of gebruik offset";

/** A Result's `let`, only when there are notes (no empty list in the output). */
export function notesOf(notes: string[]): { let?: string[] } {
  return notes.length ? { let: notes } : {};
}

// the field is trimmed in parseCond: spaces belong to one part of the pattern only
const COND = /^([^=!<>~]+)(!=|>=|<=|=|>|<|~)\s*(\S.*)?$/;
const HAS_OP = /[=<>~]/;
export const NUM = /^-?\d+(\.\d+)?$/;
const DIRECTION = /\s(asc|desc)$/i;
const AGG_FNS = new Set<string>(["count", "sum", "avg", "min", "max"]);

const FILTER_HINT = "Use veld=waarde; operators: = != > >= < <= and ~ (contains), e.g. 'kenteken=AB123C' or 'naam~berg'.";

/** "veld>=10", "naam~utrecht", "kenteken=AB12CD" → Cond */
export function parseCond(s: string): Cond {
  const m = COND.exec(s);
  const veld = m?.[1]?.trim();
  if (!m || !veld) throw inputError(`filter '${s}' is not a condition`, FILTER_HINT);
  return { veld, op: m[2] as Op, waarde: m[3] ?? "" };
}

/**
 * Filter list → conditions. The CLI splits array flags on commas, so a value such as "Jaar, Land van herkomst"
 * arrives as two items; an item without any operator is glued back onto the previous condition.
 */
export function parseFilters(list: readonly string[] | undefined): Cond[] {
  const out: Cond[] = [];
  for (const raw of list ?? []) {
    const prev = out[out.length - 1];
    if (prev && !HAS_OP.test(raw)) {
      prev.waarde = `${prev.waarde}, ${raw.trim()}`;
      continue;
    }
    out.push(parseCond(raw));
  }
  return out;
}

export function parseAgg(s?: string): Agg | undefined {
  if (!s) return undefined;
  const [fn = "", veld] = s.split(":");
  if (!AGG_FNS.has(fn) || (fn !== "count" && !veld))
    throw inputError(`agg '${s}' is not valid`, "Use count, sum:veld, avg:veld, min:veld or max:veld.");
  return veld ? { fn: fn as AggFn, veld } : { fn: fn as AggFn };
}

/**
 * "veld", "veld desc" → Order. In a grouped count, "count" means the count column ("aantal"): a client that
 * orders by the aggregate's name gets what it meant, unless it grouped on a real column called count.
 */
export function parseOrder(s?: string, agg?: Agg, group?: readonly string[]): Order | undefined {
  if (!s?.trim()) return undefined;
  const text = s.trim();
  const m = DIRECTION.exec(text);
  const veld = m ? text.slice(0, m.index).trimEnd() : text;
  const countColumn = Boolean(group?.length) && (agg ?? { fn: "count" }).fn === "count" && !group?.includes("count");
  return { veld: countColumn && veld.toLowerCase() === "count" ? "aantal" : veld, desc: m?.[1]?.toLowerCase() === "desc" };
}

/** Output column of an aggregate: "aantal" for count, else "<fn>_<veld>". */
export function aggName(a: Agg): string {
  return a.fn === "count" ? "aantal" : `${a.fn}_${a.veld}`;
}

export function isNum(v: string): boolean {
  return NUM.test(v);
}

/** "12,5" and "1.234,56": the comma is the decimal mark, dots before it group thousands. */
const DUTCH_DECIMAL = /^-?(\d{1,3}(\.\d{3})+|\d*),\d+$/;
/** "1,234.56": the English form, recognised by the dot after the commas. */
const ENGLISH_DECIMAL = /^-?\d{1,3}(,\d{3})+\.\d+$/;
/** "1.234.567" and "1,234,567": two or more groups of three digits are thousands. */
const THOUSANDS = /^-?[1-9]\d{0,2}((\.\d{3}){2,}|(,\d{3}){2,})$/;
const MARKS = /[.,]/g;
/** "1.234" and "1,234": a thousand or a decimal. Read as a decimal, with a note. */
const LONE_DOT = /^-?[1-9]\d{0,2}\.\d{3}$/;
const LONE_COMMA = /^-?[1-9]\d{0,2},\d{3}$/;
/** A dot that can only be a decimal mark: "4.89", "52.1234", "0.500", "1234.567". */
const DOT_DECIMAL = /^-?(\d+\.(\d{1,2}|\d{4,})|0\.\d+|\d{4,}\.\d+)$/;
const HAS_DIGIT = /\d/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}($|[T ])/;

function commaNumber(v: string): number | undefined {
  if (THOUSANDS.test(v)) return Number(v.replace(MARKS, ""));
  if (DUTCH_DECIMAL.test(v)) return Number(v.replaceAll(".", "").replace(",", "."));
  return ENGLISH_DECIMAL.test(v) ? Number(v.replaceAll(",", "")) : undefined;
}

/** The decimal mark a value proves for its column, if it proves one. */
function decimalMark(v: string): "." | "," | undefined {
  if (DOT_DECIMAL.test(v) || ENGLISH_DECIMAL.test(v)) return ".";
  if (THOUSANDS.test(v)) return v.includes(",") ? "." : ",";
  return v.includes(",") && DUTCH_DECIMAL.test(v) && !LONE_COMMA.test(v) ? "," : undefined;
}

/** A value written as a plain or decimal-comma number: what comparing and ordering treat as one (not "12E3" or a date). */
function plainNumber(v: string): number | undefined {
  return NUM.test(v) ? Number(v) : commaNumber(v);
}

/** A non-empty value of an aggregated column: any Number() form or a decimal-comma one; units and € are no number. */
function aggNumber(v: unknown): number | undefined {
  if (typeof v === "string" && (v.includes(",") || THOUSANDS.test(v.trim()))) return commaNumber(v.trim());
  const x = Number(v);
  return Number.isFinite(x) ? x : undefined;
}

/** Digits that are a code, not a quantity: a leading zero, or more than a number holds exactly (BAG ids: 16). */
const CODE_LIKE = /^-?0\d|(\d\D*){16}/;

/**
 * A filter value in CQL2 or ArcGIS SQL. The column's type decides: a number column takes a bare number, any other a
 * quoted one (a bare one matches nothing on a text column, without an error). Unknown type: bare unless it is a code.
 */
export function literal(v: string, numeric: boolean | undefined): string {
  return isNum(v) && (numeric ?? !CODE_LIKE.test(v)) ? v : sqlString(v);
}

/** A `~` value with a LIKE wildcard (% or _) in it: needs escaping, or local matching. */
export const LIKE_WILDCARD = /[%_]/;

/** Client-side scans need every row (group, order, non-server filters). */
export function needsScan(s: Spec, local: readonly Cond[]): boolean {
  return Boolean(groupBy(s) || s.order || local.length);
}

// ---------- client-side engine ----------

// Built on first use, not at module load (loading ICU collation data is startup time every process paid).
let nlCollator: Intl.Collator | undefined;

function collator(): Intl.Collator {
  nlCollator ??= new Intl.Collator("nl");
  return nlCollator;
}

interface Compiled {
  veld: string;
  op: Op;
  raw: string;
  lower: string;
  num: number | undefined;
}

function compile(c: Cond): Compiled {
  return { veld: c.veld, op: c.op, raw: c.waarde, lower: c.waarde.toLowerCase(), num: plainNumber(c.waarde) };
}

function text(v: unknown): string {
  if (v == null) return "";
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}

/** How a number with a comma is written. */
function notation(v: string): string {
  if (!v.includes(",")) return "plain";
  return ENGLISH_DECIMAL.test(v) || THOUSANDS.test(v) ? "english" : "dutch";
}

/**
 * Equality: numbers as numbers, but codes as text ("0363" is not "363", and long ids differ in their last digit), and
 * so are two comma values written alike ("1,2" and "1,20" may be lists).
 */
function equals(a: string, n: number | undefined, c: Compiled): boolean {
  const asText = n === undefined || CODE_LIKE.test(a) || CODE_LIKE.test(c.raw) || (a.includes(",") && notation(a) === notation(c.raw));
  return asText ? a.toLowerCase() === c.lower : n === c.num;
}

/** Numbers compare as numbers, text case-insensitively (=, !=, ~) or by Dutch collation (<, >). */
function testCond(v: unknown, c: Compiled): boolean {
  const a = text(v);
  if (c.op === "~") return a.toLowerCase().includes(c.lower);
  const n = c.num === undefined ? undefined : plainNumber(a);
  switch (c.op) {
    case "=":
      return equals(a, n, c);
    case "!=":
      return !equals(a, n, c);
  }
  // an empty value is unknown, and so is one without a digit next to a number: neither below nor above anything
  if (!a.trim() || (c.num !== undefined && !HAS_DIGIT.test(a))) return false;
  const d = n === undefined ? collator().compare(a, c.raw) : n - (c.num as number);
  switch (c.op) {
    case ">":
      return d > 0;
    case ">=":
      return d >= 0;
    case "<":
      return d < 0;
    default:
      return d <= 0;
  }
}

/**
 * Every named field is one of `known` (by default the first row's own keys); an unknown one is an input error with the
 * field list. A set, not `in`: Object.prototype names (constructor, toString, __proto__) would pass and filter on a
 * function's text.
 */
export function assertKnown(names: Iterable<string>, known: ReadonlySet<string>): void {
  for (const n of names) if (!known.has(n)) throw unknownField(n, known);
}

/** The fields a query reads from a row. A grouped order names a group column or the aggregate's own, nothing else. */
function assertSpecFields(s: Spec, conds: readonly Compiled[], known: ReadonlySet<string>): void {
  const agg = s.agg ?? { fn: "count" };
  assertKnown(conds.map((c) => c.veld), known);
  const by = groupBy(s);
  if (by) {
    assertKnown([...by, ...(agg.veld ? [agg.veld] : [])], known);
    if (s.order && by.length) assertKnown([s.order.veld], new Set([...by, aggName(agg)]));
  } else if (!s.count) assertKnown([...(s.order ? [s.order.veld] : []), ...(s.select ?? [])], known);
}

/** Columns holding a lone "1.234" or "1,234", with the first such value: for the note. */
type Lone = Map<string, { dot?: string; comma?: string; marks: Set<string> }>;

function seeLone(lone: Lone, veld: string, v: unknown): void {
  if (typeof v !== "string") return;
  let e = lone.get(veld);
  if (!e) lone.set(veld, (e = { marks: new Set() }));
  if (LONE_DOT.test(v)) e.dot ??= v;
  else if (LONE_COMMA.test(v)) e.comma ??= v;
  else {
    const mark = decimalMark(v);
    if (mark) e.marks.add(mark);
  }
}

/** The lone value whose reading as a decimal the column does not confirm. */
function doubtful(e: { dot?: string; comma?: string; marks: Set<string> }): string | undefined {
  if (e.marks.size !== 1) return e.dot ?? e.comma;
  return e.marks.has(".") ? e.comma : e.dot;
}

function loneNotes(lone: Lone): string[] {
  const notes: string[] = [];
  for (const [veld, e] of lone) {
    const v = doubtful(e);
    if (v !== undefined) notes.push(`veld ${veld}: waarden als '${v}' zijn dubbelzinnig (duizendtal of decimaal) en als decimaal getal gelezen`);
  }
  return notes;
}

function passes(r: Row, conds: readonly Compiled[], lone?: Lone): boolean {
  // conds: a handful of filters
  for (const c of conds) {
    const v = ownKey(r, c.veld);
    if (lone && c.num !== undefined && c.op !== "~") seeLone(lone, c.veld, v);
    if (!testCond(v, c)) return false;
  }
  return true;
}

/**
 * AND of conditions, compiled once, for re-checking rows; an unknown field throws on the first row (like the sink),
 * unless the server declares the fields: then a row may leave an empty one out.
 */
export function condFilter(cs: readonly Cond[], declared = false): (r: Row) => boolean {
  const conds = cs.map(compile);
  let checked = declared;
  return (r: Row): boolean => {
    if (!checked) {
      checked = true;
      assertKnown(conds.map((c) => c.veld), new Set(Object.keys(r)));
    }
    return passes(r, conds);
  };
}

/** One condition against one row (tests and one-off checks; the engine compiles conditions once). */
export function matches(r: Row, c: Cond): boolean {
  assertKnown([c.veld], new Set(Object.keys(r)));
  return testCond(ownKey(r, c.veld), compile(c));
}

function unknownField(veld: string, known: ReadonlySet<string>): ToolInputError {
  const keys = [...known];
  return inputError(
    `unknown field '${veld}'`,
    `Fields: ${keys.slice(0, 60).join(", ")}${keys.length > 60 ? ", …" : ""} (overheid_query with schema: true lists them).`,
  );
}

/** Sum and extremes of the lone "1,234" or "1.234" values of a group. */
interface Part {
  sum: number;
  min: number;
  max: number;
}

function emptyPart(): Part {
  return { sum: 0, min: Number.POSITIVE_INFINITY, max: Number.NEGATIVE_INFINITY };
}

interface Group {
  key: Row;
  n: number;
  sum: number;
  cnt: number;
  min: number;
  max: number;
  /** The "1,234" values, apart: a column that also writes "1,234.56" makes them thousands. */
  comma: Part;
  dot: Part;
  /** Earliest and latest ISO date, for min and max. */
  from?: string;
  to?: string;
}

/** What folding the aggregated column met, over all groups: for the notes. */
interface Folded {
  notNumbers: number;
  example: string;
  numbers: number;
  dates: number;
  /** A value such as "1,234.56" or "1,234,567": the column writes thousands with a comma. */
  marks: Set<string>;
  loneDot: string | undefined;
  loneComma: string | undefined;
}

/** The notes on the aggregated column; a lone value goes into `lone` unless the column settles what it is. */
function foldedNotes(f: Folded, veld: string, lone: Lone): string[] {
  const notes: string[] = [];
  if (f.notNumbers) notes.push(`${f.notNumbers} waarden van ${veld} zijn geen getal en niet meegeteld (bv. '${f.example}')`);
  if (f.dates && f.numbers) notes.push(`${f.dates} datums van ${veld} niet meegeteld: de kolom mengt datums en getallen`);
  // a column that proves one decimal mark settles both lone forms
  if (f.marks.size !== 1) seeLone(lone, veld, f.loneDot ?? f.loneComma);
  return notes;
}

export interface Sink {
  /** Feed one row; returns true when the answer is complete (the caller may stop reading). */
  add(r: Row): boolean;
  /** Rows held right now (tests assert it stays bounded). */
  retained(): number;
  result(): { rijen: Row[]; totaal: number; let?: string[] };
}

/** The running aggregate of a group (one per distinct key), created on its first row. */
function groupOf(groups: Map<string, Group>, by: readonly string[], r: Row): Group {
  const vals = by.map((g) => ownKey(r, g) ?? null);
  const k = JSON.stringify(vals);
  let e = groups.get(k);
  if (!e) {
    const key: Row = {};
    for (let i = 0; i < by.length; i++) setKey(key, by[i] as string, vals[i]);
    const [low, high] = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
    e = { key, n: 0, sum: 0, cnt: 0, min: low, max: high, comma: emptyPart(), dot: emptyPart() };
    groups.set(k, e);
  }
  return e;
}

function foldDate(e: Group, v: string, f: Folded): void {
  f.dates++;
  if (e.from === undefined || v < e.from) e.from = v;
  if (e.to === undefined || v > e.to) e.to = v;
}

/** A value that is no number: a date for min and max, else counted for the note. */
function foldOther(e: Group, v: unknown, f: Folded, fn: AggFn): void {
  const s = text(v);
  if ((fn === "min" || fn === "max") && ISO_DATE.test(s)) foldDate(e, s, f);
  else if (!f.notNumbers++) f.example = s.slice(0, 40);
}

function foldPart(p: Part, x: number): void {
  p.sum += x;
  if (x < p.min) p.min = x;
  if (x > p.max) p.max = x;
}

/** A lone "1,234" or "1.234" is kept apart until the whole column has been read. */
function foldNumber(e: Group, x: number, v: unknown, f: Folded): void {
  e.cnt++;
  f.numbers++;
  if (typeof v !== "string") return foldPart(e, x);
  if (LONE_COMMA.test(v)) {
    f.loneComma ??= v;
    return foldPart(e.comma, x);
  }
  if (LONE_DOT.test(v)) {
    f.loneDot ??= v;
    return foldPart(e.dot, x);
  }
  const mark = decimalMark(v);
  if (mark) f.marks.add(mark);
  foldPart(e, x);
}

/** Fold one value into the group; blank values don't count. */
function accumulate(e: Group, v: unknown, f: Folded, fn: AggFn): void {
  if (v == null || (typeof v === "string" && !v.trim())) return;
  const x = aggNumber(v);
  if (x === undefined) foldOther(e, v, f, fn);
  else foldNumber(e, x, v, f);
}

/** What the lone forms are multiplied by: 1000 when the column's decimal mark is the other one. */
interface Scale {
  comma: number;
  dot: number;
}

function scaleOf(marks: ReadonlySet<string>): Scale {
  if (marks.size !== 1) return { comma: 1, dot: 1 };
  return marks.has(".") ? { comma: 1000, dot: 1 } : { comma: 1, dot: 1000 };
}

/** The group with its lone values folded in. */
function settled(e: Group, k: Scale): Group {
  return {
    ...e,
    sum: e.sum + e.comma.sum * k.comma + e.dot.sum * k.dot,
    min: Math.min(e.min, e.comma.min * k.comma, e.dot.min * k.dot),
    max: Math.max(e.max, e.comma.max * k.comma, e.dot.max * k.dot),
  };
}

/** A group's aggregate value; a group without numbers has none (null), except its count. */
const AGG_VALUE: Record<AggFn, (e: Group) => number | string | null> = {
  count: (e) => e.n,
  sum: (e) => (e.cnt === 0 ? null : e.sum),
  avg: (e) => (e.cnt === 0 ? null : e.sum / e.cnt),
  min: (e) => (e.cnt === 0 ? (e.from ?? null) : e.min),
  max: (e) => (e.cnt === 0 ? (e.to ?? null) : e.max),
};

function groupRows(groups: ReadonlyMap<string, Group>, agg: Agg, scale: Scale): Row[] {
  const name = aggName(agg);
  const value = AGG_VALUE[agg.fn];
  const rs: Row[] = [];
  for (const e of groups.values()) {
    const row: Row = { ...e.key };
    row[name] = value(settled(e, scale));
    rs.push(row);
  }
  return rs;
}

/** Only the keys asked for, null when a row lacks one. */
export function project(r: Row, keys: readonly string[]): Row {
  const o: Row = {};
  for (const k of keys) setKey(o, k, ownKey(r, k) ?? null);
  return o;
}

/** A row with its sort key, computed once; `i` is the arrival number that breaks ties (a stable order). */
interface Keyed<T> {
  r: T;
  i: number;
  num: number | undefined;
  str: string;
}

function keyed<T>(r: T, v: unknown, i: number): Keyed<T> {
  const str = v == null ? "" : text(v);
  const num = typeof v === "number" ? v : plainNumber(str);
  return { r, i, num, str };
}

/**
 * Numbers numerically, text by Dutch collation, ties by arrival; the one comparator of every ordering here.
 * A column mixing numbers and text makes it intransitive ("9" < "10" numerically, "10" < "1a" < "9" by collation), so
 * its order is not well defined and the bounded heap and a full sort may pick different rows. Pre-existing; a total
 * order (numbers before text) would change today's output.
 */
function compareKeyed<T>(a: Keyed<T>, b: Keyed<T>, dir: 1 | -1): number {
  const c = a.num !== undefined && b.num !== undefined ? a.num - b.num : collator().compare(a.str, b.str);
  return c ? c * dir : a.i - b.i;
}

/** The first `size` rows of an ordering, in memory of `size` rows: a max-heap whose top is the worst row kept. */
function topRows(size: number, dir: 1 | -1): { offer(k: Keyed<Row>): void; sorted(): Row[]; readonly length: number } {
  const heap: Keyed<Row>[] = [];
  const worse = (a: number, b: number): boolean => compareKeyed(heap[a] as Keyed<Row>, heap[b] as Keyed<Row>, dir) > 0;
  const swap = (a: number, b: number): void => {
    [heap[a], heap[b]] = [heap[b] as Keyed<Row>, heap[a] as Keyed<Row>];
  };
  const up = (from: number): void => {
    let i = from;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!worse(i, p)) return;
      swap(i, p);
      i = p;
    }
  };
  const down = (from: number): void => {
    let i = from;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let w = i;
      if (l < heap.length && worse(l, w)) w = l;
      if (r < heap.length && worse(r, w)) w = r;
      if (w === i) return;
      swap(i, w);
      i = w;
    }
  };
  return {
    get length() {
      return heap.length;
    },
    offer(k) {
      if (size <= 0) return;
      if (heap.length < size) {
        heap.push(k);
        up(heap.length - 1);
      } else if (compareKeyed(k, heap[0] as Keyed<Row>, dir) < 0) {
        heap[0] = k;
        down(0);
      }
    },
    /** The kept rows, best first. */
    sorted: () => heap.toSorted((a, b) => compareKeyed(a, b, dir)).map((k) => k.r),
  };
}

/**
 * Streaming filter → group/aggregate → order → select → offset/limit. O(n) per row fed. Keeps only what the answer
 * needs: nothing for a count, offset+limit rows for an order (a bounded heap, selected columns only), the running
 * aggregates for a group.
 */
export function createSink(s: Spec, local: readonly Cond[], known?: ReadonlySet<string>): Sink {
  const conds = local.map(compile);
  const agg = s.agg ?? { fn: "count" };
  const by = groupBy(s);
  const groups = by ? new Map<string, Group>() : undefined;
  // an aggregate without group has its one row even when nothing matches
  if (groups && by?.length === 0) groupOf(groups, by, {});
  const off = s.offset ?? 0;
  const counting = !by && Boolean(s.count);
  const top = !by && !counting && s.order ? topRows(off + s.limit, s.order.desc ? -1 : 1) : undefined;
  const kept: Row[] = [];
  // without grouping, ordering or counting, the first offset+limit matches are the answer
  const enough = by || s.order || s.count ? Number.POSITIVE_INFINITY : off + s.limit;
  let matched = 0;
  let checked = false;
  const folded: Folded = { notNumbers: 0, example: "", numbers: 0, dates: 0, marks: new Set(), loneDot: undefined, loneComma: undefined };
  const lone: Lone = new Map();
  const keep = (r: Row): Row => (s.select && !by ? project(r, s.select) : r);
  return {
    add(r: Row): boolean {
      if (!checked) {
        checked = true;
        assertSpecFields(s, conds, known ?? new Set(Object.keys(r)));
      }
      if (!passes(r, conds, lone)) return false;
      matched++;
      if (groups && by) {
        const e = groupOf(groups, by, r);
        e.n++;
        // a count counts rows: what its column holds doesn't matter
        if (agg.veld && agg.fn !== "count") accumulate(e, ownKey(r, agg.veld), folded, agg.fn);
        return false;
      }
      if (counting) return false;
      if (top && s.order) {
        const v = ownKey(r, s.order.veld);
        seeLone(lone, s.order.veld, v);
        top.offer(keyed(keep(r), v, matched));
        return false;
      }
      kept.push(keep(r));
      return kept.length >= enough;
    },
    retained(): number {
      return top ? top.length : groups ? groups.size : kept.length;
    },
    result() {
      if (groups) {
        const order = s.order ?? { veld: aggName(agg), desc: true };
        const notes = foldedNotes(folded, agg.veld ?? "", lone);
        const rows = groupRows(groups, agg, scaleOf(folded.marks));
        for (const row of rows) seeLone(lone, order.veld, row[order.veld]);
        if (groups.size > off + s.limit) notes.push(GROUPS_CUT);
        return { rijen: sortRows(rows, order).slice(off, off + s.limit), totaal: matched, ...notesOf([...notes, ...loneNotes(lone)]) };
      }
      const rs = top ? top.sorted() : kept;
      return { rijen: rs.slice(off, off + s.limit), totaal: matched, ...notesOf(loneNotes(lone)) };
    },
  };
}

/** Stable sort on one column; sort keys computed once per row (numbers numerically, text by Dutch collation). */
export function sortRows(rows: readonly Row[], o: Order): Row[] {
  const ks = rows.map((r, i) => keyed(r, r[o.veld], i));
  const dir = o.desc ? -1 : 1;
  ks.sort((a, b) => compareKeyed(a, b, dir));
  return ks.map((k) => k.r);
}

/** filter → group/aggregate → order → select → offset/limit, on plain rows. */
export function localQuery(rows: readonly Row[], s: Spec, local: readonly Cond[], known?: ReadonlySet<string>): ReturnType<Sink["result"]> {
  const sink = createSink(s, local, known);
  for (const r of rows) sink.add(r);
  return sink.result();
}
