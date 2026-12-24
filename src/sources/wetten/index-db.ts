/**
 * The wetten index: <CACHE_DIR>/wetten-index.db, shared by every process on one CACHE_DIR (CLI, stdio MCP, HTTP), WAL.
 * Holds the BWB versions (one row per regeling version, with its validity range) for name/subject search, the
 * parsed artikelen of laws read so far (for in-law search), and the build lease.
 *
 * - Like the cache store, trouble never fails a call: reads answer empty, writes do nothing, the reason is logged.
 *   SQLITE_BUSY is retried on Effect.sleep (src/core/sqlite-file.ts); a damaged file is deleted and rebuilt; a file
 *   that can't be opened is retried after RETRY_OPEN_MS. `CACHE_DISABLED` gives an index that is never available.
 * - Own stamp `application_id = 0x64647769` ("ddwi", not the store's "ddca"), so `CacheStore.clear` never takes it for
 *   a cache file; its own WETTEN_INDEX_SCHEMA_VERSION: another version deletes and recreates only this file.
 * - Released versions share the file, so the version stays 1 and the stored laws live in tables of their own
 *   (`stored_laws`, `stored_artikelen`); `laws` and `artikelen` are theirs and are never touched.
 *   `stored_laws.zicht_vanaf` is added to existing files; releases that lack it name their columns and leave it NULL.
 * - Generations: a build writes into a fresh generation that search does not see; `switchGeneration` makes it current
 *   and drops the older ones in one transaction, so a build killed halfway never shows a half index. Writers of a
 *   generation must hold the lease (one row, owner + expiry: one build across processes).
 * - FTS5 is probed at open. Without it (a runtime whose SQLite lacks it) the plain tables are searched with LIKE. A file
 *   built with FTS5 opened by a runtime without it is recreated: its triggers would fail every write.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Clock, Effect, Semaphore } from "effect";
import { isBusyDbError, isDamagedDbError, type SqlValue, type SqliteDb } from "../../db/index.ts";
import { AppConfig } from "../../core/config.ts";
import { type DbOpenError, SqliteFiles } from "../../core/db.ts";
import { Memo } from "../../core/memo.ts";
import {
  BUSY_TIMEOUT_MS,
  closeQuietly,
  errorText,
  type FileIdentity,
  headerOwnership,
  identityOf,
  inTransaction,
  removeFiles,
  retryWhileBusy,
  sameFile,
  type Tried,
} from "../../core/sqlite-file.ts";
import type { Artikel, ArtikelStatus, Toestand } from "./toestand.ts";
import type { BwbVersion } from "./types.ts";

export const INDEX_FILE = "wetten-index.db";
/** Stays 1: released versions delete a file of any other version. */
export const WETTEN_INDEX_SCHEMA_VERSION = 1;
/** `PRAGMA application_id` of the index file: "ddwi" (dutch-data wetten index). */
export const WETTEN_APPLICATION_ID = 0x64647769;
/**
 * Budget for stored artikel text (tekst + leden as counted in `laws.bytes`); least recently read laws go first. Awb
 * parsed is a few MB. On disk the file is larger: the text is stored twice (tekst and leden) and artikelen_fts adds
 * its own index, so expect roughly twice this budget plus the versions table.
 */
export const WETTEN_TEXT_MAX_MB = 200;

const MB = 1024 * 1024;
const RETRY_OPEN_MS = 60_000;
/** One reset (version, FTS mismatch) and one rebuild (damage) may each need a fresh start. */
const OPEN_ATTEMPTS = 3;
/** More words than this add nothing to a name search and only grow the statement. */
const MAX_WORDS = 8;
const WORD = /[\p{L}\p{N}]+/gu;
const LIKE_SPECIAL = /[\\%_]/g;
const OPERATORS: ReadonlySet<string> = new Set(["AND", "OR", "NOT", "NEAR"]);
/** Per column of versions_fts: titel, citeertitel, afkorting, rechtsgebied, overheidsdomein, authority. */
const BM25_VERSIONS = "bm25(versions_fts, 10, 10, 10, 2, 1, 1)";

export interface IndexState {
  available: boolean;
  fts: boolean;
  generation: number | null;
  builtAt: number | null;
  caughtUpAt: number | null;
  /** When a build that has not finished (failed, or still running) began its generation (epoch ms). */
  buildStartedAt: number | null;
  /** When a catch-up that has not finished (failed, or still running) started (epoch ms). */
  catchUpStartedAt: number | null;
  coverage: { from: string; to: string } | null;
  /** A build lease is held (by any process). */
  building: boolean;
  /** Why the index is unavailable (the last open failure), when it is and one was seen. */
  reason?: string;
}

export interface IndexQuery {
  query: string;
  peildatum: string;
  type?: string;
  rechtsgebied?: string;
  max: number;
}

export interface ArtikelHit {
  bwbId: string;
  titel: string;
  /** `geldig_vanaf` of the stored version the hit is from. */
  geldigVanaf: string;
  /** Its file: which correction of that date was stored. */
  xmlUrl: string;
  /** The day the stored version is seen from; absent for a law stored by a release that did not keep it. */
  zichtVanaf?: string;
  artikel: Artikel;
}

export interface StoredArtikel {
  artikel: Artikel;
  citeertitel?: string;
}

