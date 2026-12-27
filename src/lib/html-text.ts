/**
 * HTML fragments → readable text, without a parser: the register-style `<div><p>…</p><ul><li>…</li></ul></div>`.
 * Builds on xmlToText (block ends and <br> become lines, tags dropped, entities decoded); adds the HTML block
 * containers it does not know, and list items get a "- " bullet or, in an <ol>, their number. A `<` that starts no HTML
 * tag is text ("score <50"), and stays.
 */
import { replaceClosed } from "./xml.ts";
import { xmlToText } from "./xml-text.ts";

/** Zero-width characters that editors leave in text. */
export const ZERO_WIDTH = /[\u200b\u200c\u200d\ufeff]/g;
const NAMES = "a|abbr|b|blockquote|br|code|dd|div|dl|dt|em|figure|font|h[1-6]|hr|i|img|li|ol|p|pre|s|section|small|span|strike|strong|sub|sup|table|tbody|td|tfoot|th|thead|tr|u|ul";
const NOT_A_TAG = new RegExp(`<(?!/?(?:${NAMES})(?:\\s[^<>]*)?/?>)`, "gi");
const COMMENT = /<!--[\s\S]*?-->/g;
const CONTAINER_END = /<\/(?:div|ul|ol|section|blockquote|table|tr)>/gi;
const LIST_TAG = /<(\/?)(ol|ul|li)(\s[^<>]*)?>/gi;
const START = /\sstart\s*=\s*["']?(\d+)/i;

/** Puts "- " or "1. " at the start of each list item, per (nested) list. */
function markItems(html: string): string {
  /** The next number of each open list; undefined for a bulleted one. */
  const open: (number | undefined)[] = [];
  return html.replace(LIST_TAG, (tag: string, end: string, name: string, attributes?: string) => {
    const kind = name.toLowerCase();
    if (kind === "li") {
      if (end) return tag;
      const n = open.at(-1);
      if (n === undefined) return "<li>- ";
      open[open.length - 1] = n + 1;
      return `<li>${n}. `;
    }
    if (end) {
      open.pop();
      return tag;
    }
    const nested = open.length > 0;
    open.push(kind === "ol" ? Number(START.exec(attributes ?? "")?.[1] ?? 1) : undefined);
    return nested ? `<br>${tag}` : tag; // a nested list starts on its own line
  });
}

export function htmlToText(html: string): string {
  const clean = replaceClosed(html.replace(ZERO_WIDTH, ""), "-->", COMMENT, "").replace(NOT_A_TAG, "&lt;");
  return xmlToText(markItems(clean).replace(CONTAINER_END, "</p>"));
}
