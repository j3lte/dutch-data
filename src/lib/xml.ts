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

/** `xml` up to and including the last `end`, "" without one: every match of a pattern that ends in `end` is in it. */
export function closedPart(xml: string, end: string): string {
  const last = xml.lastIndexOf(end);
  return last < 0 ? "" : xml.slice(0, last + end.length);
}

/**
 * `xml.replace(re, to)` for a pattern whose every match ends in `end`. What follows the last `end` cannot match and
 * stays as it is.
 */
export function replaceClosed(xml: string, end: string, re: RegExp, to: string | ((match: string) => string)): string {
  const head = closedPart(xml, end);
  if (!head) return xml;
  // both arms are the same call: `replace` has one overload per type of `to`, none for the union
  return (typeof to === "string" ? head.replace(re, to) : head.replace(re, to)) + xml.slice(head.length);
}

export interface ClosedElement {
  /** Where it starts in the document. */
  at: number;
  /** The whole element, tags included. */
  outer: string;
  /** What stands between the name and the `>` (or `/>`) of the open tag. */
  attrs: string;
  inner: string;
}

/** A kind of element to scan for. Both patterns are global; their `lastIndex` is set before every use. */
export interface ElementPattern {
  /** The open tag up to its attributes: `/<row(?=[\s>])/g`. */
  start: RegExp;
  close: RegExp;
  /** `<name …/>` is an element without content. Otherwise its `>` opens an element like any other. */
  selfClosing?: boolean;
}

function execFrom(re: RegExp, s: string, from: number): RegExpExecArray | null {
  re.lastIndex = from;
  return re.exec(s);
}

/**
 * The elements that `<name[^>]*>[\s\S]*?</name>` matches, in document order and in one pass: the search for a `>` or a
 * closing tag never covers the same text twice. An element ends at the first closing tag (no nesting), and an open tag
 * that is never closed is skipped.
 */
export function* closedElements(xml: string, p: ElementPattern): Generator<ClosedElement, void, undefined> {
  let pos = 0;
  let gt = -1;
  let closes = true;
  for (;;) {
    const at = execFrom(p.start, xml, pos)?.index;
    if (at === undefined) return;
    const from = p.start.lastIndex;
    if (gt < from) gt = xml.indexOf(">", from);
    if (gt < 0) return;
    if (p.selfClosing && gt > from && xml.charCodeAt(gt - 1) === 47 /* / */) {
      pos = gt + 1;
      yield { at, outer: xml.slice(at, pos), attrs: xml.slice(from, gt - 1), inner: "" };
      continue;
    }
    const close = closes ? execFrom(p.close, xml, gt + 1) : null;
    if (close) {
      pos = p.close.lastIndex;
      yield { at, outer: xml.slice(at, pos), attrs: xml.slice(from, gt), inner: xml.slice(gt + 1, close.index) };
    } else {
      // no closing tag after this one, so none after a later one either: only empty elements can follow
      if (!p.selfClosing) return;
      closes = false;
      pos = from;
    }
  }
}

/** `xml` with each of its `closedElements` replaced. */
export function replaceElements(xml: string, p: ElementPattern, to: (e: ClosedElement) => string): string {
  const parts: string[] = [];
  let pos = 0;
  for (const e of closedElements(xml, p)) {
    parts.push(xml.slice(pos, e.at), to(e));
    pos = e.at + e.outer.length;
  }
  if (!pos) return xml;
  parts.push(xml.slice(pos));
  return parts.join("");
}

/** Escape element text for XML (&, <, >); not enough for an attribute value (quotes stay). */
export function escapeXml(s: string): string {
  return s.replace(AMP, "&amp;").replace(LT, "&lt;").replace(GT, "&gt;");
}
