/** Source-agnostic "did you mean": the candidates nearest to a wrong value, for hints on a bad enum value or code. */

const DIACRITICS = /[\u0300-\u036f]/g;
const NOT_ALNUM = /[^a-z0-9]/g;
const MIN_PREFIX = 3;
const DEFAULT_MAX = 3;

/** Lower case, no diacritics, only a-z and 0-9: "Kop/staart" → "kopstaart", "'s-Hertogenbosch" → "shertogenbosch". */
export function fold(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(DIACRITICS, "").replace(NOT_ALNUM, "");
}

interface Scored {
  readonly value: string;
  readonly tier: number;
  readonly distance: number;
}

/** How many edits a fold of this length may be off: short words tolerate little, or everything matches. */
function editLimit(length: number): number {
  if (length <= 4) return 1;
  return length <= 8 ? 2 : 3;
}

/**
 * Levenshtein distance of `a` and `b` when it is at most `limit`, else `limit + 1`. Only the cells within `limit` of
 * the diagonal are computed and a row whose minimum exceeds the limit ends the work, so it costs O(length · limit),
 * not O(length²). The caller has checked |a.length - b.length| ≤ limit.
 */
function boundedDistance(a: string, b: string, limit: number): number {
  const over = limit + 1;
  const n = b.length;
  let prev: number[] = Array.from({ length: n + 2 }, (_, j) => (j <= limit ? j : over));
  let cur: number[] = new Array<number>(n + 2).fill(over);
  for (let i = 1; i <= a.length; i++) {
    const lo = Math.max(1, i - limit);
    const hi = Math.min(n, i + limit);
    cur[lo - 1] = lo === 1 ? Math.min(i, over) : over;
    cur[hi + 1] = over;
    let rowMin = cur[lo - 1] as number;
    for (let j = lo; j <= hi; j++) {
      const sub = (prev[j - 1] as number) + (a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1);
      const v = Math.min(sub, (prev[j] as number) + 1, (cur[j - 1] as number) + 1, over);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > limit) return over;
    [prev, cur] = [cur, prev];
  }
  return Math.min(prev[n] as number, over);
}

/** Tier 0 exact, 1 prefix either way (length difference), 2 within the edit limit; undefined when too far. */
function score(input: string, candidate: string): { tier: number; distance: number } | undefined {
  if (candidate === "") return undefined;
  if (candidate === input) return { tier: 0, distance: 0 };
  const diff = Math.abs(candidate.length - input.length);
  const shorter = Math.min(candidate.length, input.length);
  const prefix = shorter >= MIN_PREFIX && (candidate.startsWith(input) || input.startsWith(candidate));
  if (prefix) return { tier: 1, distance: diff };
  const limit = editLimit(input.length);
  if (diff > limit) return undefined;
  const distance = boundedDistance(input, candidate, limit);
  return distance <= limit ? { tier: 2, distance } : undefined;
}

function before(a: Scored, b: Scored): boolean {
  return a.tier !== b.tier ? a.tier < b.tier : a.distance < b.distance;
}

/** Insert into the sorted top list, after equal scores (stable), and cut it to `max`. */
function insert(top: Scored[], item: Scored, max: number): void {
  let at = top.length;
  while (at > 0 && before(item, top[at - 1] as Scored)) at--;
  if (at >= max) return;
  top.splice(at, 0, item);
  if (top.length > max) top.pop();
}

/**
 * One pass over the candidates, the input folded once, a top list of at most `max` kept by insertion. Work is
 * O(n · limit) for n candidates (limit ≤ 3): a length check first, then the banded distance.
 */
function rank(input: string, candidates: readonly string[], max: number): Scored[] {
  const folded = fold(input);
  const top: Scored[] = [];
  if (folded === "" || max < 1) return top;
  for (const value of candidates) {
    const s = score(folded, fold(value));
    if (s) insert(top, { value, ...s }, max);
  }
  return top;
}

/** The candidates nearest to `input`, nearest first; [] when none is near. `max` defaults to 3. */
export function closest(input: string, candidates: readonly string[], o: { max?: number } = {}): string[] {
  return rank(input, candidates, o.max ?? DEFAULT_MAX).map((s) => s.value);
}

/** Only the best-scoring group (same tier and distance), at most two: for "Did you mean X?" or "X or Y?". */
export function nearest(input: string, candidates: readonly string[]): string[] {
  const top = rank(input, candidates, 2);
  const best = top[0];
  if (!best) return [];
  return top.filter((s) => s.tier === best.tier && s.distance === best.distance).map((s) => s.value);
}
