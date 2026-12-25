/** Versions of one map: layer names that are alike apart from their years and dates. */

const PART = /(?<=^|_)(\d{8}|(?:19|20)\d\d|actueel)(?=_|$)/g;
const MONTH = "(0[1-9]|1[0-2])";
const DAY = "(0[1-9]|[12]\\d|3[01])";
const YMD = new RegExp(`^((?:19|20)\\d\\d)${MONTH}${DAY}$`);
const DMY = new RegExp(`^${DAY}${MONTH}((?:19|20)\\d\\d)$`);

/** Eight digits as yyyymmdd, read either way round; undefined when they are no date. */
function ymdOf(part: string): string | undefined {
  const [, y, m, d] = YMD.exec(part) ?? [];
  if (y) return `${y}${m}${d}`;
  const [, day, month, year] = DMY.exec(part) ?? [];
  return year && `${year}${month}${day}`;
}

/** A year, a date or "actueel"; any other eight digits are part of the name. */
function isVersionPart(part: string): boolean {
  return part.length !== 8 || ymdOf(part) !== undefined;
}

function stem(name: string): string {
  return name.toLowerCase().replace(PART, (p) => (isVersionPart(p) ? "" : p)).replace(/_+/g, "_").replace(/^_|_$/g, "");
}

interface When {
  /** Sorts by the year of the data, then by the date of publication. */
  key: string;
  year: number;
}

function when(name: string): When {
  const parts: string[] = name.toLowerCase().match(PART) ?? [];
  if (parts.includes("actueel")) return { key: "9999", year: 0 };
  const date = parts.map((p) => (p.length === 8 ? ymdOf(p) : undefined)).find((d) => d !== undefined) ?? "";
  const year = parts.findLast((p) => p.length === 4) ?? date.slice(0, 4);
  return { key: `${year}|${date}`, year: Number(year) };
}

/** A year after `now` names a scenario, not a version: such a name is neither newer nor older. */
export function isNewer(name: string, than: string, now: number): boolean {
  if (stem(name) !== stem(than)) return false;
  const a = when(name);
  const b = when(than);
  return Math.max(a.year, b.year) <= now && a.key > b.key;
}
