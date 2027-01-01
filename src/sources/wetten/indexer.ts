/**
 * Builds and refreshes the wetten index (index-db.ts) from the BWB SRU, and decides per call whether that work is due
 * and how this process may start it.
 *
 * - Full build: every regeling version valid today (`overheidbwb.geldigheidsdatum=<today>`), 1,000 records per request,
 *   strictly one request at a time (data etiquette: ~23 pages, ~70 MB). Written into a staging generation that the
 *   switch makes current only after the last page: a failed or killed build leaves the old index (or none) in place.
 * - Catch-up: once a day, `dcterms.modified>=<day of the last catch-up>` upserted into the live generation.
 * - Full rebuild instead of a catch-up when the index has crossed 1 January or 1 July (the usual dates new versions
 *   take effect) since it was built, or is older than 30 days.
 * - Every writer holds the lease (one build across processes on one CACHE_DIR), renewed per page; a lost lease or a
 *   refused upsert (another builder took over) aborts the run.
 * - A failed build or catch-up is not started again automatically within RETRY_AFTER_MS of its start (stamped in the
 *   index): without that, every later call (or every new CLI process) would start another 70 MB build. The hand
 *   command `dutch-data wetten index` ignores this.
 * - A catch-up whose first page counts more than CATCH_UP_MAX_RECORDS (a mass re-stamp upstream) stops and runs a
 *   full build instead: paging it would cost as much as a build and could run into MAX_PAGES.
 *
 * Spike 2026-12-18 (live SRU): `dcterms.modified>=2026-12-17` gave 197 records, `>=2026-12-01` 1,512; none had a
 * `geldigheidsperiode_startdatum` after today (latest 2026-12-15). `overheidbwb.geldigheidsdatum=2027-01-17` and
 * `=2027-07-01` both count 22,392, the same as today, and the Wet IB 2001 (733 versions) has none starting after
 * 2026-02-21. The SRU does not list future-dated versions at all, so the catch-up cannot bring them in ahead of their
 * date: it keeps same-day changes current, and the half-year/30-day full rebuild is the freshness path for versions
 * that take effect on 1 January and 1 July.
 *
 * Process modes: a server (`mcp`, `serve`) forks the work as a `Background` fiber; the one-shot CLI spawns a detached
 * `wetten index` child for a build (it would exit before the build is done) and runs a due catch-up inline within a
 * 5 s budget, skipped when it does not fit. `WETTEN_INDEX=off` stops every automatic run; an index built by hand with
 * `dutch-data wetten index` is still used.
 */
