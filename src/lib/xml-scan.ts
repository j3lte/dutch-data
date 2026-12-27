/**
 * Minimal, dependency-free cursor-based XML helpers (Rechtspraak feeds, documents and value lists; BWB toestanden).
 *
 * Not a general XML parser: the service's XML is regular (no CDATA in practice, attributes in double quotes), so a
 * cursor-based scan is enough. Every helper walks its input once with a forward-moving cursor (indexOf from the last
 * position, never from the start again; an unclosed element stops the scan instead of rescanning), so parsing a
 * 550 KB search page or a large ruling stays linear. Namespaces differ per element: match on the qualified name the
 * service actually uses (`dcterms:creator`, `rdf:Description`).
 */
import { decode, replaceClosed, type DecodeOptions } from "./xml.ts";

export interface XmlElement {
  /** The open tag's attribute text (`rdfs:label="…" resourceIdentifier="…"`), without `<name` and `>`/`/>`. */
  open: string;
  /** Raw inner XML ("" for a self-closing element). */
  inner: string;
}

const TAG_RE = /<[^>]+>/g;
const WS_RE = /\s+/g;
// the value is optional so that a name without one is consumed at once
const ATTR_RE = /([^\s=/>]+)(?:\s*=\s*"([^"]*)")?/g;

/** Entity names are matched case-insensitively for this service (&AMP; decodes too). */
export const ENTITY_CASE: DecodeOptions = { ignoreCase: true };

/** Value of attribute `name` (qualified, e.g. `psi:type`) in an open tag's attribute text, decoded. */
export function attr(open: string, name: string): string | undefined {
  if (!open.includes(name)) return undefined;
  for (const m of open.matchAll(ATTR_RE)) if (m[1] === name && m[2] !== undefined) return decode(m[2], ENTITY_CASE);
  return undefined;
}

function isNameEnd(code: number): boolean {
  // whitespace, '>' or '/': the tag name ends here (so `<id` does not match `<identifier>`)
  return code === 62 || code === 47 || code === 32 || code === 9 || code === 10 || code === 13;
}

/**
 * Occurrences of `<tag …>inner</tag>` or `<tag …/>`, in document order. Same-name nesting is not tracked (the first
 * closing tag ends the element), which holds for every element this source reads this way.
 */
export function elements(xml: string, tag: string, limit = Number.POSITIVE_INFINITY): XmlElement[] {
  const out: XmlElement[] = [];
  const openNeedle = `<${tag}`;
  const close = `</${tag}>`;
  let pos = 0;
  while (out.length < limit) {
    const start = xml.indexOf(openNeedle, pos);
    if (start < 0) break;
    const nameEnd = start + openNeedle.length;
    if (!isNameEnd(xml.charCodeAt(nameEnd))) {
      pos = nameEnd;
      continue;
    }
    const gt = xml.indexOf(">", nameEnd);
    if (gt < 0) break;
    if (xml.charCodeAt(gt - 1) === 47 /* / */) {
      out.push({ open: xml.slice(nameEnd, gt - 1), inner: "" });
      pos = gt + 1;
      continue;
    }
    const end = xml.indexOf(close, gt + 1);
    if (end < 0) break; // unclosed: stop rather than rescan the rest for every later open tag
    out.push({ open: xml.slice(nameEnd, gt), inner: xml.slice(gt + 1, end) });
    pos = end + close.length;
  }
  return out;
}

export function firstElement(xml: string, tag: string): XmlElement | undefined {
  return elements(xml, tag, 1)[0];
}

/** Inner XML → text on one line: tags dropped, entities decoded, whitespace collapsed. */
export function text(inner: string): string {
  return decode(replaceClosed(inner, ">", TAG_RE, ""), ENTITY_CASE).replace(WS_RE, " ").trim();
}

/** Text of the first `<tag>`, or undefined when absent or empty. */
export function firstText(xml: string, tag: string): string | undefined {
  const e = firstElement(xml, tag);
  if (!e) return undefined;
  return text(e.inner) || undefined;
}

const BLOCK_START = /<(title|para|bridgehead|listitem|row|parablock|paragroup|section|footnote)\b[^>]*>/g;
const BLOCK_END = /<\/(title|para|bridgehead|row|parablock)>/g;
const LIST_START = /<(listitem|footnote)\b[^>]*>/g;
const ENTRY_END = /<\/entry>/g;
const NR_END = /<\/nr>/g;
const LINE_SPLIT = /\r?\n/;
const INLINE_WS = /[ \t\u00a0]+/g;
const BLANK_RUNS = /\n{3,}/g;

function selfClosingToLine(tag: string): string {
  return tag.endsWith("/>") ? "\n" : tag;
}

/** Rechtspraak schema text (a DocBook subset) → plain text with paragraph breaks. A fixed number of linear passes. */
export function plainText(xml: string): string {
  const blocks = replaceClosed(xml, ">", BLOCK_START, selfClosingToLine).replace(BLOCK_END, "\n");
  const cells = replaceClosed(blocks, ">", LIST_START, "\n- ")
    .replace(ENTRY_END, " | ")
    .replace(NR_END, " "); // <title><nr>4</nr>Beslissing → "4 Beslissing"
  const flat = decode(replaceClosed(cells, ">", TAG_RE, ""), ENTITY_CASE);
  const lines = flat.split(LINE_SPLIT);
  for (let i = 0; i < lines.length; i++) lines[i] = (lines[i] as string).replace(INLINE_WS, " ").trim();
  return lines.join("\n").replace(BLANK_RUNS, "\n\n").trim();
}

/**
 * Inner XML of the root element `<name …>…</name>` for the first of `names` that occurs (e.g. the `<uitspraak>` or
 * `<conclusie>` body of a document). Ends at the LAST closing tag, so same-name descendants stay inside.
 * indexOf/lastIndexOf only: no greedy backreference regex that backtracks over the whole document.
 */
export function rootElement(xml: string, names: readonly string[]): { name: string; inner: string } | undefined {
  let best: { name: string; start: number } | undefined;
  for (const name of names) {
    // a handful of names: one forward scan each
    const needle = `<${name}`;
    let pos = 0;
    for (;;) {
      const at = xml.indexOf(needle, pos);
      if (at < 0) break;
      if (isNameEnd(xml.charCodeAt(at + needle.length))) {
        if (!best || at < best.start) best = { name, start: at };
        break;
      }
      pos = at + needle.length;
    }
  }
  if (!best) return undefined;
  const gt = xml.indexOf(">", best.start);
  if (gt < 0 || xml.charCodeAt(gt - 1) === 47) return undefined;
  const end = xml.lastIndexOf(`</${best.name}>`);
  if (end <= gt) return undefined;
  return { name: best.name, inner: xml.slice(gt + 1, end) };
}
