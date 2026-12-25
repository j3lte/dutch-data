/** Qualified XML names (`prefix:local`), as element names, WFS feature types and WMS layer names use them. */

/** The part after the last prefix; the whole name without one. */
export function localName(name: string): string {
  return name.slice(name.lastIndexOf(":") + 1);
}
