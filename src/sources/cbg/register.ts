/**
 * The register, one cached value. There is no query API: the College ter Beoordeling van Geneesmiddelen publishes one
 * file, weekly (AGENTS.md data etiquette). It is asked for at most once a day with the stored ETag, so it is only
 * downloaded again after it changed; an unchanged file answers 304 and the stored rows stay. A file that is refused
 * is remembered, so that it too is downloaded at most once a day; after a break, and while nothing stored can answer,
 * it is asked again after ten minutes.
 */
import { Clock, Effect } from "effect";
import type { Scope } from "effect";
import type { HttpClientResponse } from "effect/http";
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

/** Where the last refused file is noted. */
const REFUSED = "refused:v1";
const DAY_MS = TTL_SECONDS * 1000;
/** After a transfer that broke off, and while no stored file can answer. */
const SHORT_MS = 600_000;

interface Refusal {
  reden: string;
  etag: string | null;
  /** Rows of a file that was whole but much smaller: the only kind that is accepted when offered again. */
  rijen: number | null;
  /** The transfer broke off: nothing is known about the file. */
  afgebroken?: true;
}

const ROUTE: CacheRoute<Register> = { source: SOURCE, key: "register:v2", ttlSeconds: TTL_SECONDS, staleSeconds: STALE_SECONDS, valid: (r) => r.v === 2 };

type Failure = UpstreamError | SourceUnavailable;

function spec(etag: string | undefined): RequestSpec {
  const revalidate = etag ? { headers: { "if-none-match": etag }, allowStatus: [304] } : {};
  return { source: SOURCE, url: FILE_URL, maxBytes: MAX_BYTES, timeoutMs: 45_000, ...revalidate };
}

/** A 200 that is not the register: an upstream error, so the stored file answers, marked with this reason. */
function notTheFile(message: string): UpstreamError {
  return new UpstreamError({ source: SOURCE, status: 503, message: `not the register file: ${message}`, url: FILE_URL, reason: "status" });
}

/** The day of an HTTP date; null when the header is missing or unreadable. */
function day(header: string | undefined): string | null {
  const at = Date.parse(header ?? "");
  return Number.isNaN(at) ? null : new Date(at).toISOString().slice(0, 10);
}

