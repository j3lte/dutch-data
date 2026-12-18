/**
 * The big NDW feeds (planned roadworks 157 MB, travel-time sites 144 MB of XML) are read as a stream: the gzip body
 * (fetched whole, at most 32 MB) is decompressed chunk by chunk and cut into items at a closing tag, so memory holds
 * one item at a time instead of the whole document. Only the CLI-only commands use this (AGENTS.md data etiquette).
 */
import { Effect } from "effect";
import { type SourceUnavailable, UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { BREAKER, SOURCE } from "./feed.ts";

const MAX_GZ = 32 * 1024 * 1024;

/** Text in, whole items out: each item is everything after the previous closing tag up to and including the next. */
export function splitter(closeTag: string, onItem: (xml: string) => void): (text: string) => void {
  let buf = "";
  return (text) => {
    buf += text;
    let from = 0;
    for (let at = buf.indexOf(closeTag, from); at >= 0; at = buf.indexOf(closeTag, from)) {
      onItem(buf.slice(from, at + closeTag.length));
      from = at + closeTag.length;
    }
    buf = buf.slice(from);
  };
}

function isGzip(b: Uint8Array): boolean {
  return b[0] === 0x1f && b[1] === 0x8b;
}

class TooBig extends Error {}

async function pump(bytes: Uint8Array, push: (text: string) => void, maxOut: number, signal: AbortSignal): Promise<void> {
  let raw: ReadableStream<Uint8Array> = new Blob([bytes]).stream();
  if (isGzip(bytes)) raw = raw.pipeThrough(new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>);
  const reader = raw.pipeThrough(new TextDecoderStream() as unknown as TransformStream<Uint8Array, string>).getReader();
  const stop = (): void => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", stop, { once: true });
  let total = 0;
  try {
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      total += r.value.length;
      if (total > maxOut) throw new TooBig();
      push(r.value);
    }
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

export interface StreamSpec {
  url: string;
  closeTag: string;
  /** characters of decompressed text before the read is refused */
  maxOut: number;
}

// opendata.ndw.nu answers 429 with an HTML page after a few big downloads within minutes (seen 2026-12-18)
const TOO_MANY = "opendata.ndw.nu refuses more big downloads for now (429 Too Many Requests): try again in a few minutes and reuse the output you already have";

/** A 429 gets a message that says what to do instead of NDW's HTML page; everything else passes unchanged. */
function tooMany<E>(e: E): E {
  return e instanceof UpstreamError && e.status === 429 ? (new UpstreamError({ source: e.source, status: 429, message: TOO_MANY, reason: e.reason, ...(e.url === undefined ? {} : { url: e.url }) }) as E) : e;
}

export const streamItems = Effect.fn("ndw.streamItems")(function* (spec: StreamSpec, onItem: (xml: string) => void): Effect.fn.Return<void, UpstreamError | SourceUnavailable, Upstream> {
  const bytes = yield* (yield* Upstream)
    .bytes({ source: SOURCE, url: spec.url, maxBytes: MAX_GZ, timeoutMs: 120_000, breakerKey: BREAKER, throttle: { key: BREAKER, perSecond: 2 } })
    .pipe(Effect.mapError(tooMany));
  yield* Effect.tryPromise({
    try: (signal) => pump(bytes, splitter(spec.closeTag, onItem), spec.maxOut, signal),
    catch: (e) =>
      e instanceof TooBig
        ? new UpstreamError({ source: SOURCE, status: 200, message: `NDW feed over ${spec.maxOut} characters unpacked: refused`, url: spec.url, reason: "refused" })
        : // a torn or corrupt stream (a read during NDW's rewrite): counted, like a 5xx
          new UpstreamError({ source: SOURCE, status: 502, message: `NDW feed unreadable: ${(e as Error).message ?? String(e)}`, url: spec.url, reason: "status" }),
  });
});
