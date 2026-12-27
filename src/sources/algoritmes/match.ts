/**
 * Did the register find the search words, or something that looks like them? Upstream matches stemmed words with AND
 * ("parkeren" finds "parkeer", "veiligheid" finds "veilig"), but when no record has them all it silently falls back to
 * fuzzy matching: probed 2026-12-21, "risicoprofilering" gives 64 records, 48 of the Douane, and none holds the word.
 * Nothing in the answer tells the two apart, so the first records are checked here, in two steps: a record that holds
 * every word as typed proves a real match; else at least half must hold the words' stems. Our stems are an approximation
 * of upstream's, so a rare word can be judged wrongly ("SyRI" passes on "Syrië"): the skill says to read the rows.
 */
import { words } from "../../lib/prefix-pick.ts";
import { replaceClosed } from "../../lib/xml.ts";

const TAGS = /<[^>]*>/g;
const DOUBLED = /([a-z])\1+/g;
/** Dutch endings, each before the shorter ones it ends in: at most one of each list comes off, and MIN_STEM letters stay. */
const INFLECTIONS = ["heden", "heid", "ingen", "ing", "ende", "end", "eren", "en", "er", "e", "s", "t"] as const;
const DERIVATIONS = ["lijk", "baar", "ig"] as const;
const MIN_STEM = 4;
/** Plurals and verbs keep a three-letter stem ("bomen", "wonen"); with the other endings that is another word ("meting" is not "met"). */
const SHORT_STEM: ReadonlySet<string> = new Set(["en", "e"]);

function without(w: string, endings: readonly string[]): string {
  const end = endings.find((e) => w.endsWith(e) && w.length - e.length >= (SHORT_STEM.has(e) ? MIN_STEM - 1 : MIN_STEM));
  return end === undefined ? w : w.slice(0, -end.length);
}

/** Without the spelling changes between a word's forms: parkeren/parkeer, huizen/huis, brieven/brief. */
function fold(normalised: string): string {
  return normalised.replace(DOUBLED, "$1").replace(/z/g, "s").replace(/v/g, "f");
}

interface Needle {
  /** The word as typed (normalised). */
  word: string;
  /** Its stem, looked for in the folded text; a short one only at the start of a word. undefined: only as typed. */
  stem?: string;
}

/** What to look for per search word; one letter only counts when there is nothing longer ("auto's"). */
function needles(zoek: string): Needle[] {
  const all = words(zoek).split(" ").filter((w) => w !== "");
  const long = all.filter((w) => w.length >= 2);
  return (long.length ? long : all).map((word) => {
    if (word.length <= 3) return { word };
    const stem = fold(without(without(word, INFLECTIONS), DERIVATIONS));
    return { word, stem: stem.length < MIN_STEM ? ` ${stem}` : stem };
  });
}

/** Every text value of a record, without its field names. */
function texts(v: unknown): string[] {
  if (typeof v === "string") return [v];
  return v !== null && typeof v === "object" ? Object.values(v).flatMap(texts) : [];
}

/** True when the records are a fuzzy fallback: none holds every search word as typed, and fewer than half their stems. */
export function isFuzzy(zoek: string | undefined, records: readonly unknown[]): boolean {
  const need = zoek === undefined ? [] : needles(zoek);
  if (!need.length || !records.length) return false;
  let hits = 0;
  for (const r of records) {
    const plain = ` ${words(replaceClosed(texts(r).join(" "), ">", TAGS, " "))} `;
    if (need.every((n) => plain.includes(` ${n.word} `))) return false;
    const folded = fold(plain);
    if (need.every((n) => (n.stem === undefined ? plain.includes(` ${n.word}`) : folded.includes(n.stem)))) hits++;
  }
  return hits * 2 < records.length;
}
