/**
 * Keeping a secret (an API key) out of what `Upstream` gives back: `redact` for text, `byteMask` for a body passed on
 * in chunks. Both know the same spellings of it.
 */

/** Below this a secret is not replaced: that would mangle ordinary text. */
const MIN_SECRET = 8;

/** The ways an echo may spell the secret: as it is, URL-encoded, and escaped in JSON (with or without `\/`). Longest first. */
function spellings(secret: string): string[] {
  const escaped = JSON.stringify(secret).slice(1, -1);
  const all = [escaped.replaceAll("/", "\\/"), secret.replaceAll("/", "\\/"), escaped, encodeURIComponent(secret), secret];
  return [...new Set(all)].sort((a, b) => b.length - a.length);
}

export function redact(text: string, secret: string | undefined): string {
  if (secret === undefined || secret.length < MIN_SECRET) return text;
  let out = text;
  for (const s of spellings(secret)) out = out.replaceAll(s, "***");
  return out;
}

/** `redact` for a text that may have been cut: the start of the secret left at its end goes too. */
export function redactCut(text: string, secret: string | undefined): string {
  const out = redact(text, secret);
  if (secret === undefined || secret.length < MIN_SECRET) return out;
  let cut = 0;
  for (const s of spellings(secret)) {
    let n = Math.min(s.length - 1, out.length);
    while (n > cut && !out.endsWith(s.slice(0, n))) n--;
    cut = Math.max(cut, n);
  }
  return out.slice(0, out.length - cut);
}

const STAR = 0x2a;

/** A stretch of a buffer that spells the secret. */
type Span = readonly [from: number, to: number];

/** Every occurrence of every spelling, overlapping ones too. */
function occurrences(data: Buffer, needles: readonly Buffer[]): Span[] {
  const found: Span[] = [];
  for (const needle of needles) {
    for (let at = data.indexOf(needle); at >= 0; at = data.indexOf(needle, at + 1)) found.push([at, at + needle.length]);
  }
  return found;
}

/** Where the longest end of `data` that a spelling could go on from starts; `data.length` when there is none. */
function openEnd(data: Buffer, needles: readonly Buffer[], longest: number): number {
  for (let n = Math.min(longest - 1, data.length); n > 0; n--) {
    const at = data.length - n;
    if (needles.some((needle) => needle.length > n && needle[0] === data[at] && needle.compare(data, at, data.length, 0, n) === 0)) return at;
  }
  return data.length;
}

/** `data` up to `end` with the spans as `*`; `data` itself is written to only when it is `owned`. */
function masked(data: Buffer, end: number, spans: readonly Span[], owned: boolean): Buffer {
  const head = data.subarray(0, end);
  if (!spans.some(([from]) => from < end)) return head;
  const out = owned ? head : Buffer.from(head);
  for (const [from, to] of spans) out.fill(STAR, Math.min(from, end), Math.min(to, end));
  return out;
}

export interface ByteMask {
  /** What can be given out now that `chunk` arrived: `chunk` itself when nothing in it had to be changed or held. */
  push(chunk: Uint8Array): Uint8Array;
  /** The body is complete: what was still held. */
  end(): Uint8Array;
}

/**
 * Overwrites every spelling of `secret` in a body with as many `*` as it has bytes, so the size stays and a JSON or XML
 * document stays well formed. Only an end that a spelling could go on from is held back, at most the longest spelling
 * less one byte. Undefined when there is nothing to mask.
 */
export function byteMask(secret: string | undefined): ByteMask | undefined {
  if (secret === undefined || secret.length < MIN_SECRET) return undefined;
  const needles = spellings(secret).map((s) => Buffer.from(s, "utf8"));
  const longest = Math.max(...needles.map((n) => n.length));
  // unmasked, to be searched again with what follows; its first `covered` bytes belong to an occurrence that began
  // before it, which that search can no longer see
  let held = Buffer.alloc(0);
  let covered = 0;

  function found(data: Buffer): Span[] {
    const spans = occurrences(data, needles);
    if (covered > 0) spans.push([0, covered]);
    return spans;
  }

  return {
    push(chunk) {
      const joined = held.length > 0;
      const data = joined ? Buffer.concat([held, chunk]) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      const spans = found(data);
      const keep = openEnd(data, needles, longest);
      if (!joined && spans.length === 0 && keep === data.length) return chunk;
      const reach = spans.reduce((max, [from, to]) => (from < keep ? Math.max(max, to) : max), covered);
      covered = Math.max(0, reach - keep);
      // a copy, taken before masking: the source may use its buffer again
      held = Buffer.from(data.subarray(keep));
      return masked(data, keep, spans, joined);
    },
    end() {
      const rest = masked(held, held.length, found(held), true);
      held = Buffer.alloc(0);
      covered = 0;
      return rest;
    },
  };
}
