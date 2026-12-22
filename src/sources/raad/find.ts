/** Finding words in a transcript segment (texts: src/lib/passages.ts). */
import { foldAligned } from "../../lib/passages.ts";

const SPACES = /\s+/g;

const SEGMENT_CHARS = 300;

/** Where the window of about `SEGMENT_CHARS` around a word's first match (or the start of the text) stands. */
function windowAt(text: string, folded: string, word: string): [number, number] {
  const at = folded.indexOf(word);
  const start = Math.max(0, Math.min(at < 0 ? 0 : at - SEGMENT_CHARS / 2, text.length - SEGMENT_CHARS));
  return [start, start + SEGMENT_CHARS];
}

/** That part of the text, whitespace collapsed, "…" where it is cut. */
function cut(text: string, [start, end]: [number, number]): string {
  const raw = text.slice(start, end).replace(SPACES, " ").trim();
  return `${start > 0 ? "…" : ""}${raw}${end < text.length ? "…" : ""}`;
}

/** About `SEGMENT_CHARS` around the first word's match in a segment (or the start of it), whitespace collapsed. */
export function segmentWindow(text: string, first: string): string {
  return cut(text, windowAt(text, foldAligned(text), first));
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

/**
 * The segments that hold any telling word, those whose words say most first: rarity summed over the words held, so
 * several words beat one somewhat rarer one. Ties: the most words, then as spoken.
 */
export function anyWordMoments<S extends Spoken>(segments: readonly S[], words: readonly string[]): Moment<S>[] {
  const all = held(segments, words);
  const n = counts(all);
  const kept = new Set(telling(words, n, segments.length));
  const rarity = (w: string) => Math.log((segments.length + 1) / (n.get(w) ?? 1));
  return segments
    .map((g, i) => {
      const found = rarestFirst((all[i] ?? []).filter((w) => kept.has(w)), n);
      return { first: g, text: g.t, words: found, score: found.reduce((sum, w) => sum + rarity(w), 0) };
    })
    .filter((m) => m.words.length > 0)
    .sort((a, b) => b.score - a.score || b.words.length - a.words.length)
    .map(({ score: _, ...m }) => m);
}

/**
 * A window around the rarest word, and one for the next rarest word it does not show; one window over both when they
 * would overlap.
 */
export function excerpt(text: string, words: readonly string[]): string {
  const [rarest = "", ...rest] = words;
  const folded = foldAligned(text);
  const first = windowAt(text, folded, rarest);
  const shown = folded.slice(...first);
  const other = rest.find((w) => !shown.includes(w) && folded.includes(w));
  if (other === undefined) return cut(text, first);
  const second = windowAt(text, folded, other);
  const [a, b] = second[0] < first[0] ? [second, first] : [first, second];
  return b[0] <= a[1] ? cut(text, [a[0], b[1]]) : `${cut(text, a)} ${cut(text, b)}`;
}

/** Seconds as h:mm:ss ("1:02:03"; under an hour "0:07:05"). */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h}:${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}