import { Cause, Clock, Data, Effect, Random } from "effect";
import { Background } from "../../core/background.ts";
import type { Cache } from "../../core/cache/cache.ts";
import { AppConfig } from "../../core/config.ts";
import type { SqliteFiles } from "../../core/db.ts";
import { type SourceUnavailable, UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { Memo } from "../../core/memo.ts";
import { dayAt } from "../../lib/dates.ts";
import { type IndexDb, type IndexState, indexDb } from "./index-db.ts";
import { type ChildTask, spawnIndexChild } from "./spawn.ts";
import { isSruBody, parseRecords, SOURCE, sruDiagnostic, sruUrl, THROTTLE } from "./sru.ts";

export type IndexNote = "ready" | "building" | "disabled" | "unavailable";
/** "unavailable": the index file cannot be opened or written (CACHE_DISABLED, unusable CACHE_DIR); nothing ran. */
export type BuildResult = "built" | "busy" | "failed" | "unavailable";
export type CatchUpResult = BuildResult | "caught-up";

/** The `Background` key of every index run: a build and a catch-up never run side by side in one process. */
export const INDEX_KEY = "wetten-index";
const PAGE = 1000;
/** Long enough for one slow page plus retries; renewed after every page, so only a dead builder lets it lapse. */
const LEASE_TTL_MS = 10 * 60_000;
const CATCH_UP_MS = 24 * 3_600_000;
const REBUILD_MS = 30 * 24 * 3_600_000;
const CLI_CATCH_UP_MS = 5_000;
/**
 * A catch-up gap past this goes straight to the child in the CLI: a few days of modifications no longer fit 5 s, and
 * a cut run does not advance caughtUpAt, so every later call would pay 5 s and the backlog would never clear.
 */
const CLI_INLINE_GAP_MS = 2 * 24 * 3_600_000;
/** A 1,000-record page is ~3 MB; the default 15 s per attempt is too tight on a slow link. */
const PAGE_TIMEOUT_MS = 60_000;
const PAGE_MAX_BYTES = 32 * 1024 * 1024;
/** 23 pages today; a runaway `nextRecordPosition` must not page forever. */
const MAX_PAGES = 200;
const RETRY_AFTER_MS = 3_600_000;
/** A day of changes is a few hundred records; a month ~1,500. More than this is a re-stamp: a full build is cheaper. */
const CATCH_UP_MAX_RECORDS = 25_000;

type RunError = IndexAborted | UpstreamError | SourceUnavailable;

type Needs = Upstream | Cache | SqliteFiles | AppConfig | Memo;

/**
 * Why a run stopped. Internal: callers see "failed" and the log the reason. `tooMany`: a catch-up's first page counted
 * more records than its limit; nothing was written, a full build takes over.
 */
class IndexAborted extends Data.TaggedError("IndexAborted")<{ reason: string; tooMany?: number }> {}

function isTooMany(e: unknown): e is IndexAborted {
  return e instanceof IndexAborted && e.tooMany !== undefined;
}

/** A lease owner id, unique per process and run. */
export const indexOwner = Effect.fn("wetten.indexOwner")(function* (): Effect.fn.Return<string> {
  return `${process.pid}-${yield* Random.nextIntBetween(0, 2 ** 31)}`;
});

/** The first 1 January or 1 July after `day` (YYYY-MM-DD). */
function nextHalfYear(day: string): string {
  const year = Number(day.slice(0, 4));
  return day < `${year}-07-01` ? `${year}-07-01` : `${year + 1}-01-01`;
}

/** Whether the index built at `builtAt` needs a full rebuild at `now` (epoch ms). */
export function rebuildDue(builtAt: number | null, now: number): boolean {
  if (builtAt === null) return true;
  if (now - builtAt > REBUILD_MS) return true;
  return dayAt(now) >= nextHalfYear(dayAt(builtAt));
}

/** A run started at `startedAt` (and failed, or it would have left its result) is too recent to start again. */
function tooSoon(startedAt: number | null, now: number): boolean {
  return startedAt !== null && now - startedAt < RETRY_AFTER_MS;
}

function catchUpDue(st: IndexState, now: number): boolean {
  const last = st.caughtUpAt ?? st.builtAt;
  return last === null || now - last > CATCH_UP_MS;
}

interface Page {
  next?: number;
  total: number;
  versions: ReturnType<typeof parseRecords>["versions"];
}

const fetchPage = Effect.fn("wetten.indexPage")(function* (cql: string, start: number): Effect.fn.Return<Page, UpstreamError | SourceUnavailable, Upstream> {
  const url = sruUrl(cql, start, PAGE);
  // not cached: the pages are only read once, and 70 MB would crowd out the cache
  const body = yield* (yield* Upstream).text({ source: SOURCE, url, throttle: THROTTLE, headers: { accept: "application/xml" }, timeoutMs: PAGE_TIMEOUT_MS, maxBytes: PAGE_MAX_BYTES });
  if (!isSruBody(body)) {
    const diag = sruDiagnostic(body);
    return yield* new UpstreamError({ source: SOURCE, status: 200, message: diag ? `SRU weigert de zoekopdracht: ${diag}` : "Geen SRU-antwoord van de zoekservice", url, reason: "status" });
  }
  return parseRecords(body);
});

/** The next start record, or undefined after the last page; aborts on a page sequence that cannot be complete. */
function nextStart(p: Page, start: number): Effect.Effect<number | undefined, IndexAborted> {
  if (p.next === undefined) {
    // the server stopped before its own total: an index from it would silently miss regelingen
    return start + PAGE - 1 < p.total ? Effect.fail(new IndexAborted({ reason: `paging stopped at ${start} of ${p.total}` })) : Effect.succeed(undefined);
  }
  return p.next > start ? Effect.succeed(p.next) : Effect.fail(new IndexAborted({ reason: `nextRecordPosition ${p.next} after ${start}` }));
}

/**
 * Pages `cql` one request at a time into generation `gen`, renewing `owner`'s lease after each page. `limit`: abort
 * (`tooMany`), before writing anything, when the first page counts more records.
 */
const pageInto = Effect.fn("wetten.pageInto")(function* (
  db: IndexDb,
  owner: string,
  cql: string,
  gen: number,
  limit = Number.POSITIVE_INFINITY,
): Effect.fn.Return<number, IndexAborted | UpstreamError | SourceUnavailable, Upstream> {
  let start: number | undefined = 1;
  let count = 0;
  for (let pages = 0; start !== undefined; pages++) {
    if (pages >= MAX_PAGES) return yield* new IndexAborted({ reason: `more than ${MAX_PAGES} pages` });
    const p: Page = yield* fetchPage(cql, start);
    if (pages === 0 && p.total > limit) return yield* new IndexAborted({ reason: `${p.total} records over ${limit}`, tooMany: p.total });
    if (!(yield* db.upsertVersions(gen, p.versions))) return yield* new IndexAborted({ reason: `generation ${gen} was taken over` });
    if (!(yield* db.renewLease(owner))) return yield* new IndexAborted({ reason: "lease lost" });
    count += p.versions.length;
    // progress for `dutch-data wetten index`, which raises the CLI's log level to info for it
    yield* Effect.logInfo("wetten index page").pipe(Effect.annotateLogs({ records: count, total: p.total }));
    start = yield* nextStart(p, start);
  }
  return count;
});

/**
 * `work` under `owner`'s lease: "unavailable" when the index file cannot be used (takeLease would answer false, which
 * must not read as another builder); "busy" when another owner holds it; any failure is logged and answers "failed";
 * the lease is released however the run ends (an interrupt included).
 */
function underLease<A extends string>(db: IndexDb, owner: string, what: string, work: Effect.Effect<A, RunError, Upstream>): Effect.Effect<A | "busy" | "failed" | "unavailable", never, Upstream> {
  return Effect.gen(function* () {
    if (!(yield* db.state()).available) return "unavailable" as const;
    if (!(yield* db.takeLease(owner, LEASE_TTL_MS))) return "busy" as const;
    return yield* work.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning(`wetten index ${what} failed`).pipe(Effect.annotateLogs({ cause: Cause.pretty(cause) }), Effect.as("failed" as const)),
      ),
      Effect.ensuring(db.releaseLease(owner)),
    );
  });
}

