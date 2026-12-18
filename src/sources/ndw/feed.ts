/**
 * NDW open data feeds (opendata.ndw.nu): DATEX II v3 as `.xml.gz`, served as application/xml without
 * Content-Encoding, so the bytes are gunzipped here, with a cap on both sides (actueel_beeld is ~200 KB gzipped,
 * 2.5 MB of XML; the bridge planning ~120 KB, 3.6 MB). Refreshed every minute; callers cache their parsed rows.
 */
import { gunzipSync } from "node:zlib";
import { Effect } from "effect";
import { type SourceUnavailable, UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";

export const NDW = "https://opendata.ndw.nu";
export const SOURCE = "ndw";
export const BREAKER = "ndw";
/** The DATEX II situation feeds (ndw_raw); feedXml also reads the matrix signs. */
export const FEEDS = ["actueel_beeld", "planningsfeed_brugopeningen"] as const;
export type Feed = (typeof FEEDS)[number] | "Matrixsignaalinformatie";

const MAX_GZ = 8 * 1024 * 1024;
const MAX_XML = 64 * 1024 * 1024;

/**
 * Gunzip with an output cap; past it an UpstreamError `refused`. A corrupt or truncated stream (a read while NDW
 * rewrites the file each minute) is a counted 502, so a stored value answers instead. A body without the gzip magic
 * is read as it is: fetch already decoded it (should NDW ever send Content-Encoding).
 */
export function gunzipCapped(buf: Uint8Array, max: number, url = NDW): string {
  if (buf[0] !== 0x1f || buf[1] !== 0x8b) {
    if (buf.length > max) throw new UpstreamError({ source: SOURCE, status: 200, message: `NDW feed over ${max} bytes: refused`, url, reason: "refused" });
    return new TextDecoder().decode(buf);
  }
  try {
    return gunzipSync(buf, { maxOutputLength: max }).toString("utf8");
  } catch (e) {
    const tooBig = e instanceof RangeError || (e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE";
    const message = tooBig ? `NDW feed over ${max} bytes unpacked: refused` : `NDW feed is no valid gzip: ${(e as Error).message}`;
    throw new UpstreamError({ source: SOURCE, status: tooBig ? 200 : 502, message, url, reason: tooBig ? "refused" : "status" });
  }
}

export const feedXml = Effect.fn("ndw.feedXml")(function* (feed: Feed): Effect.fn.Return<string, UpstreamError | SourceUnavailable, Upstream> {
  const url = `${NDW}/${feed}.xml.gz`;
  const bytes = yield* (yield* Upstream).bytes({ source: SOURCE, url, maxBytes: MAX_GZ, timeoutMs: 30_000, breakerKey: BREAKER, throttle: { key: BREAKER, perSecond: 2 } });
  return yield* Effect.try({
    try: () => gunzipCapped(bytes, MAX_XML, url),
    catch: (e) => (e instanceof UpstreamError ? e : new UpstreamError({ source: SOURCE, status: 502, message: `NDW feed unreadable: ${String(e)}`, url, reason: "status" })),
  });
});
