/** Finding words in a long text: case and diacritics ignored, positions that map back to the original text. */

const DIACRITICS = /[\u0300-\u036f]/g;
const SPACES = /\s+/g;
const NOT_WORD = /[^\p{L}\p{N}]+/u;

/** Words of a text query, folded, without duplicates; quotes and punctuation separate words (none left: an empty list). */
export function queryWords(zoek: string): string[] {
  return [...new Set(foldAligned(zoek.normalize("NFC")).split(NOT_WORD).filter((w) => w !== ""))];
}

/**
 * Lower case and no diacritics, one character out for every character in, so an index in the result is an index in
 * the original (`norm` collapses spaces and drops marks: its indexes do not map back). Expects composed (NFC) text,
 * so normalise before storing.
 */
export function foldAligned(s: string): string {
  const out: string[] = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s.charAt(i);
    const f = ch.toLowerCase().normalize("NFD").replace(DIACRITICS, "");
    out.push(f.length === 1 ? f : f.charAt(0) || ch);
  }
  return out.join("");
}

export interface Passage {
  /** Start of the window in the original text: pass it back as `offset` to read there. */
  offset: number;
  fragment: string;
}

export interface Passages {
  passages: Passage[];
  more: boolean;
  /** Every word occurs in the text, but no passage holds them all close together. */
  scattered: boolean;
}

/** The window (chars) in which all words must occur for a passage, and how far ahead of the match it starts. */
const PASSAGE = 400;
const LEAD = 200;

function together(folded: string, words: readonly string[], pos: number): boolean {
  // search only the window: an indexOf over the whole text would scan to its end for every occurrence
  const near = folded.slice(Math.max(0, pos - PASSAGE / 2), pos + PASSAGE / 2);
  return words.every((w) => near.includes(w));
}

function windowAt(text: string, pos: number): Passage {
  const offset = Math.max(0, pos - LEAD);
  const raw = text.slice(offset, offset + PASSAGE).replace(SPACES, " ").trim();
  return { offset, fragment: `${offset > 0 ? "…" : ""}${raw}${offset + PASSAGE < text.length ? "…" : ""}` };
}

/**
 * Passages in which every word occurs within `PASSAGE` characters, at most `max`, in text order; a passage starts
 * `LEAD` characters before its first match and the next one starts after this one ends. One pass over the occurrences
 * of the first word, each checked against the others inside its own window: O(text + occurrences × words × window).
 */
export function findPassages(text: string, words: readonly string[], max: number): Passages {
  const first = words[0];
  if (first === undefined) return { passages: [], more: false, scattered: false };
  const folded = foldAligned(text);
  const passages: Passage[] = [];
  let seenAny = false;
  let from = 0;
  let next = 0;
  for (let at = folded.indexOf(first, from); at >= 0; at = folded.indexOf(first, from)) {
    from = at + first.length;
    seenAny = true;
    if (at < next || !together(folded, words, at)) continue;
    if (passages.length === max) return { passages, more: true, scattered: false };
    const p = windowAt(text, at);
    passages.push(p);
    next = p.offset + PASSAGE;
  }
  const everywhere = words.every((w) => folded.includes(w));
  return { passages, more: false, scattered: passages.length === 0 && seenAny && everywhere && words.length > 1 };
}
