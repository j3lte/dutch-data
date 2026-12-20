/**
 * Pure helpers for cartomap's `index.csv` (one row per region type and year) and for the recorded copy of it. No I/O,
 * no services: the catalog (catalog.ts) fetches, `scripts/map-index.ts` generates the recorded copy from the same code.
 */

/** Where cartomap publishes its files (GitHub Pages of github.com/cartomap/nl). */
export const CARTOMAP_BASE = "https://cartomap.github.io/nl";

export type Projectie = "wgs84" | "rd";
export type Formaat = "geojson" | "topojson";

/** What the recorded index keeps per type: all years, and for the newest year the feature count and file sizes. */
export interface RecordedType {
  /** Years as ranges: "2006,2009-2011,2014-2026". */
  jaren: string;
  /** The newest year, the one the numbers below are for. */
  jaar: number;
  features: number;
  /** Bytes of the four files of `jaar`. */
  bytes: { readonly [P in Projectie]: { readonly [F in Formaat]: number } };
}

/** Region names are lower-case words, digits and underscores (nuts1, postcode4, grootstedelijke_agglomeratie). */
const ROW = /^([a-z0-9_]+),(\d{4}),(https:\/\/[^,]+),(https:\/\/[^,]+)$/;

/** The file URL cartomap's own build writes for a type, year, projection and format. */
export function fileUrl(regio: string, jaar: number, projectie: Projectie, formaat: Formaat): string {
  return `${CARTOMAP_BASE}/${projectie}/${regio}_${jaar}.${formaat}`;
}

/** Bad rows are skipped, not fatal: a row is good only when both URLs are the ones cartomap's build writes for it. */
function goodRow(line: string): { regio: string; jaar: number } | undefined {
  const m = ROW.exec(line);
  if (!m) return undefined;
  const regio = m[1] as string;
  const jaar = Number(m[2]);
  const ok = m[3] === fileUrl(regio, jaar, "wgs84", "geojson") && m[4] === fileUrl(regio, jaar, "rd", "geojson");
  return ok ? { regio, jaar } : undefined;
}

/** index.csv → years per type, ascending, once each. The header and every bad row are skipped. */
export function parseIndex(csv: string): Map<string, number[]> {
  const years = new Map<string, Set<number>>();
  for (const line of csv.split(/\r?\n/)) {
    const row = goodRow(line.trim());
    if (!row) continue;
    const set = years.get(row.regio);
    if (set) set.add(row.jaar);
    else years.set(row.regio, new Set([row.jaar]));
  }
  return new Map([...years].map(([regio, set]) => [regio, [...set].sort((a, b) => a - b)]));
}

/** Ascending years as ranges of three or more: [2006, 2009, 2010, 2011, 2014] → "2006,2009-2011,2014". */
export function compactYears(years: readonly number[]): string {
  const parts: string[] = [];
  let i = 0;
  while (i < years.length) {
    let j = i;
    while (j + 1 < years.length && (years[j + 1] as number) === (years[j] as number) + 1) j++;
    const from = years[i] as number;
    const to = years[j] as number;
    if (j - i >= 2) parts.push(`${from}-${to}`);
    else for (let k = i; k <= j; k++) parts.push(String(years[k]));
    i = j + 1;
  }
  return parts.join(",");
}

/** The inverse of {@link compactYears}. */
export function expandYears(text: string): number[] {
  const years: number[] = [];
  for (const part of text.split(",")) {
    if (part === "") continue;
    const [from, to] = part.split("-").map(Number) as [number, number | undefined];
    for (let y = from; y <= (to ?? from); y++) years.push(y);
  }
  return years;
}