function finish(reader: RegisterReader, meta: { etag: string | null; bestandVan: string | null }): Effect.Effect<Register, string> {
  return Effect.suspend(() => {
    try {
      return Effect.succeed(reader.finish(meta));
    } catch (e) {
      return e instanceof RegisterError ? Effect.fail(e.message) : Effect.die(e);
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
  // `v`, `rijen` and `etag` are among the first keys of the JSON; rows of another version are no stored file
  const head = body?.slice(0, 500);
  if (body === undefined || head === undefined || !head.startsWith('{"v":2,')) return undefined;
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

function parsed(body: string): Refusal | undefined {
  try {
    const value = JSON.parse(body) as Partial<Refusal> | null;
    return typeof value?.reden === "string" ? (value as Refusal) : undefined;
  } catch {
    return undefined;
  }
}

const refusal = Effect.fn("cbg.refusal")(function* (): Effect.fn.Return<(Refusal & { at: number }) | undefined, never, CacheStore> {
  const row = yield* (yield* CacheStore).get(ROUTE.source, REFUSED);
  const value = parsed(row?.read() ?? "");
  return value && row ? { ...value, at: row.fetchedAt } : undefined;
});

/** Note a refused file. How long it counts is decided when it is read. */
const note = Effect.fn("cbg.note")(function* (refused: Refusal): Effect.fn.Return<void, never, CacheStore> {
  const now = yield* Clock.currentTimeMillis;
  const { reden, etag, rijen, afgebroken } = refused;
  const body = JSON.stringify({ reden, etag, rijen, afgebroken });
  yield* (yield* CacheStore).put(ROUTE.source, { key: REFUSED, body, fetchedAt: now, freshUntil: now + DAY_MS, staleUntil: now + STALE_SECONDS * 1000 });
});

/** Note the refused file, and fail with why. */
const refuse = Effect.fn("cbg.refuse")(function* (refused: Refusal): Effect.fn.Return<never, UpstreamError, CacheStore> {
  yield* note(refused);
  return yield* Effect.fail(notTheFile(refused.reden));
});

/** Why the last refusal still holds: a day, but ten minutes after a break or with no stored file to answer. */
function waiting(before: (Refusal & { at: number }) | undefined, previous: Stored | undefined, now: number): string | undefined {
  if (!before) return undefined;
  const wait = before.afgebroken || !previous ? SHORT_MS : DAY_MS;
  return now - before.at < wait ? `${before.reden}; not downloaded again yet` : undefined;
}

/** A register that really shrank is offered again: the same ETag and the same number of rows. */
function offeredAgain(before: Refusal | undefined, etag: string | null, rows: number): boolean {
  if (before === undefined || before.rijen === null) return false;
  return before.rijen === rows && before.etag === etag;
}

/** Why a body that was read is not to be trusted as the whole file. */
function short(bytes: number, rows: number, expected: number | undefined, previous: number, again: boolean): Pick<Refusal, "reden" | "rijen"> | undefined {
  if (expected !== undefined && bytes < expected) return { reden: `cut off: ${bytes} of ${expected} bytes`, rijen: null };
  if (again || rows >= previous * MIN_SHARE_OF_STORED) return undefined;
  return { reden: `${rows} rows, far fewer than the ${previous} of the stored file`, rijen: rows };
}

/** The register from a response body; a body that is not the whole register is refused. */
const read = Effect.fn("cbg.read")(function* (res: HttpClientResponse.HttpClientResponse, request: RequestSpec, previous: number, before: Refusal | undefined): Effect.fn.Return<Register, Failure, Upstream | CacheStore | Scope.Scope> {
  const reader = registerReader();
  const etag = res.headers.etag ?? null;
  // a break says nothing about the file: what was known about a smaller one is kept
  const broke = (e: UpstreamError) => note({ reden: e.message, etag: before?.etag ?? null, rijen: before?.rijen ?? null, afgebroken: true });
  const scanned = yield* (yield* Upstream).scan(res, request, (chunk) => reader.push(chunk)).pipe(Effect.tapError(broke));
  if (scanned.over) return yield* refuse({ reden: `over ${MAX_BYTES} bytes`, etag, rijen: null });
  const reg = yield* finish(reader, { etag, bestandVan: day(res.headers["last-modified"]) }).pipe(Effect.catch((reden) => refuse({ reden, etag, rijen: null })));
  const again = offeredAgain(before, etag, reg.rijen);
  const why = short(scanned.bytes, reg.rijen, announced(res.headers), previous, again);
  if (why) return yield* refuse({ ...why, etag });
  // accepted as smaller: without its ETag the next day downloads again, so a cut file cannot stay behind a 304
  return again && reg.rijen < previous * MIN_SHARE_OF_STORED ? { ...reg, etag: null } : reg;
});

const download = Effect.fn("cbg.download")(function* (): Effect.fn.Return<Register, Failure, Upstream | CacheStore | Scope.Scope> {
  const up = yield* Upstream;
  const before = yield* refusal();
  const previous = yield* stored();
  const why = waiting(before, previous, yield* Clock.currentTimeMillis);
  if (why) return yield* Effect.fail(notTheFile(why));
  let request = spec(previous?.etag);
  let res = yield* up.request(request);
  if (res.status === 304) {
    const kept = previous?.read();
    if (kept) return kept;
    // the stored rows cannot be read after all: ask for the file itself
    request = spec(undefined);
    res = yield* up.request(request);
  }
  const reg = yield* read(res, request, previous?.rijen ?? 0, before);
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
