/** Number helpers for table values: missing stays null (unknown or secret is never 0). */

/** A value as a finite number, or null. */
export function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Round to `d` decimals. */
export function round(x: number, d: number): number {
  const f = 10 ** d;
  return Math.round(x * f) / f;
}

/** Share of `part` in `total` in %, rounded to `decimals` (default 2). */
export function pct(part: number, total: number, decimals = 2): number {
  return Math.round((10 ** (decimals + 2) * part) / total) / 10 ** decimals;
}

/** Share of `part` in `total` in %, rounded to `decimals` (default 1); null when `total` is 0 (no share of nothing). */
export function share(part: number, total: number, decimals = 1): number | null {
  return total ? pct(part, total, decimals) : null;
}

/** Change from b to a in %, 1 decimal; null when either is missing or b is 0. */
export function pctChange(a: number | null | undefined, b: number | null | undefined): number | null {
  if (a == null || b == null || !b) return null;
  return Math.round((1000 * (a - b)) / b) / 10;
}
