/**
 * DUO protects small groups: a cell of 1 to 4 people is -1 in the datastore and "<5" in the files (the old VO tables
 * 01voins, 02voins and 04_voex write it as 4). Such a cell is a range, never a number: sums and rates are computed
 * with their lowest and highest possible value and shown as "lo-hi".
 */
import { round } from "../../lib/numbers.ts";

export const SMALL = "<5";
const LOW = 1;
const HIGH = 4;

export interface Count {
  min: number;
  max: number;
}

export function emptyCount(): Count {
  return { min: 0, max: 0 };
}

/** A cell as DUO writes it (-1, "-1", "<5", a number, empty): the small-cell marker, the number, or 0 when empty. */
export function cell(v: unknown): number | "<5" {
  if (v === SMALL) return SMALL;
  const n = Number(v ?? 0);
  if (!Number.isFinite(n)) return 0;
  return n === -1 ? SMALL : n;
}

export function add(total: Count, v: number | "<5"): void {
  total.min += v === SMALL ? LOW : v;
  total.max += v === SMALL ? HIGH : v;
}

/** A total for output: the number, "<5" when it is one small group, else the range. */
export function show(c: Count): number | string {
  if (c.min === c.max) return c.min;
  return c.min === LOW && c.max === HIGH ? SMALL : `${c.min}-${c.max}`;
}

/** Note for a result that holds at least one "<5" or range. */
export const SMALL_NOTE = 'DUO hides groups of 1 to 4 people ("<5"): a total that includes one is a range "lowest-highest".';

/** Exam candidates and passes, plus the pass/fail pairs that give the lowest and the highest possible pass rate. */
export interface Exam {
  candidates: Count;
  passed: Count;
  low: { passed: number; failed: number };
  high: { passed: number; failed: number };
}

export function emptyExam(): Exam {
  return { candidates: emptyCount(), passed: emptyCount(), low: { passed: 0, failed: 0 }, high: { passed: 0, failed: 0 } };
}

/** What one cell of candidates and passes can hold: [fewest passes, most failures] and [most passes, fewest failures]. */
function bounds(c: number | "<5", p: number | "<5"): [number, number, number, number] {
  if (c === SMALL) {
    if (p === SMALL) return [LOW, HIGH - LOW, HIGH, 0];
    return [p, Math.max(0, HIGH - p), p, Math.max(0, LOW - p)];
  }
  if (p !== SMALL) return [p, c - p, p, c - p];
  const lowest = Math.min(LOW, c);
  const highest = Math.min(HIGH, c);
  return [lowest, c - lowest, highest, c - highest];
}

export function addExam(total: Exam, candidates: number | "<5", passed: number | "<5"): void {
  if (candidates === 0) return;
  add(total.candidates, candidates);
  add(total.passed, passed);
  const [lowPassed, lowFailed, highPassed, highFailed] = bounds(candidates, passed);
  total.low.passed += lowPassed;
  total.low.failed += lowFailed;
  total.high.passed += highPassed;
  total.high.failed += highFailed;
}

function percentage(x: { passed: number; failed: number }): number {
  return round((100 * x.passed) / (x.passed + x.failed), 1);
}

/** The pass rate in %, from candidates and passes: a number, a range "lo-hi", or null without candidates. */
export function passRate(e: Exam): number | string | null {
  if (e.candidates.max === 0) return null;
  const lo = percentage(e.low);
  const hi = percentage(e.high);
  return lo === hi ? lo : `${lo}-${hi}`;
}

/** The lowest possible pass rate, for ranking. */
export function lowestRate(e: Exam): number {
  return e.candidates.max === 0 ? 0 : percentage(e.low);
}
