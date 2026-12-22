/**
 * The register, one cached value. There is no query API: the College ter Beoordeling van Geneesmiddelen publishes one
 * file, weekly (AGENTS.md data etiquette). It is asked for at most once a day with the stored ETag, so it is only
 * downloaded again after it changed; an unchanged file answers 304 and the stored rows stay.
 */
import { Clock, Effect } from "effect";
import type { Scope } from "effect";
import { Cache, type CacheRoute } from "../../core/cache/cache.ts";
import { CacheStore } from "../../core/cache/store.ts";
import { type SourceUnavailable, UpstreamError } from "../../core/errors.ts";
import { Upstream, type RequestSpec } from "../../core/http/upstream.ts";
import { Memo } from "../../core/memo.ts";
import { registerReader, RegisterError, SITE, type Register, type RegisterReader } from "./file.ts";

export const SOURCE = "cbg";
export const FILE_URL = `${SITE}metadata.csv`;
export const TTL_SECONDS = 86_400;
export const STALE_SECONDS = 30 * 86_400;
/** The file was 16.4 MB on 2026-12-09. */
const MAX_BYTES = 48 * 1024 * 1024;
/** How long the parsed register is kept in memory. */
const MEMO_MS = 600_000;

const ROUTE: CacheRoute<Register> = { source: SOURCE, key: "register:v2", ttlSeconds: TTL_SECONDS, staleSeconds: STALE_SECONDS, valid: (r) => r.v === 2 };

type Failure = UpstreamError | SourceUnavailable;

function spec(etag: string | undefined): RequestSpec {
  const revalidate = etag ? { headers: { "if-none-match": etag }, allowStatus: [304] } : {};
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

/** The register does not lose a tenth of its rows in a week: such a file is cut off. */
const MIN_SHARE_OF_STORED = 0.9;

interface Stored {
  etag: string | undefined;
  rijen: number;
  read(): Register | undefined;
}

/**
 * The stored rows however old (within the stale limit): what an unchanged file (304) stands for. Parsed only then: a
 * parsed copy next to the one being built would double the memory of a refresh.
 */
const stored = Effect.fn("cbg.stored")(function* (): Effect.fn.Return<Stored | undefined, never, CacheStore> {
  const row = yield* (yield* CacheStore).get(ROUTE.source, ROUTE.key);
  const body = row?.read();
  if (body === undefined) return undefined;
  // `rijen` and `etag` are among the first keys of the JSON
  const head = body.slice(0, 500);
  const etag = /"etag":("(?:[^"\\]|\\.)*")/.exec(head)?.[1];
  return {
    rijen: Number(/"rijen":(\d+)/.exec(head)?.[1] ?? 0),
    etag: etag === undefined ? undefined : (JSON.parse(etag) as string),
    read() {
      try {
        const reg = JSON.parse(body) as Register;
        return reg.v === 2 ? reg : undefined;
      } catch {
        return undefined;
      }
    },
  };
});

/** The bytes the server said it would send; undefined when it did not say, or said it of a compressed body. */
function announced(headers: Readonly<Record<string, string | undefined>>): number | undefined {
  const encoding = headers["content-encoding"];
  const length = Number(headers["content-length"]);
  return (encoding === undefined || encoding === "identity") && length > 0 ? length : undefined;
}

/** Why a body that was read is not to be trusted as the whole file. */
function short(bytes: number, rows: number, expected: number | undefined, previous: number): string | undefined {
  if (expected !== undefined && bytes < expected) return `cut off: ${bytes} of ${expected} bytes`;
  return rows < previous * MIN_SHARE_OF_STORED ? `${rows} rows, far fewer than the ${previous} of the stored file` : undefined;
}

const download = Effect.fn("cbg.download")(function* (): Effect.fn.Return<Register, Failure, Upstream | CacheStore | Scope.Scope> {
  const up = yield* Upstream;
  const previous = yield* stored();
  let request = spec(previous?.etag);
  let res = yield* up.request(request);
  if (res.status === 304) {
    const kept = previous?.read();
    if (kept) return kept;
    // the stored rows cannot be read after all: ask for the file itself
    request = spec(undefined);
    res = yield* up.request(request);
  }
  const reader = registerReader();
  // past `request` the breaker no longer watches: report a failing or wrong body to it
  const read = up.scan(res, request, (chunk) => reader.push(chunk)).pipe(
    Effect.flatMap((scanned) =>
      scanned.over
        ? Effect.fail(notTheFile(`over ${MAX_BYTES} bytes`))
        : finish(reader, { etag: res.headers.etag ?? null, bestandVan: day(res.headers["last-modified"]) }).pipe(
            Effect.flatMap((reg) => {
              const why = short(scanned.bytes, reg.rijen, announced(res.headers), previous?.rijen ?? 0);
              return why ? Effect.fail(notTheFile(why)) : Effect.succeed(reg);
            }),
          ),
    ),
  );
  const reg = yield* read.pipe(Effect.tapError((e) => up.count(request, e)));
  if (reg.overgeslagen) yield* Effect.logWarning(`cbg: ${reg.overgeslagen} unreadable lines of the register file skipped`);
  return reg;
}, Effect.scoped);

const load = Effect.fn("cbg.load")(function* (): Effect.fn.Return<Register, Failure, Cache | CacheStore | Upstream> {
  return yield* (yield* Cache).cached(ROUTE, download());
});

/**
 * The register for one call. While the stored row is fresh, the parsed copy is shared: parsing it anew on every call
 * took a long-running process past 600 MB. A row that is not fresh goes through `Cache` each time, which revalidates
 * and notes what was served stale.
 */
export const register = Effect.fn("cbg.register")(function* (): Effect.fn.Return<Register, Failure, Cache | CacheStore | Upstream | Memo> {
  const row = yield* (yield* CacheStore).get(ROUTE.source, ROUTE.key);
  if (!row || row.freshUntil <= (yield* Clock.currentTimeMillis)) return yield* load();
  return yield* (yield* Memo).get(`cbg:register:${row.fetchedAt}`, MEMO_MS, load());
});
