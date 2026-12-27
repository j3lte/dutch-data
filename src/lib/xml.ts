/**
 * XML text helpers without an XML parser. Entity decoding uses a fixed table plus numeric references: no DTD, no
 * external or user-defined entities, so no XXE and no entity expansion.
 */

const ENTITIES: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", "\u00a0"],
]);
const ENTITY_RE = /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi;
const AMP = /&/g;
const LT = /</g;
const GT = />/g;

export interface DecodeOptions {
  /** Match named entities case-insensitively (`&AMP;`, `&Nbsp;`): lenient, for sources that emit them. */
  ignoreCase?: boolean;
}

function codePoint(match: string, e: string): string {
  const hex = e[1] === "x" || e[1] === "X";
  const cp = hex ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1));
  return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
}

function exact(match: string, e: string): string {
  return e.charCodeAt(0) === 35 /* # */ ? codePoint(match, e) : (ENTITIES.get(e) ?? match);
}

function folded(match: string, e: string): string {
  return e.charCodeAt(0) === 35 /* # */ ? codePoint(match, e) : (ENTITIES.get(e.toLowerCase()) ?? match);
}

/**
 * Decode character references: &amp; &lt; &gt; &quot; &apos; &nbsp;, decimal (&#233;) and hex (&#x20AC;).
 * Unknown names and out-of-range code points stay as they are.
 */
export function decode(s: string, o: DecodeOptions = {}): string {
  if (!s.includes("&")) return s;
  return s.replace(ENTITY_RE, o.ignoreCase ? folded : exact);
}

/**
 * `xml.replace(re, to)` for a pattern whose every match ends in `end`. What follows the last `end` cannot match and
 * stays as it is.
 */
export function replaceClosed(xml: string, end: string, re: RegExp, to: string | ((match: string) => string)): string {
  const last = xml.lastIndexOf(end);
  if (last < 0) return xml;
  const cut = last + end.length;
  const head = xml.slice(0, cut);
  // both arms are the same call: `replace` has one overload per type of `to`, none for the union
  return (typeof to === "string" ? head.replace(re, to) : head.replace(re, to)) + xml.slice(cut);
}

/** Escape element text for XML (&, <, >); not enough for an attribute value (quotes stay). */
export function escapeXml(s: string): string {
  return s.replace(AMP, "&amp;").replace(LT, "&lt;").replace(GT, "&gt;");
}
