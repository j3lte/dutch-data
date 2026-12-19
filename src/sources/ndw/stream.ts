/**
 * The big NDW feeds (planned roadworks 157 MB, travel-time sites 144 MB of XML) are read as a stream: the gzip body
 * (fetched whole, at most 32 MB) is decompressed chunk by chunk and cut into items at a closing tag, so memory holds
 * one item at a time instead of the whole document. Only the CLI-only commands use this (AGENTS.md data etiquette).
 */
import { Data, Effect } from "effect";
import { type SourceUnavailable, UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { BREAKER, SOURCE } from "./feed.ts";

const MAX_GZ = 32 * 1024 * 1024;

/**
 * Characters one item may span before the feed counts as changed. The largest real item in the fixtures is 9.7 KB
 * (a situation), so 4 MB is a margin of over 400 times; without it a feed that lacks the close tag buffers whole.
 */
export const ITEM_MAX = 4 * 1024 * 1024;

/** No close tag within `ITEM_MAX` characters: the feed's tags changed, or this is not the feed. */
class ItemTooLong extends Error {}

/** Text in, whole items out: each item is everything after the previous closing tag up to and including the next. */
export function splitter(closeTag: string, onItem: (xml: string) => void, itemMax = ITEM_MAX): (text: string) => void {
  let buf = "";
  return (text) => {
    // a close tag cut by the chunk boundary starts inside the old text: search from there, not from 0
    let from = 0;
    let search = Math.max(0, buf.length - closeTag.length + 1);
    buf += text;
    for (let at = buf.indexOf(closeTag, search); at >= 0; at = buf.indexOf(closeTag, search)) {
      onItem(buf.slice(from, at + closeTag.length));
      from = at + closeTag.length;
      search = from;
    }
    buf = from === 0 ? buf : buf.slice(from);
    if (buf.length > itemMax) throw new ItemTooLong();
  };
}

function isGzip(b: Uint8Array): boolean {
  return b[0] === 0x1f && b[1] === 0x8b;
}

class TooBig extends Error {}

/** A throw inside onItem: our parser, not NDW; it becomes a defect instead of a counted upstream failure. */
class ItemFailed extends Data.TaggedError("NdwItemFailed")<{ cause: unknown }> {}

const TAIL = 256;

async function pump(bytes: Uint8Array, push: (text: string) => void, maxOut: number, signal: AbortSignal): Promise<void> {
  // the one buffer enqueued as it is: a Blob would copy it
  let raw: ReadableStream<Uint8Array> = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  if (isGzip(bytes)) raw = raw.pipeThrough(new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>);
  const reader = raw.pipeThrough(new TextDecoderStream() as unknown as TransformStream<Uint8Array, string>).getReader();
  const stop = (): void => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", stop, { once: true });
  let total = 0;
  let done = false;
  try {
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      total += r.value.length;
      if (total > maxOut) throw new TooBig();
      push(r.value);
    }
    done = true;
  } finally {
    signal.removeEventListener("abort", stop);
    // a refused or failed read releases the decompressor now, not at the next GC
    if (!done) stop();
  }
}

export interface StreamSpec {
  url: string;
  closeTag: string;
  /** the document's own closing tag: a body that ends without it was cut off */
  endTag: string;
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
  let items = 0;
  let tail = "";
  const split = splitter(spec.closeTag, (xml) => {
    items++;
    try {
      onItem(xml);
    } catch (cause) {
      throw new ItemFailed({ cause });
    }
  });
  const push = (text: string): void => {
    tail = (tail + text.slice(-TAIL)).slice(-TAIL);
    split(text);
  };
  yield* Effect.tryPromise({ try: (signal) => pump(bytes, push, spec.maxOut, signal), catch: (e) => readError(e, spec) }).pipe(
    Effect.catchIf(
      (e): e is ItemFailed => e instanceof ItemFailed,
      (e) => Effect.die(e.cause),
    ),
  );
  // a 200 that is no feed (a maintenance page, a renamed tag) or a plain body cut short: fail, never cache it as empty
  if (items === 0) return yield* unreadable(spec, `NDW feed without a single ${spec.closeTag}: format changed or not a feed`);
  if (!tail.includes(spec.endTag)) return yield* unreadable(spec, `NDW feed cut off before ${spec.endTag}`);
});

function unreadable(spec: StreamSpec, message: string): UpstreamError {
  // counted, like a 5xx: a torn read during NDW's rewrite of the file looks the same
  return new UpstreamError({ source: SOURCE, status: 502, message, url: spec.url, reason: "status" });
}

function readError(e: unknown, spec: StreamSpec): UpstreamError | ItemFailed {
  if (e instanceof ItemFailed) return e;
  if (e instanceof ItemTooLong) return unreadable(spec, `NDW feed: no ${spec.closeTag} within ${ITEM_MAX} characters: format changed`);
  if (e instanceof TooBig) return new UpstreamError({ source: SOURCE, status: 200, message: `NDW feed over ${spec.maxOut} characters unpacked: refused`, url: spec.url, reason: "refused" });
  return unreadable(spec, `NDW feed unreadable: ${e instanceof Error ? e.message : String(e)}`);
}