const fullBuild = Effect.fn("wetten.fullBuild")(function* (db: IndexDb, owner: string): Effect.fn.Return<"built", IndexAborted | UpstreamError | SourceUnavailable, Upstream> {
  // the start time: changes during the build are picked up by the next catch-up from this day on
  const startedAt = yield* Clock.currentTimeMillis;
  const day = dayAt(startedAt);
  const gen = yield* db.beginGeneration();
  if (gen === 0) return yield* new IndexAborted({ reason: "index unavailable" });
  const count = yield* pageInto(db, owner, `overheidbwb.geldigheidsdatum=${day}`, gen);
  if (!(yield* db.switchGeneration(gen, { builtAt: startedAt, coverageFrom: day }))) return yield* new IndexAborted({ reason: `switch to generation ${gen} refused` });
  yield* Effect.logInfo("wetten index built").pipe(Effect.annotateLogs({ generation: gen, versions: count }));
  return "built";
});

/** A full build into a new generation under the lease (ttl 10 min, renewed per page). */
export const buildIndex = Effect.fn("wetten.buildIndex")(function* (owner: string): Effect.fn.Return<BuildResult, never, Needs> {
  const db = yield* indexDb();
  return yield* underLease(db, owner, "build", fullBuild(db, owner));
});

const incremental = Effect.fn("wetten.incremental")(function* (db: IndexDb, owner: string, gen: number, since: number): Effect.fn.Return<"caught-up" | "rebuild", IndexAborted | UpstreamError | SourceUnavailable, Upstream> {
  const startedAt = yield* Clock.currentTimeMillis;
  yield* db.markCatchUpStarted(startedAt);
  // `>=` the day itself: a record changed later that day than the last run is read again, never missed
  const paged = yield* pageInto(db, owner, `dcterms.modified>=${dayAt(since)}`, gen, CATCH_UP_MAX_RECORDS).pipe(
    Effect.catchIf(isTooMany, (e) => Effect.logInfo("wetten index catch-up too large, full build instead").pipe(Effect.annotateLogs({ total: e.tooMany }), Effect.as(undefined))),
  );
  if (paged === undefined) return "rebuild";
  yield* db.markCaughtUp(startedAt, dayAt(startedAt));
  return "caught-up";
});

/** The full build a too-large catch-up asks for, unless a build started within the hour (and failed) and not `force`. */
const buildInstead = Effect.fn("wetten.buildInstead")(function* (db: IndexDb, owner: string, force: boolean): Effect.fn.Return<BuildResult, never, Needs> {
  const st = yield* db.state();
  if (!force && tooSoon(st.buildStartedAt, yield* Clock.currentTimeMillis)) {
    yield* Effect.logWarning("wetten index catch-up too large, and a build started within the hour: not starting another");
    return "failed";
  }
  return yield* buildIndex(owner);
});

/**
 * The daily catch-up of the live generation; a full build instead when none exists, a rebuild is due, or the catch-up
 * is too large to page. `force` (the hand command): that last build ignores the retry guard.
 */
export const catchUp = Effect.fn("wetten.catchUp")(function* (owner: string, opts: { force?: boolean } = {}): Effect.fn.Return<CatchUpResult, never, Needs> {
  const db = yield* indexDb();
  const st = yield* db.state();
  const now = yield* Clock.currentTimeMillis;
  if (st.generation === null || rebuildDue(st.builtAt, now)) return yield* buildIndex(owner);
  const gen = st.generation;
  const since = st.caughtUpAt ?? st.builtAt ?? now;
  const result = yield* underLease(db, owner, "catch-up", incremental(db, owner, gen, since));
  return result === "rebuild" ? yield* buildInstead(db, owner, opts.force === true) : result;
});

