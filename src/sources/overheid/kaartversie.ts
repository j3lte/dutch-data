/** Versions of one map: layer names that are alike apart from their years and dates. */

const DATE_PART = /(?<=^|_)(\d{8}|(?:19|20)\d\d|actueel)(?=_|$)/g;
const YEAR_FIRST = /^(19|20)/;

function stem(name: string): string {
  return name.toLowerCase().replace(DATE_PART, "").replace(/_+/g, "_").replace(/^_|_$/g, "");
}

/** Sorts by the year of the data, then by the date of publication (yyyymmdd or ddmmyyyy). */
function when(name: string): string {
  const parts: string[] = name.toLowerCase().match(DATE_PART) ?? [];
  if (parts.includes("actueel")) return "9999";
  const year = parts.findLast((p) => p.length === 4);
  const date = parts.find((p) => p.length === 8) ?? "";
  const ymd = YEAR_FIRST.test(date) ? date : date.slice(4) + date.slice(2, 4) + date.slice(0, 2);
  return `${year ?? ymd.slice(0, 4)}|${ymd}`;
}

export function isNewer(name: string, than: string): boolean {
  return stem(name) === stem(than) && when(name) > when(than);
}