export interface IndexDb {
  state(): Effect.Effect<IndexState>;
  /**
   * A new, invisible generation (0 when the index is unavailable). Drops abandoned staging rows and stamps
   * `buildStartedAt`. Hold the lease.
   */
  beginGeneration(): Effect.Effect<number>;
  /** Stamps `catchUpStartedAt`: a failed catch-up is then not retried automatically for a while. Hold the lease. */
  markCatchUpStarted(at: number): Effect.Effect<void>;
  /**
   * One transaction per call (one SRU page). Missing citeertitel is filled from a stored law. False (nothing written)
   * unless `gen` is the newest generation begun or the current one: a stale builder's generation was taken over.
   */
  upsertVersions(gen: number, vs: readonly BwbVersion[]): Effect.Effect<boolean>;
  /**
   * One transaction: `gen` becomes current, older generations go, `buildStartedAt` is cleared. False when `gen` is not
   * the newest one begun.
   */
  switchGeneration(gen: number, meta: { builtAt: number; coverageFrom: string }): Effect.Effect<boolean>;
  /** After a catch-up of the current generation: when, and the day the index now covers up to; clears `catchUpStartedAt`. */
  markCaughtUp(at: number, coverageTo: string): Effect.Effect<void>;
  /** Regelingen (distinct BWB ids) in the current generation; 0 without one. */
  regelingen(): Effect.Effect<number>;
  search(q: IndexQuery): Effect.Effect<BwbVersion[]>;
  /** Regelingen `search` would find without `max`. */
  count(q: IndexQuery): Effect.Effect<number>;
  byBwbId(id: string, peildatum: string): Effect.Effect<BwbVersion | undefined>;
  takeLease(owner: string, ttlMs: number): Effect.Effect<boolean>;
  /** Extends the owner's lease by its ttl; false when another owner holds it. */
  renewLease(owner: string): Effect.Effect<boolean>;
  releaseLease(owner: string): Effect.Effect<void>;
  /** Stores the parsed version (replacing it), then evicts down to WETTEN_TEXT_MAX_MB. */
  putLaw(v: BwbVersion, t: Toestand): Effect.Effect<void>;
  getLaw(bwbId: string, xmlUrl: string): Effect.Effect<Toestand | undefined>;
  /**
   * One artikel of a stored law (the main text before a bijlage, number compared without case) with the law's
   * citeertitel; undefined when the law or the number is not stored. Reads one row, not the whole law.
   */
  getArtikel(bwbId: string, xmlUrl: string, nr: string): Effect.Effect<StoredArtikel | undefined>;
  /** Artikelen of one stored law containing every word, in document order. */
  searchArtikelen(bwbId: string, xmlUrl: string, words: string): Effect.Effect<Artikel[]>;
  /**
   * Artikelen containing every word across the stored (downloaded) laws, best first: per regeling only its newest
   * stored version in force on `peildatum`, and of that version only the last stored correction.
   */
  searchAllArtikelen(words: string, max: number, peildatum: string): Effect.Effect<ArtikelHit[]>;
  evictLaws(maxMb: number): Effect.Effect<void>;
  /**
   * Closes the handle (checkpoints the WAL); the next call reopens. Not called by `cache clear`: the cache store removes
   * the file by name (`extraCacheFiles`) and holds no handle on it.
   */
  close(): Effect.Effect<void>;
}

export interface IndexOptions {
  /** `false` behaves as if the runtime's SQLite had no FTS5 (tests of the LIKE path). */
  fts?: boolean;
}

// ---------------------------------------------------------------------------------------------------------------
// schema

