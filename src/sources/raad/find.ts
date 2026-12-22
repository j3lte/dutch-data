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

/** True when every (folded) word occurs in the segment. */
export function hasAll(text: string, words: readonly string[]): boolean {
  const folded = foldAligned(text);
  return words.every((w) => folded.includes(w));
}

/** Seconds as h:mm:ss ("1:02:03"; under an hour "0:07:05"). */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h}:${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}
