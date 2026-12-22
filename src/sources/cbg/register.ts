/**
 * The register, one cached value. There is no query API: the College ter Beoordeling van Geneesmiddelen publishes one
 * file, weekly (AGENTS.md data etiquette). It is asked for at most once a day with the stored ETag, so it is only
 * downloaded again after it changed; an unchanged file answers 304 and the stored rows stay.
 */
import { Effect } from "effect";
import type { Scope } from "effect";
import { Cache, type CacheRoute } from "../../core/cache/cache.ts";
import { CacheStore } from "../../core/cache/store.ts";
import { type SourceUnavailable, UpstreamError } from "../../core/errors.ts";
import { Upstream, type RequestSpec } from "../../core/http/upstream.ts";
import { registerReader, RegisterError, SITE, type Register, type RegisterReader } from "./file.ts";

export const SOURCE = "cbg";
export const FILE_URL = `${SITE}metadata.csv`;
export const TTL_SECONDS = 86_400;
export const STALE_SECONDS = 30 * 86_400;
/** The file was 16.4 MB on 2026-12-09. */
const MAX_BYTES = 48 * 1024 * 1024;

const ROUTE: CacheRoute<Register> = { source: SOURCE, key: "register:v1", ttlSeconds: TTL_SECONDS, staleSeconds: STALE_SECONDS, valid: (r) => r.v === 1 };

type Failure = UpstreamError | SourceUnavailable;

function spec(previous: Register | undefined): RequestSpec {
  const revalidate = previous?.etag ? { headers: { "if-none-match": previous.etag }, allowStatus: [304] } : {};
  return { source: SOURCE, url: FILE_URL, maxBytes: MAX_BYTES, timeoutMs: 45_000, ...revalidate };
}

/** A 200 that is not the register: counted like a 5xx, so the stored file answers and the source can be cut off. */
function notTheFile(message: string): UpstreamError {
  return new UpstreamError({ source: SOURCE, status: 503, message: `not the register file: ${message}`, url: FILE_URL, reason: "status" });
}

/** The day of an HTTP date; null when the header is missing or unreadable. */
function day(header: string | undefined): string | null {
  const at = Date.parse(header ?? "");
  return Number.isNaN(at) ? null : new Date(at).toISOString().slice(0, 10);
}

function finish(reader: RegisterReader, meta: { etag: string | null; bestandVan: string | null }): Effect.Effect<Register, UpstreamError> {
  return Effect.suspend(() => {
    try {
      return Effect.succeed(reader.finish(meta));
    } catch (e) {
      return e instanceof RegisterError ? Effect.fail(notTheFile(e.message)) : Effect.die(e);
    }
  });
}

/** The stored rows however old (within the stale limit): what an unchanged file (304) stands for. */
const stored = Effect.fn("cbg.stored")(function* (): Effect.fn.Return<Register | undefined, never, CacheStore> {
  const row = yield* (yield* CacheStore).get(ROUTE.source, ROUTE.key);
  const body = row?.read();
  if (body === undefined) return undefined;
  try {
    const reg = JSON.parse(body) as Register;
    return reg.v === 1 ? reg : undefined;
  } catch {
    return undefined;
  }
});

const download = Effect.fn("cbg.download")(function* (): Effect.fn.Return<Register, Failure, Upstream | CacheStore | Scope.Scope> {
  const up = yield* Upstream;
  const previous = yield* stored();
  const request = spec(previous);
  const res = yield* up.request(request);
  if (res.status === 304 && previous) return previous;
  const reader = registerReader();
  // past `request` the breaker no longer watches: report a failing or wrong body to it
  const read = up.scan(res, request, (chunk) => reader.push(chunk)).pipe(
    Effect.flatMap((scanned) => (scanned.over ? Effect.fail(notTheFile(`over ${MAX_BYTES} bytes`)) : finish(reader, { etag: res.headers.etag ?? null, bestandVan: day(res.headers["last-modified"]) }))),
  );
  return yield* read.pipe(Effect.tapError((e) => up.count(request, e)));
}, Effect.scoped);

export const register = Effect.fn("cbg.register")(function* (): Effect.fn.Return<Register, Failure, Cache | CacheStore | Upstream> {
  return yield* (yield* Cache).cached(ROUTE, download());
});
