/** Politie-specific string helpers (no I/O). Shared name, OData and number helpers live in src/lib/. */

import { replaceClosed } from "../../lib/xml.ts";

const SPACES = /\s+/g;
const TAGS = /<[^>]+>/g;
const NBSP = /&nbsp;/g;
const AMP = /&amp;/g;

/** Dimension keys are space-padded to a fixed width: RegioS/Plaatsen/categories 6, WijkenEnBuurten 10. */
export function pad(geoKey: string, code: string): string {
  return code.padEnd(geoKey === "WijkenEnBuurten" ? 10 : 6);
}

/** HTML → plain text (api.politie.nl content blocks and opening hours). */
export function strip(h?: string | null): string | null {
  if (!h) return null;
  return replaceClosed(h, ">", TAGS, " ").replace(NBSP, " ").replace(AMP, "&").replace(SPACES, " ").trim();
}

// a run of white space is tried from its first line break only
const SECTION_SPLIT = /(?<!\n[^\S\n]*)\n\s*(?=\d\.\s+[A-Z][A-Z ]+\n)/;

/** A table's description, cut before each numbered heading ("2. DEFINITIES"). */
export function splitSections(text: string): string[] {
  return text.split(SECTION_SPLIT);
}

/** Shorten long texts with an ellipsis. */
export function cut(x: string | null | undefined, n = 280): string | null {
  if (!x) return null;
  return x.length > n ? `${x.slice(0, n - 1)}…` : x;
}
