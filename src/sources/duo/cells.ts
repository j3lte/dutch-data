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

/** One possible content of an exam cell: [passes, candidates]. */
type Pair = readonly [number, number];

/**
 * Exam candidates and passes. `fixed` sums the cells that can hold one pair only; `open` holds, per other cell, every
 * pair that fits what DUO shows of it, so the rate of the sum has exact bounds.
 */
export interface Exam {
  candidates: Count;
  passed: Count;
  fixed: [number, number];
  open: (readonly Pair[])[];
}

export function emptyExam(): Exam {
  return { candidates: emptyCount(), passed: emptyCount(), fixed: [0, 0], open: [] };
}

const values = (v: number | "<5", most: number): number[] => (v === SMALL ? Array.from({ length: Math.min(HIGH, most) }, (_, i) => LOW + i) : [v]);

/** DUO prints the pass rate with at most one decimal, also next to hidden counts. */
const fits = ([p, c]: Pair, percentage: number): boolean => Math.abs((100 * p) / c - percentage) <= 0.05 + 1e-9;

/** The pairs one cell can hold, narrowed by DUO's percentage when any pair fits it. */
function pairs(candidates: number | "<5", passed: number | "<5", percentage: number | undefined): readonly Pair[] {
  const all = values(candidates, HIGH).flatMap((c) => {
    const hit = values(passed, c).filter((p) => p <= c);
    return hit.map((p): Pair => [p, c]);
  });
  const fitting = percentage === undefined ? [] : all.filter((x) => fits(x, percentage));
  if (fitting.length > 0) return fitting;
  // a cell that contradicts itself is taken as printed
  return all.length > 0 ? all : [[Number(passed) || 0, Number(candidates) || 0]];
}

export function addExam(total: Exam, candidates: number | "<5", passed: number | "<5", percentage?: number): void {
  if (candidates === 0) return;
  add(total.candidates, candidates);
  add(total.passed, passed);
  const possible = pairs(candidates, passed, percentage);
  const [first, second] = possible;
  if (first && !second) {
    total.fixed[0] += first[0];
    total.fixed[1] += first[1];
  } else total.open.push(possible);
}

/**
 * The highest (`sign` 1) or lowest (-1) ratio Σpasses / Σcandidates over one pair per cell (Dinkelbach): pick per cell
 * the pair that adds most above the current ratio until the ratio stops moving.
 */
function extreme(e: Exam, sign: 1 | -1): number {
  let ratio = 0.5;
  for (let step = 0; step < 100; step++) {
    let [passed, candidates] = e.fixed;
    for (const cellPairs of e.open) {
      const value = ([p, c]: Pair) => sign * (p - ratio * c);
      const best = cellPairs.reduce((a, b) => (value(b) > value(a) ? b : a));
      passed += best[0];
      candidates += best[1];
    }
    const next = passed / candidates;
    if (Math.abs(next - ratio) < 1e-12) return next;
    ratio = next;
  }
  return ratio;
}

/** The lowest and highest possible pass rate in %, or null without candidates. */
export function rateBounds(e: Exam): { low: number; high: number } | null {
  if (e.candidates.max === 0) return null;
  return { low: round(100 * extreme(e, -1), 1), high: round(100 * extreme(e, 1), 1) };
}

/** The pass rate in %: a number, a range "lo-hi", or null without candidates. */
export function passRate(e: Exam): number | string | null {
  const b = rateBounds(e);
  if (!b) return null;
  return b.low === b.high ? b.low : `${b.low}-${b.high}`;
}
