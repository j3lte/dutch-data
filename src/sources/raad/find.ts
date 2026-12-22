/** Finding words in a transcript segment (texts: src/lib/passages.ts). */
import { foldAligned } from "../../lib/passages.ts";

const SPACES = /\s+/g;

const SEGMENT_CHARS = 300;

/** About `SEGMENT_CHARS` around the first word's match in a segment (or the start of it), whitespace collapsed. */
export function segmentWindow(text: string, first: string): string {
  const at = foldAligned(text).indexOf(first);
  const start = Math.max(0, Math.min(at < 0 ? 0 : at - SEGMENT_CHARS / 2, text.length - SEGMENT_CHARS));
  const raw = text.slice(start, start + SEGMENT_CHARS).replace(SPACES, " ").trim();
  return `${start > 0 ? "…" : ""}${raw}${start + SEGMENT_CHARS < text.length ? "…" : ""}`;
}

/** A moment may run over this many segments of one recording: a sentence is often cut between two. */
const NEIGHBOURS = 3;
/** In fewer segments than this, how often a word occurs says nothing about how telling it is. */
const COUNTED_FROM = 10;

interface Spoken {
  opname: string;
  t: string;
}

export interface Moment<S extends Spoken> {
  first: S;
  /** The text of the segments the moment runs over. */
  text: string;
  /** The words it holds, rarest first. */
  words: string[];
}

/** Which of the words each segment holds. */
function held(segments: readonly Spoken[], words: readonly string[]): string[][] {
  return segments.map((g) => {
    const folded = foldAligned(g.t);
    return words.filter((w) => folded.includes(w));
  });
}

/** In how many segments each word occurs: the fewer, the more it says. */
function counts(holds: readonly string[][]): Map<string, number> {
  const out = new Map<string, number>();
  for (const words of holds) for (const w of words) out.set(w, (out.get(w) ?? 0) + 1);
  return out;
}

function rarestFirst(words: readonly string[], n: ReadonlyMap<string, number>): string[] {
  return [...words].sort((a, b) => (n.get(a) ?? 0) - (n.get(b) ?? 0));
}

/** The words that occur, without those in most segments ("de"); when that leaves none, all of them. */
function telling(words: readonly string[], n: ReadonlyMap<string, number>, segments: number): readonly string[] {
  if (segments < COUNTED_FROM) return words;
  const out = words.filter((w) => n.has(w) && (n.get(w) as number) * 2 <= segments);
  return out.length > 0 ? out : words;
}

/** The last segment of the shortest run from `i` in one recording that holds all `n` words; -1 when there is none. */
function runEnd(segments: readonly Spoken[], holds: readonly string[][], i: number, n: number): number {
  const found = new Set<string>();
  for (let k = i; k < i + NEIGHBOURS && segments[k]?.opname === segments[i]?.opname; k++) {
    for (const w of holds[k] ?? []) found.add(w);
    if (found.size === n) return k;
  }
  return -1;
}

/** True when the run i..end needs segment i: it holds a word that no later segment of the run has. */
function needsFirst(holds: readonly string[][], i: number, end: number): boolean {
  const later = new Set(holds.slice(i + 1, end + 1).flat());
  return i === end || (holds[i] ?? []).some((w) => !later.has(w));
}

/** The moments that hold every word, in one segment or in a few neighbouring ones, without overlap. */
export function allWordMoments<S extends Spoken>(segments: readonly S[], words: readonly string[]): Moment<S>[] {
  const holds = held(segments, words);
  const ranked = rarestFirst(words, counts(holds));
  const out: Moment<S>[] = [];
  for (let i = 0; i < segments.length; i++) {
    const end = runEnd(segments, holds, i, words.length);
    if (end < 0 || !needsFirst(holds, i, end)) continue;
    out.push({ first: segments[i] as S, text: segments.slice(i, end + 1).map((g) => g.t).join(" "), words: ranked });
    i = end;
  }
  return out;
}

/** The segments that hold any telling word: the rarest word first, then those with most words. */
export function anyWordMoments<S extends Spoken>(segments: readonly S[], words: readonly string[]): Moment<S>[] {
  const all = held(segments, words);
  const n = counts(all);
  const kept = new Set(telling(words, n, segments.length));
  const moments = segments.map((g, i) => ({ first: g, text: g.t, words: rarestFirst((all[i] ?? []).filter((w) => kept.has(w)), n) }));
  const rarity = (m: Moment<S>) => n.get(m.words[0] ?? "") ?? 0;
  return moments.filter((m) => m.words.length > 0).sort((a, b) => rarity(a) - rarity(b) || b.words.length - a.words.length);
}

/** A window around the rarest word, and a second one for the next rarest word that the first does not show. */
export function excerpt(text: string, words: readonly string[]): string {
  const [rarest = "", ...rest] = words;
  const first = segmentWindow(text, rarest);
  const shown = foldAligned(first);
  const folded = foldAligned(text);
  const other = rest.find((w) => !shown.includes(w) && folded.includes(w));
  if (other === undefined) return first;
  const second = segmentWindow(text, other);
  return folded.indexOf(other) < folded.indexOf(rarest) ? `${second} ${first}` : `${first} ${second}`;
}

/** Seconds as h:mm:ss ("1:02:03"; under an hour "0:07:05"). */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h}:${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}