// `id INTEGER PRIMARY KEY` (not a composite primary key) because the FTS tables point at rowids: an implicit rowid
// may be renumbered by VACUUM, an INTEGER PRIMARY KEY never is.
const BASE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY CHECK (id = 1), owner TEXT NOT NULL,
    expires_at INTEGER NOT NULL, ttl_ms INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS versions (id INTEGER PRIMARY KEY, gen INTEGER NOT NULL, bwb_id TEXT NOT NULL,
    geldig_vanaf TEXT NOT NULL, geldig_tot TEXT, titel TEXT NOT NULL, citeertitel TEXT, afkorting TEXT,
    type TEXT NOT NULL, authority TEXT, rechtsgebied TEXT NOT NULL, overheidsdomein TEXT NOT NULL,
    zicht_vanaf TEXT NOT NULL, toestand_uri TEXT NOT NULL, xml_url TEXT NOT NULL, modified TEXT NOT NULL,
    UNIQUE (gen, bwb_id, geldig_vanaf));
  CREATE INDEX IF NOT EXISTS versions_bwb ON versions(bwb_id, gen);
  CREATE INDEX IF NOT EXISTS versions_xml ON versions(xml_url);
  CREATE TABLE IF NOT EXISTS stored_laws (xml_url TEXT PRIMARY KEY, bwb_id TEXT NOT NULL, titel TEXT NOT NULL,
    citeertitel TEXT, geldig_vanaf TEXT NOT NULL, geldig_tot TEXT, bytes INTEGER NOT NULL, read_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS stored_laws_read ON stored_laws(read_at);
  CREATE INDEX IF NOT EXISTS stored_laws_bwb ON stored_laws(bwb_id, geldig_vanaf);
  CREATE TABLE IF NOT EXISTS stored_artikelen (id INTEGER PRIMARY KEY, xml_url TEXT NOT NULL, seq INTEGER NOT NULL,
    nr TEXT NOT NULL, label TEXT NOT NULL, kop TEXT, pad TEXT NOT NULL, in_bijlage INTEGER NOT NULL,
    in_werking TEXT, bron TEXT, status TEXT NOT NULL, leden TEXT NOT NULL, tekst TEXT NOT NULL,
    UNIQUE (xml_url, seq));
  CREATE INDEX IF NOT EXISTS stored_artikelen_nr ON stored_artikelen(xml_url, nr COLLATE NOCASE);
`;

const V_FTS_COLS = "titel, citeertitel, afkorting, rechtsgebied, overheidsdomein, authority";
const A_FTS_COLS = "kop, tekst";
const TOKENIZE = `tokenize="unicode61 remove_diacritics 2"`;

function ftsSync(table: string, cols: string, update: boolean): string {
  const old = cols
    .split(", ")
    .map((c) => `old.${c}`)
    .join(", ");
  const neu = cols
    .split(", ")
    .map((c) => `new.${c}`)
    .join(", ");
  const del = `INSERT INTO ${table}_fts(${table}_fts, rowid, ${cols}) VALUES ('delete', old.id, ${old});`;
  const ins = `INSERT INTO ${table}_fts(rowid, ${cols}) VALUES (new.id, ${neu});`;
  return `
    CREATE VIRTUAL TABLE IF NOT EXISTS ${table}_fts USING fts5(${cols}, content='${table}', content_rowid='id', ${TOKENIZE});
    CREATE TRIGGER IF NOT EXISTS ${table}_ai AFTER INSERT ON ${table} BEGIN ${ins} END;
    CREATE TRIGGER IF NOT EXISTS ${table}_ad AFTER DELETE ON ${table} BEGIN ${del} END;
    ${update ? `CREATE TRIGGER IF NOT EXISTS ${table}_au AFTER UPDATE ON ${table} BEGIN ${del} ${ins} END;` : ""}
  `;
}

const FTS_SCHEMA = ftsSync("versions", V_FTS_COLS, true) + ftsSync("stored_artikelen", A_FTS_COLS, false);

function tableCount(db: SqliteDb): number {
  return (
    db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").get<{ n: number }>()?.n ?? 0
  );
}

function userVersion(db: SqliteDb): number {
  return db.prepare("PRAGMA user_version").get<{ user_version: number }>()?.user_version ?? 0;
}

/** Whether the file was built with FTS tables (its meta says so). */
function fileHasFts(db: SqliteDb): boolean {
  return db.prepare("SELECT value FROM meta WHERE key = 'fts'").get<{ value: string }>()?.value === "1";
}

/** CREATE VIRTUAL TABLE … USING fts5 in a savepoint, rolled back: whether this runtime's SQLite has FTS5. */
function probeFts(db: SqliteDb): boolean {
  db.exec("SAVEPOINT fts_probe");
  try {
    db.exec("CREATE VIRTUAL TABLE temp.fts_probe USING fts5(x)");
    return true;
  } catch (e) {
    if (isBusyDbError(e)) throw e;
    return false;
  } finally {
    db.exec("ROLLBACK TO fts_probe");
    db.exec("RELEASE fts_probe");
  }
}

/**
 * 2 was never released, but a checkout of it made a `laws` table that released versions cannot write to: it goes, the
 * versions stay. Triggers go with their table.
 */
const DROP_LAWS_OF_2 = "DROP TABLE IF EXISTS artikelen_fts; DROP TABLE IF EXISTS artikelen; DROP TABLE IF EXISTS laws";
const UNRELEASED = 2;

/** Added by ALTER TABLE, not in BASE_SCHEMA, so a new file and an existing one get the column the same way. */
function addZicht(db: SqliteDb): void {
  const columns = db.prepare("PRAGMA table_info(stored_laws)").all<{ name: string }>();
  if (!columns.some((c) => c.name === "zicht_vanaf")) db.exec("ALTER TABLE stored_laws ADD COLUMN zicht_vanaf TEXT");
}

function initialise(db: SqliteDb, fts: boolean): void {
  // the stamp goes in before WAL mode, so a new file's header carries it from the first write
  db.exec(`PRAGMA application_id = ${WETTEN_APPLICATION_ID}`);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  inTransaction(db, () => {
    // read under the write lock: another process may have converted the file since it was judged
    if (userVersion(db) === UNRELEASED) db.exec(DROP_LAWS_OF_2);
    db.exec(`PRAGMA user_version = ${WETTEN_INDEX_SCHEMA_VERSION}`);
    db.exec(BASE_SCHEMA);
    addZicht(db);
    if (fts) db.exec(FTS_SCHEMA);
    db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('fts', ?)").run(fts ? "1" : "0");
  });
}

type Setup = { kind: "ok"; fts: boolean } | { kind: "notours" } | { kind: "reset"; why: string };

/** Pragmas, version and FTS checks on an open handle. Throws on SQLite errors. */
function setup(db: SqliteDb, stamped: boolean, allowFts: boolean): Setup {
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  const tables = tableCount(db);
  // an unstamped file without tables may be another process's file mid-initialisation: ours to set up
  if (!stamped && tables > 0) return { kind: "notours" };
  const ftsHere = allowFts && probeFts(db);
  if (tables > 0) {
    const version = userVersion(db);
    if (version !== WETTEN_INDEX_SCHEMA_VERSION && version !== UNRELEASED) return { kind: "reset", why: `version ${version}` };
    const built = fileHasFts(db);
    if (built && !ftsHere) return { kind: "reset", why: "built with FTS5, which this runtime lacks" };
    // a file built without FTS5 stays so (LIKE): recreating it would make runtimes take turns wiping it
    initialise(db, built);
    return { kind: "ok", fts: built };
  }
  initialise(db, ftsHere);
  return { kind: "ok", fts: ftsHere };
}

// ---------------------------------------------------------------------------------------------------------------
// opening

interface St {
  readonly file: string;
  readonly cacheDir: string;
  readonly files: { open(file: string): Effect.Effect<SqliteDb, DbOpenError> };
  readonly disabled: boolean;
  readonly allowFts: boolean;
  readonly lock: Semaphore.Semaphore;
  /** undefined: not opened; null: unusable until `retryAt` */
  db: SqliteDb | null | undefined;
  retryAt: number;
  fts: boolean;
  identity: FileIdentity | undefined;
  /** The last open failure, kept for `state().reason` while the file stays unusable. */
  failure: string | undefined;
}

type Step = { kind: "ok"; db: SqliteDb; fts: boolean } | { kind: "again" } | { kind: "busy" } | { kind: "fail"; reason: string };

const BUSY = "busy";

function notOurs(file: string): string {
  return `${file} is not a dutch-data wetten index (no application_id stamp); leaving it untouched. Move it away or point CACHE_DIR elsewhere`;
}

const discard = Effect.fn("wetten.db.discard")(function* (st: St, why: string, judged: FileIdentity | undefined): Effect.fn.Return<Step> {
  // another process replaced the file since it was judged: open its file instead of removing it
  if (!sameFile(st.file, judged)) return { kind: "again" };
  yield* Effect.logInfo("wetten index reset").pipe(Effect.annotateLogs({ reason: why }));
  return removeFiles(st.file) ? { kind: "again" } : { kind: "fail", reason: `could not delete ${st.file} (${why})` };
});

function onOpenError(st: St, stamped: boolean, e: DbOpenError, judged: FileIdentity | undefined): Effect.Effect<Step> {
  if (e.busy) return Effect.succeed({ kind: "busy" });
  if (e.damaged && stamped) return discard(st, `damaged: ${e.message}`, judged);
  return Effect.succeed({ kind: "fail", reason: e.damaged ? notOurs(st.file) : e.message });
}

function afterOpen(st: St, db: SqliteDb, stamped: boolean, judged: FileIdentity | undefined): Effect.Effect<Step> {
  let s: Setup;
  try {
    s = setup(db, stamped, st.allowFts);
  } catch (e) {
    closeQuietly(db);
    if (isBusyDbError(e)) return Effect.succeed({ kind: "busy" });
    if (!sameFile(st.file, judged)) return Effect.succeed({ kind: "again" });
    if (isDamagedDbError(e) && stamped) return discard(st, `damaged: ${errorText(e)}`, judged);
    return Effect.succeed({ kind: "fail", reason: errorText(e) });
  }
  if (s.kind === "ok") return Effect.succeed({ kind: "ok", db, fts: s.fts });
  closeQuietly(db);
  return s.kind === "notours" ? Effect.succeed({ kind: "fail", reason: notOurs(st.file) }) : discard(st, s.why, judged);
}

const attemptOpen = Effect.fn("wetten.db.attemptOpen")(function* (st: St): Effect.fn.Return<Step> {
  try {
    mkdirSync(st.cacheDir, { recursive: true });
  } catch (e) {
    return { kind: "fail", reason: errorText(e) };
  }
  const ownership = headerOwnership(st.file, WETTEN_APPLICATION_ID);
  if (ownership === "foreign") return { kind: "fail", reason: notOurs(st.file) };
  const stamped = ownership === "stamped";
  const judged = identityOf(st.file);
  const opened = yield* Effect.result(st.files.open(st.file));
  if (opened._tag === "Failure") return yield* onOpenError(st, stamped, opened.failure, judged);
  const step = yield* afterOpen(st, opened.success, stamped, judged);
  if (step.kind === "ok") st.identity = judged ?? identityOf(st.file);
  return step;
});

const openLocked = Effect.fn("wetten.db.openLocked")(
  function* (st: St): Effect.fn.Return<SqliteDb | null | typeof BUSY> {
    if (st.db) return st.db;
    const now = yield* Clock.currentTimeMillis;
    if (st.db === null && now < st.retryAt) return null;
    let step: Step = { kind: "again" };
    for (let i = 0; i < OPEN_ATTEMPTS && step.kind === "again"; i++) step = yield* attemptOpen(st);
    if (step.kind === "busy") return BUSY;
    if (step.kind === "ok") {
      st.db = step.db;
      st.fts = step.fts;
      st.failure = undefined;
      return step.db;
    }
    const reason = step.kind === "fail" ? step.reason : "index file keeps changing under us";
    st.failure = reason;
    yield* Effect.logWarning("wetten index unavailable, answering live").pipe(Effect.annotateLogs({ error: reason }));
    st.db = null;
    st.retryAt = now + RETRY_OPEN_MS;
    return null;
  },
  (effect, st) => effect.pipe(Semaphore.withPermit(st.lock), Effect.uninterruptible),
);

function openHandle(st: St): Effect.Effect<SqliteDb | null | typeof BUSY> {
  // fast path without the lock: an open handle is only replaced under it
  return st.db ? Effect.succeed(st.db) : openLocked(st);
}

function closeHandle(st: St): void {
  closeQuietly(st.db);
  st.db = undefined;
}

/** A damaged file goes (rebuilt on the next open); any other error is logged and costs this call only. */
const onDbError = Effect.fn("wetten.db.onDbError")(function* (st: St, e: unknown): Effect.fn.Return<void> {
  if (!isDamagedDbError(e)) return yield* Effect.logDebug("wetten index error").pipe(Effect.annotateLogs({ error: errorText(e) }));
  const judged = st.identity;
  closeHandle(st);
  if (!sameFile(st.file, judged)) return;
  yield* Effect.logWarning("wetten index damaged, resetting");
  removeFiles(st.file);
});

type DbFn<A> = (db: SqliteDb, now: number, fts: boolean) => A;

const tryDb = Effect.fn("wetten.db.tryDb")(function* <A>(st: St, fallback: A, f: DbFn<A>): Effect.fn.Return<Tried<A>> {
  const db = yield* openHandle(st);
  if (db === BUSY) return { done: false };
  if (!db) return { done: true, value: fallback };
  const now = yield* Clock.currentTimeMillis;
  try {
    return { done: true, value: f(db, now, st.fts) };
  } catch (e) {
    if (isBusyDbError(e)) return { done: false };
    yield* onDbError(st, e);
    return { done: true, value: fallback };
  }
});

/** `f` on the open file; `fallback` when disabled, unusable, `f` throws, or the file stays busy. */
function withDb<A>(st: St, fallback: A, f: DbFn<A>): Effect.Effect<A> {
  if (st.disabled) return Effect.succeed(fallback);
  return retryWhileBusy(tryDb(st, fallback, f), fallback, (ms) => Effect.logDebug("wetten index busy, giving up").pipe(Effect.annotateLogs({ ms })));
}

// ---------------------------------------------------------------------------------------------------------------
// versions

const V_COLS =
  "v.bwb_id, v.titel, v.citeertitel, v.afkorting, v.type, v.authority, v.rechtsgebied, v.overheidsdomein, v.geldig_vanaf, v.geldig_tot, v.zicht_vanaf, v.toestand_uri, v.xml_url, v.modified";
const VALID_ON = "v.gen = ? AND v.geldig_vanaf <= ? AND (v.geldig_tot IS NULL OR v.geldig_tot >= ?)";
const FILTERS = "AND (? IS NULL OR lower(v.type) = lower(?)) AND (? IS NULL OR v.rechtsgebied LIKE ? ESCAPE '\\')";
const EXACT = "(lower(v.titel) = ? OR lower(coalesce(v.citeertitel, '')) = ? OR lower(coalesce(v.afkorting, '')) = ?) DESC";
/**
 * Next after an exact name: a short title (at most one word more than the query) that holds the query as a whole phrase
 * ("Wet kinderopvang") or starts with it as a compound ("Arbeidstijdenwet"). citeertitel and afkorting are empty in
 * nearly every SRU record, so EXACT rarely fires on a bare subject word, and bm25 rewards long titles that repeat it
 * ("… kinderopvangtoeslag …"). Parameters: the needle, its escaped LIKE prefix, the query's word count.
 */
const NEAR =
  "((instr(' ' || lower(v.titel) || ' ', ' ' || ? || ' ') > 0 OR lower(v.titel) LIKE ? ESCAPE '\\') AND length(trim(v.titel)) - length(replace(trim(v.titel), ' ', '')) <= ?) DESC";
/** Columns an upsert may change, with their new value; SET and WHERE both come from this list, so they cannot drift. */
const V_UPDATE_COLS: readonly (readonly [string, string])[] = [
  ["geldig_tot", "excluded.geldig_tot"],
  ["titel", "excluded.titel"],
  ["citeertitel", "COALESCE(excluded.citeertitel, versions.citeertitel)"],
  ["afkorting", "COALESCE(excluded.afkorting, versions.afkorting)"],
  ["type", "excluded.type"],
  ["authority", "excluded.authority"],
  ["rechtsgebied", "excluded.rechtsgebied"],
  ["overheidsdomein", "excluded.overheidsdomein"],
  ["zicht_vanaf", "excluded.zicht_vanaf"],
  ["toestand_uri", "excluded.toestand_uri"],
  ["xml_url", "excluded.xml_url"],
  ["modified", "excluded.modified"],
];
/**
 * Corrections of one start date share a row, and the last one written stays. That is the newest: the SRU lists them
 * oldest first and stamps them `modified` together (276 groups checked, 2026-12-23), so a build and a catch-up both end on it.
 *
 * The WHERE skips a conflict row that would not change: an UPDATE fires `versions_au` (FTS delete + insert), the cost of a
 * catch-up over unchanged rows. `gen` is part of the conflict key, so an update never writes it. NULL-safe (IS NOT).
 */
const V_UPSERT = `INSERT INTO versions (gen, bwb_id, geldig_vanaf, geldig_tot, titel, citeertitel, afkorting, type, authority,
    rechtsgebied, overheidsdomein, zicht_vanaf, toestand_uri, xml_url, modified)
  VALUES (?, ?, ?, ?, ?, COALESCE(?, (SELECT citeertitel FROM stored_laws WHERE xml_url = ?)), ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (gen, bwb_id, geldig_vanaf) DO UPDATE SET ${V_UPDATE_COLS.map(([c, e]) => `${c} = ${e}`).join(", ")}
  WHERE ${V_UPDATE_COLS.map(([c, e]) => `${c} IS NOT ${e}`).join(" OR ")}`;

interface VersionRow {
  bwb_id: string;
  titel: string;
  citeertitel: string | null;
  afkorting: string | null;
  type: string;
  authority: string | null;
  rechtsgebied: string;
  overheidsdomein: string;
  geldig_vanaf: string;
  geldig_tot: string | null;
  zicht_vanaf: string;
  toestand_uri: string;
  xml_url: string;
  modified: string;
}

function parseList(s: string): string[] {
  try {
    const v: unknown = JSON.parse(s);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function toVersion(r: VersionRow): BwbVersion {
  const v: BwbVersion = {
    bwbId: r.bwb_id,
    titel: r.titel,
    type: r.type,
    rechtsgebied: parseList(r.rechtsgebied),
    overheidsdomein: parseList(r.overheidsdomein),
    geldigVanaf: r.geldig_vanaf,
    geldigTot: r.geldig_tot,
    zichtVanaf: r.zicht_vanaf,
    toestandUri: r.toestand_uri,
    xmlUrl: r.xml_url,
    modified: r.modified,
  };
  if (r.citeertitel) v.citeertitel = r.citeertitel;
  if (r.afkorting) v.afkorting = r.afkorting;
  if (r.authority) v.authority = r.authority;
  return v;
}

function versionParams(gen: number, v: BwbVersion): SqlValue[] {
  return [
    gen,
    v.bwbId,
    v.geldigVanaf,
    v.geldigTot,
    v.titel,
    v.citeertitel ?? null,
    v.xmlUrl,
    v.afkorting ?? null,
    v.type,
    v.authority ?? null,
    JSON.stringify(v.rechtsgebied),
    JSON.stringify(v.overheidsdomein),
    v.zichtVanaf,
    v.toestandUri,
    v.xmlUrl,
    v.modified,
  ];
}

function metaMap(db: SqliteDb): Map<string, string> {
  return new Map(db.prepare("SELECT key, value FROM meta").all<{ key: string; value: string }>().map((r) => [r.key, r.value]));
}

function numberOf(s: string | undefined): number | null {
  return s === undefined ? null : Number(s);
}

function setMeta(db: SqliteDb, key: string, value: string | number): void {
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, String(value));
}

/** One primary-key meta lookup per query, kept apart from the state so search and byBwbId stay self-contained. */
function currentGen(db: SqliteDb): number | null {
  return numberOf(db.prepare("SELECT value FROM meta WHERE key = 'generation'").get<{ value: string }>()?.value);
}

function countRegelingen(db: SqliteDb): number {
  const gen = currentGen(db);
  if (gen === null) return 0;
  return db.prepare("SELECT count(DISTINCT bwb_id) AS n FROM versions WHERE gen = ?").get<{ n: number }>(gen)?.n ?? 0;
}

function readState(db: SqliteDb, now: number, fts: boolean): IndexState {
  const m = metaMap(db);
  const from = m.get("coverage_from");
  const to = m.get("coverage_to");
  const lease = db.prepare("SELECT expires_at FROM lease WHERE id = 1").get<{ expires_at: number }>();
  return {
    available: true,
    fts,
    generation: numberOf(m.get("generation")),
    builtAt: numberOf(m.get("built_at")),
    caughtUpAt: numberOf(m.get("caught_up_at")),
    buildStartedAt: numberOf(m.get("build_started_at")),
    catchUpStartedAt: numberOf(m.get("catch_up_started_at")),
    coverage: from && to ? { from, to } : null,
    building: lease !== undefined && lease.expires_at > now,
  };
}

const UNAVAILABLE: IndexState = {
  available: false,
  fts: false,
  generation: null,
  builtAt: null,
  caughtUpAt: null,
  buildStartedAt: null,
  catchUpStartedAt: null,
  coverage: null,
  building: false,
};

function beginGen(db: SqliteDb, now: number): number {
  return inTransaction(db, () => {
    const cur = currentGen(db);
    // rows of a build that died before its switch
    db.prepare("DELETE FROM versions WHERE gen <> ?").run(cur ?? -1);
    const next = Math.max(lastGen(db), cur ?? 0) + 1;
    setMeta(db, "last_gen", next);
    setMeta(db, "build_started_at", now);
    return next;
  });
}

function lastGen(db: SqliteDb): number {
  return numberOf(db.prepare("SELECT value FROM meta WHERE key = 'last_gen'").get<{ value: string }>()?.value) ?? 0;
}

/**
 * Writes go only to the newest staging generation or the current one (catch-up, merged live answers). A builder that
 * stalled past its lease still holds an older number: another builder began a newer generation and deleted its rows,
 * so whatever it writes now would be a partial set.
 */
function writable(db: SqliteDb, gen: number): boolean {
  return gen > 0 && (gen === lastGen(db) || gen === currentGen(db));
}

function upsertAll(db: SqliteDb, gen: number, vs: readonly BwbVersion[]): boolean {
  const stmt = db.prepare(V_UPSERT);
  return inTransaction(db, () => {
    if (!writable(db, gen)) return false;
    for (const v of vs) stmt.run(...versionParams(gen, v));
    return true;
  });
}

/** Refused (false) unless `gen` is the newest generation begun and newer than the current one: see `writable`. */
function switchGen(db: SqliteDb, gen: number, meta: { builtAt: number; coverageFrom: string }): boolean {
  return inTransaction(db, () => {
    if (gen !== lastGen(db) || gen <= (currentGen(db) ?? 0)) return false;
    setMeta(db, "generation", gen);
    setMeta(db, "built_at", meta.builtAt);
    setMeta(db, "caught_up_at", meta.builtAt);
    setMeta(db, "coverage_from", meta.coverageFrom);
    setMeta(db, "coverage_to", meta.coverageFrom);
    db.prepare("DELETE FROM meta WHERE key = 'build_started_at'").run();
    db.prepare("DELETE FROM versions WHERE gen < ?").run(gen);
    return true;
  });
}

function markCaughtUp(db: SqliteDb, at: number, coverageTo: string): void {
  inTransaction(db, () => {
    setMeta(db, "caught_up_at", at);
    setMeta(db, "coverage_to", coverageTo);
    db.prepare("DELETE FROM meta WHERE key = 'catch_up_started_at'").run();
  });
}

/** Words of free input (letters and digits only): FTS syntax and LIKE wildcards in the input stay plain text. */
function wordsOf(input: string): string[] {
  const words = input.match(WORD) ?? [];
  // AND/OR/NOT/NEAR in capitals are FTS operators someone meant as such: as words they would only narrow the match
  const plain = words.filter((w) => !OPERATORS.has(w));
  return (plain.length > 0 ? plain : words).slice(0, MAX_WORDS);
}

/** Every word, as a prefix ("besluit" also finds "besluiten"); quoted, so no word is read as an operator. */
function ftsMatch(words: readonly string[]): string {
  return words.map((w) => `"${w}"*`).join(" ");
}

function likeArg(word: string): string {
  return `%${word.replace(LIKE_SPECIAL, "\\$&")}%`;
}

function needleOf(input: string): string {
  return input.trim().replace(/\s+/g, " ").toLowerCase();
}

/** EXACT then NEAR parameters for `needle`; `words` is the query's word count. */
function rankParams(needle: string, words: number): SqlValue[] {
  return [needle, needle, needle, needle, `${needle.replace(LIKE_SPECIAL, "\\$&")}%`, words];
}

function filterParams(q: IndexQuery): SqlValue[] {
  const type = q.type ?? null;
  // the stored list is JSON: match one whole element ("Bestuursrecht"), not a substring of another
  const gebied = q.rechtsgebied ? likeArg(JSON.stringify(q.rechtsgebied.trim())) : null;
  return [type, type, gebied, gebied];
}

function searchFts(db: SqliteDb, gen: number, q: IndexQuery, words: readonly string[]): VersionRow[] {
  const sql = `SELECT ${V_COLS} FROM versions_fts JOIN versions v ON v.id = versions_fts.rowid
    WHERE versions_fts MATCH ? AND ${VALID_ON} ${FILTERS}
    ORDER BY ${EXACT}, ${NEAR}, ${BM25_VERSIONS}, length(v.titel) LIMIT ?`;
  const rank = rankParams(needleOf(q.query), words.length);
  return db.prepare(sql).all<VersionRow>(ftsMatch(words), gen, q.peildatum, q.peildatum, ...filterParams(q), ...rank, q.max);
}

const V_HAY = "(v.titel || ' ' || coalesce(v.citeertitel, '') || ' ' || coalesce(v.afkorting, '') || ' ' || v.rechtsgebied || ' ' || v.overheidsdomein || ' ' || coalesce(v.authority, ''))";

/** Without FTS5: every word somewhere in the name/subject columns; exact name first, then a near title, then words in the title. */
function searchLike(db: SqliteDb, gen: number, q: IndexQuery, words: readonly string[]): VersionRow[] {
  const all = words.map(() => `AND ${V_HAY} LIKE ? ESCAPE '\\'`).join(" ");
  const inTitle = words.map(() => "(v.titel LIKE ? ESCAPE '\\')").join(" + ");
  const sql = `SELECT ${V_COLS} FROM versions v WHERE ${VALID_ON} ${FILTERS} ${all}
    ORDER BY ${EXACT}, ${NEAR}, (${inTitle}) DESC, length(v.titel) LIMIT ?`;
  const likes = words.map(likeArg);
  const rank = rankParams(needleOf(q.query), words.length);
  return db.prepare(sql).all<VersionRow>(gen, q.peildatum, q.peildatum, ...filterParams(q), ...likes, ...rank, ...likes, q.max);
}

function search(db: SqliteDb, fts: boolean, q: IndexQuery): BwbVersion[] {
  const gen = currentGen(db);
  const words = wordsOf(q.query);
  if (gen === null || words.length === 0 || q.max < 1) return [];
  return (fts ? searchFts(db, gen, q, words) : searchLike(db, gen, q, words)).map(toVersion);
}

function count(db: SqliteDb, fts: boolean, q: IndexQuery): number {
  const gen = currentGen(db);
  const words = wordsOf(q.query);
  if (gen === null || words.length === 0) return 0;
  const from = fts ? "versions_fts JOIN versions v ON v.id = versions_fts.rowid WHERE versions_fts MATCH ? AND" : "versions v WHERE";
  const all = fts ? "" : words.map(() => `AND ${V_HAY} LIKE ? ESCAPE '\\'`).join(" ");
  const sql = `SELECT COUNT(DISTINCT v.bwb_id) AS n FROM ${from} ${VALID_ON} ${FILTERS} ${all}`;
  const params = [gen, q.peildatum, q.peildatum, ...filterParams(q)];
  const bound = fts ? [ftsMatch(words), ...params] : [...params, ...words.map(likeArg)];
  return db.prepare(sql).get<{ n: number }>(...bound)?.n ?? 0;
}

function byBwbId(db: SqliteDb, id: string, peildatum: string): BwbVersion | undefined {
  const gen = currentGen(db);
  if (gen === null) return undefined;
  const r = db
    .prepare(`SELECT ${V_COLS} FROM versions v WHERE v.bwb_id = ? AND ${VALID_ON} ORDER BY v.geldig_vanaf DESC LIMIT 1`)
    .get<VersionRow>(id, gen, peildatum, peildatum);
  return r ? toVersion(r) : undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// lease

function takeLease(db: SqliteDb, now: number, owner: string, ttlMs: number): boolean {
  return inTransaction(db, () => {
    const held = db.prepare("SELECT owner, expires_at FROM lease WHERE id = 1").get<{ owner: string; expires_at: number }>();
    if (held && held.owner !== owner && held.expires_at > now) return false;
    db.prepare("INSERT OR REPLACE INTO lease (id, owner, expires_at, ttl_ms) VALUES (1, ?, ?, ?)").run(owner, now + ttlMs, ttlMs);
    return true;
  });
}

function renewLease(db: SqliteDb, now: number, owner: string): boolean {
  return db.prepare("UPDATE lease SET expires_at = ? + ttl_ms WHERE id = 1 AND owner = ?").run(now, owner).changes > 0;
}

// ---------------------------------------------------------------------------------------------------------------
// laws and artikelen

const A_COLS = "a.nr, a.label, a.kop, a.pad, a.in_bijlage, a.in_werking, a.bron, a.status, a.leden, a.tekst";
const A_INSERT =
  "INSERT INTO stored_artikelen (xml_url, seq, nr, label, kop, pad, in_bijlage, in_werking, bron, status, leden, tekst) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
const STATUSES: ReadonlySet<string> = new Set<ArtikelStatus>(["geldend", "vervallen", "nog niet in werking"]);
/** Laws past the budget, most recently read kept first; the newest always stays (even if larger than the budget). */
const OVER_BUDGET = `SELECT xml_url FROM (SELECT xml_url,
    SUM(bytes) OVER (ORDER BY read_at DESC, xml_url DESC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS total,
    ROW_NUMBER() OVER (ORDER BY read_at DESC, xml_url DESC) AS rn FROM stored_laws) WHERE total > ? AND rn > 1`;

interface ArtikelRow {
  nr: string;
  label: string;
  kop: string | null;
  pad: string;
  in_bijlage: number;
  in_werking: string | null;
  bron: string | null;
  status: string;
  leden: string;
  tekst: string;
}

function parseLeden(s: string): { nr: string; tekst: string }[] {
  try {
    const v: unknown = JSON.parse(s);
    return Array.isArray(v) ? (v as { nr: string; tekst: string }[]) : [];
  } catch {
    return [];
  }
}

function toArtikel(r: ArtikelRow): Artikel {
  const a: Artikel = {
    nr: r.nr,
    label: r.label,
    pad: r.pad,
    inBijlage: r.in_bijlage === 1,
    status: STATUSES.has(r.status) ? (r.status as ArtikelStatus) : "geldend",
    leden: parseLeden(r.leden),
    tekst: r.tekst,
  };
  if (r.kop) a.kop = r.kop;
  if (r.in_werking) a.inWerking = r.in_werking;
  if (r.bron) a.bron = r.bron;
  return a;
}

function artikelParams(xmlUrl: string, seq: number, a: Artikel, leden: string): SqlValue[] {
  return [xmlUrl, seq, a.nr, a.label, a.kop ?? null, a.pad, a.inBijlage ? 1 : 0, a.inWerking ?? null, a.bron ?? null, a.status, leden, a.tekst];
}

function putLaw(db: SqliteDb, now: number, v: BwbVersion, t: Toestand): void {
  const insert = db.prepare(A_INSERT);
  inTransaction(db, () => {
    db.prepare("DELETE FROM stored_artikelen WHERE xml_url = ?").run(v.xmlUrl);
    let bytes = 0;
    t.artikelen.forEach((a, seq) => {
      const leden = JSON.stringify(a.leden);
      bytes += Buffer.byteLength(a.tekst) + Buffer.byteLength(leden);
      insert.run(...artikelParams(v.xmlUrl, seq, a, leden));
    });
    db.prepare("INSERT OR REPLACE INTO stored_laws (xml_url, bwb_id, titel, citeertitel, geldig_vanaf, geldig_tot, bytes, read_at, zicht_vanaf) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      v.xmlUrl,
      v.bwbId,
      v.titel,
      t.citeertitel ?? null,
      v.geldigVanaf,
      v.geldigTot,
      bytes,
      now,
      v.zichtVanaf || null,
    );
    if (t.citeertitel) db.prepare("UPDATE versions SET citeertitel = ? WHERE xml_url = ? AND citeertitel IS NULL").run(t.citeertitel, v.xmlUrl);
  });
  evict(db, WETTEN_TEXT_MAX_MB);
}

/**
 * read_at orders eviction, so hour precision is plenty; a write per read would take the WAL write lock on every
 * tool call (and make every reader of a shared CACHE_DIR wait on it).
 */
const READ_AT_EVERY_MS = 3_600_000;

function touchLaw(db: SqliteDb, now: number, xmlUrl: string): void {
  // `read_at > now` is a clock that stepped back: rewrite it, or eviction would see the law as read in the future
  db.prepare("UPDATE stored_laws SET read_at = ? WHERE xml_url = ? AND (read_at <= ? OR read_at > ?)").run(now, xmlUrl, now - READ_AT_EVERY_MS, now);
}

function getArtikel(db: SqliteDb, now: number, bwbId: string, xmlUrl: string, nr: string): StoredArtikel | undefined {
  const r = db
    .prepare(`SELECT ${A_COLS}, l.citeertitel AS law_citeertitel FROM stored_artikelen a JOIN stored_laws l ON l.xml_url = a.xml_url AND l.bwb_id = ?
      WHERE a.xml_url = ? AND a.nr = ? COLLATE NOCASE ORDER BY a.in_bijlage, a.seq LIMIT 1`)
    .get<ArtikelRow & { law_citeertitel: string | null }>(bwbId, xmlUrl, nr);
  if (!r) return undefined;
  touchLaw(db, now, xmlUrl);
  return r.law_citeertitel ? { artikel: toArtikel(r), citeertitel: r.law_citeertitel } : { artikel: toArtikel(r) };
}

function getLaw(db: SqliteDb, now: number, bwbId: string, xmlUrl: string): Toestand | undefined {
  const law = db.prepare("SELECT citeertitel FROM stored_laws WHERE xml_url = ? AND bwb_id = ?").get<{ citeertitel: string | null }>(xmlUrl, bwbId);
  if (!law) return undefined;
  const artikelen = db.prepare(`SELECT ${A_COLS} FROM stored_artikelen a WHERE a.xml_url = ? ORDER BY a.seq`).all<ArtikelRow>(xmlUrl).map(toArtikel);
  touchLaw(db, now, xmlUrl);
  return law.citeertitel ? { citeertitel: law.citeertitel, artikelen } : { artikelen };
}

const A_HAY = "(coalesce(a.kop, '') || ' ' || a.tekst)";

function searchArtikelen(db: SqliteDb, fts: boolean, bwbId: string, xmlUrl: string, input: string): Artikel[] {
  const words = wordsOf(input);
  if (words.length === 0) return [];
  const law = "JOIN stored_laws l ON l.xml_url = a.xml_url AND l.bwb_id = ?";
  if (fts) {
    // a law's rows were inserted in one transaction, so their ids are one range: bounding the rowid keeps MATCH from
    // walking every law's hits before the xml_url filter (EXPLAIN: `INDEX 0:M2><`); the xml_url test stays for exactness
    const sql = `SELECT ${A_COLS} FROM stored_artikelen_fts JOIN stored_artikelen a ON a.id = stored_artikelen_fts.rowid ${law}
      WHERE stored_artikelen_fts MATCH ? AND stored_artikelen_fts.rowid BETWEEN (SELECT min(id) FROM stored_artikelen WHERE xml_url = ?)
        AND (SELECT max(id) FROM stored_artikelen WHERE xml_url = ?) AND a.xml_url = ? ORDER BY a.seq`;
    return db.prepare(sql).all<ArtikelRow>(bwbId, ftsMatch(words), xmlUrl, xmlUrl, xmlUrl).map(toArtikel);
  }
  const all = words.map(() => `AND ${A_HAY} LIKE ? ESCAPE '\\'`).join(" ");
  const sql = `SELECT ${A_COLS} FROM stored_artikelen a ${law} WHERE a.xml_url = ? ${all} ORDER BY a.seq`;
  return db.prepare(sql).all<ArtikelRow>(bwbId, xmlUrl, ...words.map(likeArg)).map(toArtikel);
}

type HitRow = ArtikelRow & { bwb_id: string; law_titel: string; geldig_vanaf: string; xml_url: string; zicht_vanaf: string | null };

function toHit(r: HitRow): ArtikelHit {
  const hit: ArtikelHit = { bwbId: r.bwb_id, titel: r.law_titel, geldigVanaf: r.geldig_vanaf, xmlUrl: r.xml_url, artikel: toArtikel(r) };
  if (r.zicht_vanaf) hit.zichtVanaf = r.zicht_vanaf;
  return hit;
}

/**
 * The stored versions that may answer for a date: in force by their stored dates, and no newer stored version of the
 * regeling started by then (the stored end date of a version read while it was open-ended stays empty). Of the
 * corrections of one start date the highest number: their URLs differ only in it (`…_9.xml`, `…_10.xml`), so the
 * longer URL is the later one, then the greater.
 */
const LAWS_ON = `SELECT l.xml_url FROM stored_laws l WHERE l.geldig_vanaf <= ? AND (l.geldig_tot IS NULL OR l.geldig_tot >= ?)
  AND NOT EXISTS (SELECT 1 FROM stored_laws n WHERE n.bwb_id = l.bwb_id AND n.geldig_vanaf > l.geldig_vanaf AND n.geldig_vanaf <= ?)
  AND NOT EXISTS (SELECT 1 FROM stored_laws c WHERE c.bwb_id = l.bwb_id AND c.geldig_vanaf = l.geldig_vanaf
    AND (length(c.xml_url), c.xml_url) > (length(l.xml_url), l.xml_url))`;

function searchAll(db: SqliteDb, fts: boolean, input: string, max: number, peildatum: string): ArtikelHit[] {
  const words = wordsOf(input);
  if (words.length === 0 || max < 1) return [];
  const cols = `${A_COLS}, l.bwb_id, coalesce(l.citeertitel, l.titel) AS law_titel, l.geldig_vanaf, l.xml_url, l.zicht_vanaf`;
  const on = [peildatum, peildatum, peildatum];
  if (fts) {
    // rank and cut inside FTS, then join only those: a common word hits tens of thousands of artikelen. The limit can
    // go first because every FTS row has its artikel (triggers) and its law (written and evicted in one transaction).
    // `+rowid`: a list FTS5 sees makes it run MATCH once for every rowid in it
    const sql = `SELECT ${cols} FROM (SELECT rowid AS id, bm25(stored_artikelen_fts, 2, 1) AS score FROM stored_artikelen_fts
      WHERE stored_artikelen_fts MATCH ? AND +rowid IN (SELECT id FROM stored_artikelen WHERE xml_url IN (${LAWS_ON}))
      ORDER BY score, rowid LIMIT ?) h JOIN stored_artikelen a ON a.id = h.id JOIN stored_laws l ON l.xml_url = a.xml_url
      ORDER BY h.score, h.id`;
    return db.prepare(sql).all<HitRow>(ftsMatch(words), ...on, max).map(toHit);
  }
  const all = words.map(() => `${A_HAY} LIKE ? ESCAPE '\\'`).join(" AND ");
  const sql = `SELECT ${cols} FROM stored_artikelen a JOIN stored_laws l ON l.xml_url = a.xml_url WHERE ${all} AND a.xml_url IN (${LAWS_ON})
    ORDER BY l.read_at DESC, a.seq LIMIT ?`;
  return db.prepare(sql).all<HitRow>(...words.map(likeArg), ...on, max).map(toHit);
}

function evict(db: SqliteDb, maxMb: number): void {
  inTransaction(db, () => {
    const doomed = db.prepare(OVER_BUDGET).all<{ xml_url: string }>(maxMb * MB);
    const delArtikelen = db.prepare("DELETE FROM stored_artikelen WHERE xml_url = ?");
    const delLaw = db.prepare("DELETE FROM stored_laws WHERE xml_url = ?");
    for (const d of doomed) {
      delArtikelen.run(d.xml_url);
      delLaw.run(d.xml_url);
    }
  });
}

// ---------------------------------------------------------------------------------------------------------------
// service

const state = Effect.fn("wetten.db.state")(function* (st: St): Effect.fn.Return<IndexState> {
  const s = yield* withDb(st, UNAVAILABLE, readState);
  return s.available || st.failure === undefined ? s : { ...s, reason: st.failure };
});

const closeIndex = Effect.fn("wetten.db.close")(
  function* (st: St): Effect.fn.Return<void> {
    closeHandle(st);
  },
  (effect, st) => effect.pipe(Semaphore.withPermit(st.lock), Effect.uninterruptible),
);

function make(st: St): IndexDb {
  return {
    state: () => state(st),
    beginGeneration: () => withDb(st, 0, beginGen),
    markCatchUpStarted: (at) => withDb(st, undefined, (db) => setMeta(db, "catch_up_started_at", at)),
    upsertVersions: (gen, vs) => withDb(st, false, (db) => upsertAll(db, gen, vs)),
    switchGeneration: (gen, meta) => withDb(st, false, (db) => switchGen(db, gen, meta)),
    markCaughtUp: (at, coverageTo) => withDb(st, undefined, (db) => markCaughtUp(db, at, coverageTo)),
    regelingen: () => withDb(st, 0, countRegelingen),
    search: (q) => withDb<BwbVersion[]>(st, [], (db, _now, fts) => search(db, fts, q)),
    count: (q) => withDb(st, 0, (db, _now, fts) => count(db, fts, q)),
    byBwbId: (id, peildatum) => withDb<BwbVersion | undefined>(st, undefined, (db) => byBwbId(db, id, peildatum)),
    takeLease: (owner, ttlMs) => withDb(st, false, (db, now) => takeLease(db, now, owner, ttlMs)),
    renewLease: (owner) => withDb(st, false, (db, now) => renewLease(db, now, owner)),
    releaseLease: (owner) => withDb(st, undefined, (db) => void db.prepare("DELETE FROM lease WHERE id = 1 AND owner = ?").run(owner)),
    putLaw: (v, t) => withDb(st, undefined, (db, now) => putLaw(db, now, v, t)),
    getLaw: (bwbId, xmlUrl) => withDb<Toestand | undefined>(st, undefined, (db, now) => getLaw(db, now, bwbId, xmlUrl)),
    getArtikel: (bwbId, xmlUrl, nr) => withDb<StoredArtikel | undefined>(st, undefined, (db, now) => getArtikel(db, now, bwbId, xmlUrl, nr)),
    searchArtikelen: (bwbId, xmlUrl, words) => withDb<Artikel[]>(st, [], (db, _now, fts) => searchArtikelen(db, fts, bwbId, xmlUrl, words)),
    searchAllArtikelen: (words, max, peildatum) => withDb<ArtikelHit[]>(st, [], (db, _now, fts) => searchAll(db, fts, words, max, peildatum)),
    evictLaws: (maxMb) => withDb(st, undefined, (db) => evict(db, maxMb)),
    close: () => closeIndex(st),
  };
}

/** A fresh index over <CACHE_DIR>/wetten-index.db; nothing is opened until the first call. Use `indexDb` instead. */
export const openIndexDb = Effect.fn("wetten.db.open")(function* (options: IndexOptions = {}): Effect.fn.Return<IndexDb, never, SqliteFiles | AppConfig> {
  const config = yield* AppConfig;
  const st: St = {
    file: join(config.cacheDir, INDEX_FILE),
    cacheDir: config.cacheDir,
    files: yield* SqliteFiles,
    disabled: config.cacheDisabled,
    allowFts: options.fts !== false,
    lock: yield* Semaphore.make(1),
    db: undefined,
    retryAt: 0,
    fts: false,
    identity: undefined,
    failure: undefined,
  };
  return make(st);
});

/**
 * The process's index (one handle per process, kept in `Memo` for good: no new service tag, so `ToolServices` stays
 * source-agnostic). The handle is never closed explicitly; WAL keeps the file consistent when the process exits.
 */
export const indexDb = Effect.fn("wetten.db.shared")(function* (): Effect.fn.Return<IndexDb, never, SqliteFiles | AppConfig | Memo> {
  const memo = yield* Memo;
  return yield* memo.get("wetten:index-db", Number.POSITIVE_INFINITY, openIndexDb());
});
