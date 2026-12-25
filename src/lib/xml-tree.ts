/**
 * A small element tree of an XML document, for documents where nesting matters (WMS capabilities), which the cursor
 * helpers of xml-scan.ts do not track. One forward pass. Entities are those of xml.ts: no DTD is read, so no XXE and
 * no entity expansion. Anything that is not a whole well-nested document (truncated, HTML) gives undefined.
 */
import { decode } from "./xml.ts";

export interface XmlNode {
  /** The qualified name, prefix included. */
  name: string;
  /** The open tag's attribute text. */
  open: string;
  children: XmlNode[];
  /** The element's own text (CDATA as it is, entities of other text decoded). */
  text: string;
}

/** Deeper than any real document; keeps a recursive reader of the tree off the stack limit. */
const MAX_DEPTH = 200;
/** A longer tag is not read: no real one comes near. */
const MAX_TAG = 64 * 1024;
const NAME_RE = /^[^\s/>]+/;
/** The value is optional so that a name without one is consumed at once: with it required, a long one is quadratic. */
export const ATTR_RE = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g;

interface Scan {
  xml: string;
  pos: number;
  root: XmlNode | undefined;
  stack: XmlNode[];
}

export function attributes(open: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of open.matchAll(ATTR_RE)) {
    const value = m[2] ?? m[3];
    if (value !== undefined) out.set(m[1] as string, decode(value));
  }
  return out;
}

/** The position after `end`, searched from `from`; -1 when it does not occur. */
function after(xml: string, end: string, from: number): number {
  const at = xml.indexOf(end, from);
  return at < 0 ? -1 : at + end.length;
}

/** The position after a comment or processing instruction that starts at `i`, `i` when none does, -1 if unending. */
function skipped(xml: string, i: number): number {
  if (xml.startsWith("<!--", i)) return after(xml, "-->", i + 4);
  return xml.startsWith("<?", i) ? after(xml, "?>", i + 2) : i;
}

/**
 * The index of the `>` that ends a tag or declaration: not one inside quotes or a DOCTYPE's `[…]`, whose comments may
 * hold either; -1 without one.
 */
function tagEnd(xml: string, from: number): number {
  let quote = "";
  let subset = 0;
  for (let i = from; i < xml.length; i++) {
    const c = xml[i] as string;
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "<") {
      const end = skipped(xml, i);
      if (end < 0) return -1;
      if (end > i) i = end - 1;
    } else if (c === "[") subset++;
    else if (c === "]") subset--;
    else if (c === ">" && subset <= 0) return i;
  }
  return -1;
}

function addText(s: Scan, text: string): void {
  const top = s.stack[s.stack.length - 1];
  if (top) top.text += text;
}

/** A comment, CDATA section, processing instruction or declaration at `at`: the position after it, -1 if unending. */
function special(s: Scan, at: number): number {
  const { xml } = s;
  if (xml.startsWith("<!--", at)) return after(xml, "-->", at + 4);
  if (xml.startsWith("<![CDATA[", at)) {
    const end = after(xml, "]]>", at + 9);
    if (end >= 0) addText(s, xml.slice(at + 9, end - 3));
    return end;
  }
  if (xml.startsWith("<?", at)) return after(xml, "?>", at + 2);
  const gt = tagEnd(xml, at + 2);
  return gt < 0 ? -1 : gt + 1;
}

/** An end tag: it must close the open element. */
function close(s: Scan, at: number): number {
  const gt = s.xml.indexOf(">", at);
  const top = s.stack.pop();
  return gt >= 0 && top && s.xml.slice(at + 2, gt).trim() === top.name ? gt + 1 : -1;
}

function element(s: Scan, at: number): number {
  const gt = tagEnd(s.xml, at + 1);
  if (gt < 0 || gt - at > MAX_TAG) return -1;
  const selfClosing = s.xml[gt - 1] === "/";
  const inner = s.xml.slice(at + 1, selfClosing ? gt - 1 : gt);
  const name = NAME_RE.exec(inner)?.[0];
  if (!name || s.stack.length >= MAX_DEPTH) return -1;
  const node: XmlNode = { name, open: inner.slice(name.length), children: [], text: "" };
  s.stack[s.stack.length - 1]?.children.push(node);
  s.root ??= node;
  if (!selfClosing) s.stack.push(node);
  return gt + 1;
}

function token(s: Scan, at: number): number {
  const next = s.xml[at + 1];
  if (next === "!" || next === "?") return special(s, at);
  return next === "/" ? close(s, at) : element(s, at);
}

/** The root element, once it is closed; what follows it is not read. */
export function parseXml(xml: string): XmlNode | undefined {
  const s: Scan = { xml, pos: 0, root: undefined, stack: [] };
  while (!s.root || s.stack.length) {
    const at = xml.indexOf("<", s.pos);
    if (at < 0) return undefined;
    if (at > s.pos) addText(s, decode(xml.slice(s.pos, at)));
    s.pos = token(s, at);
    if (s.pos < 0) return undefined;
  }
  return s.root;
}
