/**
 * Did the register find the search words, or something that looks like them? Upstream matches stemmed words with AND
 * ("parkeren" finds "parkeer"), but when no record has them all it silently falls back to fuzzy matching: probed
 * 2026-12-21, "risicoprofilering" gives 64 records, 48 of the Douane, and none holds the word; "chatbot qqqzzz" gives
 * every chatbot. Nothing in the answer tells the two apart, so the returned records are checked here. In 44 probed
 * queries nearly all records of a real match pass this check and none of a fallback, hence the "half" below.
 */
import { words } from "../../lib/prefix-pick.ts";

const TAGS = /<[^>]*>/g;
const DOUBLED = /([a-z])\1+/g;

/** Normalised words without the Dutch spelling changes between forms: parkeren/parkeer, huizen/huis, brieven/brief. */
function fold(normalised: string): string {
  return normalised.replace(DOUBLED, "$1").replace(/z/g, "s").replace(/v/g, "f");
}

export interface Needle {
  text: string;
  /** Looked for in the folded text, also inside a compound; else as the start of a word as written ("Woo", "AI"). */
  folded: boolean;
}

/** What to look for per search word; words of one or two letters only count when there is nothing longer ("AI"). */
export function needles(zoek: string): Needle[] {
  const all = words(zoek).split(" ").filter((w) => w !== "");
  const long = all.filter((w) => w.length >= 3);
  return (long.length ? long : all).map((w) => {
    if (w.length <= 3) return { text: ` ${w}`, folded: false };
    const f = fold(w);
    // the start that a word's other forms share
    const start = f.slice(0, Math.max(3, f.length - (f.length >= 8 ? 3 : 2)));
    return { text: start.length > 3 ? start : ` ${start}`, folded: true };
  });
}

/** Every text value of a record, without its field names. */
function texts(v: unknown): string[] {
  if (typeof v === "string") return [v];
  return v !== null && typeof v === "object" ? Object.values(v).flatMap(texts) : [];
}

/** True when fewer than half of the returned full records hold every search word: the answer is a fuzzy fallback. */
export function isFuzzy(zoek: string | undefined, records: readonly unknown[]): boolean {
  const need = zoek === undefined ? [] : needles(zoek);
  if (!need.length || !records.length) return false;
  let hits = 0;
  for (const r of records) {
    const plain = ` ${words(texts(r).join(" ").replace(TAGS, " "))}`;
    const folded = fold(plain);
    if (need.every((n) => (n.folded ? folded : plain).includes(n.text))) hits++;
  }
  return hits * 2 < records.length;
}
