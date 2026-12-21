/**
 * HTML fragments → readable text, without a parser: the register-style `<div><p>…</p><ul><li>…</li></ul></div>`.
 * Builds on xmlToText (block ends and <br> become lines, tags dropped, entities decoded); adds the HTML block
 * containers it does not know, and list items get a "- " bullet.
 */
import { xmlToText } from "./xml-text.ts";

const CONTAINER_END = /<\/(?:div|ul|ol|section|blockquote|table|tr)>/gi;
const LIST_ITEM = /<li(?:\s[^>]*)?>/gi;
const ZERO_WIDTH = /[\u200b\u200c\u200d\ufeff]/g;

export function htmlToText(html: string): string {
  return xmlToText(html.replace(ZERO_WIDTH, "").replace(LIST_ITEM, "<li>- ").replace(CONTAINER_END, "</p>"));
}