/** Start `run` the way this process may: a background fiber on a server, else the CLI route `cli`. */
const trigger = Effect.fn("wetten.trigger")(function* (run: (owner: string) => Effect.Effect<unknown, never, Needs>, cli: Effect.Effect<boolean, never, Needs>): Effect.fn.Return<boolean, never, Needs | Background> {
  const config = yield* AppConfig;
  if (config.processMode !== "server") return yield* cli;
  const owner = yield* indexOwner();
  return yield* (yield* Background).fork(INDEX_KEY, run(owner).pipe(Effect.asVoid));
});

/** At most one child per process: a CLI run that triggers twice (search, then text) must not start two. */
const childOnce = Effect.fn("wetten.childOnce")(function* (task: ChildTask): Effect.fn.Return<boolean, never, Memo> {
  return yield* (yield* Memo).get("wetten:index-child", Number.POSITIVE_INFINITY, spawnIndexChild(task));
});

/**
 * The CLI's inline catch-up: done within 5 s, or cut (the lease is released) and handed to the child, which has no
 * budget. A cut run keeps its pages but not caughtUpAt, so retrying inline would only repeat the same 5 s.
 */
const inlineCatchUp = Effect.fn("wetten.inlineCatchUp")(function* (): Effect.fn.Return<boolean, never, Needs> {
  const owner = yield* indexOwner();
  const done = yield* catchUp(owner).pipe(Effect.timeoutOption(CLI_CATCH_UP_MS));
  return done._tag === "Some" || (yield* childOnce("catch-up"));
});

/** Refresh a usable index when due; never blocks on a build. */
const refresh = Effect.fn("wetten.refresh")(function* (st: IndexState): Effect.fn.Return<void, never, Needs | Background> {
  const now = yield* Clock.currentTimeMillis;
  const rebuild = rebuildDue(st.builtAt, now);
  // a rebuild does not wait for the daily catch-up: on 1 January and 1 July the index may miss what took effect that day
  if (st.building || !(rebuild || catchUpDue(st, now))) return;
  // the old index keeps answering "ready": without this a failed rebuild or catch-up would restart on every call
  if (tooSoon(rebuild ? st.buildStartedAt : st.catchUpStartedAt, now)) return;
  // a full rebuild or a long gap never fits the CLI's 5 s budget: the child runs catchUp (a rebuild when due)
  const since = st.caughtUpAt ?? st.builtAt ?? now;
  const toChild = rebuild || now - since > CLI_INLINE_GAP_MS;
  yield* trigger(catchUp, toChild ? childOnce("catch-up") : inlineCatchUp());
});

/**
 * Note only; tool calls use `checkIndex` (the state is passed on). Kept for tests and the note-only callers.
 *
 * Whether the index can answer this call, starting a build or catch-up when one is due (never waiting for a build).
 * "building": no usable index yet, a build runs or was started; "disabled": `CACHE_DISABLED`, or `WETTEN_INDEX=off`
 * with no index; "unavailable": the index file cannot be used, a build failed within the hour, or (CLI) the index
 * child could not be started, so no build is coming and the call answers live.
 */
export const ensureIndex = Effect.fn("wetten.ensureIndex")(function* (): Effect.fn.Return<IndexNote, never, Needs | Background> {
  return (yield* checkIndex()).note;
});

/**
 * `ensureIndex` with the state it read (undefined only for `CACHE_DISABLED`, which never touches the index): a tool
 * call passes it on instead of reading the index meta again.
 */
export const checkIndex = Effect.fn("wetten.checkIndex")(function* (): Effect.fn.Return<{ note: IndexNote; state?: IndexState }, never, Needs | Background> {
  const config = yield* AppConfig;
  if (config.cacheDisabled) return { note: "disabled" };
  const state = yield* (yield* indexDb()).state();
  return { note: yield* noteFor(config, state), state };
});

const noteFor = Effect.fn("wetten.noteFor")(function* (config: AppConfig["Service"], st: IndexState): Effect.fn.Return<IndexNote, never, Needs | Background> {
  if (!st.available) return "unavailable";
  if (!config.wettenIndex) return st.generation === null ? "disabled" : "ready";
  if (st.generation !== null) {
    yield* refresh(st);
    return "ready";
  }
  if (st.building) return "building";
  if (tooSoon(st.buildStartedAt, yield* Clock.currentTimeMillis)) return "unavailable";
  return (yield* trigger(buildIndex, childOnce("build"))) || config.processMode === "server" ? "building" : "unavailable";
});
