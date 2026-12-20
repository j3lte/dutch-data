/**
 * Cache measurement replay (issue #87): runs a fixed list of CLI calls against a throwaway cache directory, pass after
 * pass, and reports per source what the cache did: upstream requests, misses by reason, values not stored, prunes,
 * stale serves, and what the cache files hold afterwards. Live upstream requests, strictly one call at a time.
 * Never in CI, never part of `bun test`.
 *
 *   bun scripts/cache-replay.ts [--cache-dir <dir>] [--passes 2] [--only cbs,politie] [--limit <n>]
 *                               [--out report.json] [--dry-run]
 *
 * Calls: the `check` commands of every case in evals/tasks.json, the `calls` of scripts/cache-replay-calls.json, and
 * `wetten text <name>` for each of its `laws`. `--cache-dir` defaults to a new temp directory, never the real cache.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { openDb } from "../src/db/index.ts";
import { loadSets } from "./evals/sets.ts";
import { loadTasks } from "./evals/tasks.ts";

const root = join(import.meta.dirname, "..");
const CALL_TIMEOUT_MS = 180_000;
const SETUP_TIMEOUT_MS = 30 * 60_000;
const INDEX_BUDGET_MB = 200;
const MB = 1024 * 1024;

// ---------------------------------------------------------------------------------------------------------------
// types

type Argv = string[];

/** Counts for one source, summed over the log lines (or calls) they came from. */
interface SourceCounts {
  calls: number;
  http: number;
  misses: Record<string, number>;
  notStored: Record<string, number>;
  tooLarge: number;
  prunes: number;
  overBudgetPrunes: number;
  overBudgetRows: number;
  staleServes: number;
  failed: number;
}

type Counts = Record<string, SourceCounts>;

interface CallResult {
  argv: Argv;
  exit: number | null;
  ms: number;
  timedOut: boolean;
  counts: Counts;
  stderrHead?: string;
}

interface Run {
  exit: number | null;
  ms: number;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

interface EntryRow {
  key: string;
  bytes: number;
  raw_bytes: number;
  codec: string;
  ttl_s: number;
  stale_s: number;
}

interface TtlRow {
  ttl_s: number;
  n: number;
  bytes: number;
}

interface SourceDb {
  source: string;
  count: number;
  bytes: number;
  largest: EntryRow[];
  ttl: TtlRow[];
}

interface LawRow {
  bwb_id: string;
  titel: string;
  bytes: number;
}

interface IndexDb {
  laws: LawRow[];
  lawBytes: number;
  files: Record<string, number>;
}

interface PassReport {
  pass: number;
  calls: CallResult[];
  bySource: Counts;
  stats: unknown;
  dbs: SourceDb[];
  index: IndexDb | undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// calls

function readReplayFile(): { calls: Argv[]; laws: string[] } {
  const data = JSON.parse(readFileSync(join(import.meta.dirname, "cache-replay-calls.json"), "utf8")) as { calls?: Argv[]; laws?: string[] };
  return { calls: data.calls ?? [], laws: data.laws ?? [] };
}

function taskChecks(): Argv[] {
  const sets = loadSets(root);
  const loaded = loadTasks(root, [...[...sets.triggers.values()].flat(), ...sets.routing]);
  const errors = [...sets.errors, ...loaded.errors];
  if (errors.length > 0) throw new Error(errors.join("\n"));
  return loaded.tasks.flatMap((t) => t.check);
}

function allCalls(): Argv[] {
  const file = readReplayFile();
  return [...taskChecks(), ...file.calls, ...file.laws.map((name) => ["wetten", "text", name])];
}

function selectCalls(calls: Argv[], only: string[] | undefined, limit: number | undefined): Argv[] {
  const kept = only ? calls.filter((c) => only.includes(c[0] ?? "")) : calls;
  return limit === undefined ? kept : kept.slice(0, limit);
}

// ---------------------------------------------------------------------------------------------------------------
// running

function runMain(argv: Argv, cacheDir: string, timeoutMs: number): Run {
  const started = Date.now();
  const r = spawnSync(process.execPath, ["src/main.ts", ...argv], {
    cwd: root,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, CACHE_DIR: cacheDir, LOG_LEVEL: "debug" },
  });
  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  return { exit: r.status, ms: Date.now() - started, timedOut, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

// ---------------------------------------------------------------------------------------------------------------
// log parsing

function emptyCounts(): SourceCounts {
  return { calls: 0, http: 0, misses: {}, notStored: {}, tooLarge: 0, prunes: 0, overBudgetPrunes: 0, overBudgetRows: 0, staleServes: 0, failed: 0 };
}

function countsFor(all: Counts, source: string): SourceCounts {
  return (all[source] ??= emptyCounts());
}

/** `key=value` fields of a log line (values JSON-quoted when they hold whitespace); the first of a key wins. */
function fieldsOf(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of line.matchAll(/(?:^|\s)(\w+)=("(?:[^"\\]|\\.)*"|\S*)/g)) {
    const [, key, raw] = m;
    if (key === undefined || raw === undefined || key in out) continue;
    out[key] = raw.startsWith('"') ? (JSON.parse(raw) as string) : raw;
  }
  return out;
}

/** The message of a log line: after `<iso> <LEVEL> `, up to the first ` key=`. */
function messageOf(line: string): string {
  const rest = line.split(" ").slice(2).join(" ");
  const at = rest.search(/\s\w+=/);
  return at < 0 ? rest : rest.slice(0, at);
}

function bump(into: Record<string, number>, key: string): void {
  into[key] = (into[key] ?? 0) + 1;
}

function countPruned(c: SourceCounts, f: Record<string, string>): void {
  c.prunes++;
  const over = Number(f["overBudget"] ?? 0);
  if (over > 0) {
    c.overBudgetPrunes++;
    c.overBudgetRows += over;
  }
}

function countLine(all: Counts, line: string): void {
  const f = fieldsOf(line);
  // every line we count carries its source; other debug lines don't
  if (f["source"] === undefined) return;
  const c = countsFor(all, f["source"]);
  const reason = f["reason"] ?? "?";
  switch (messageOf(line)) {
    case "http":
      c.http++;
      break;
    case "cache miss":
      bump(c.misses, reason);
      break;
    case "cache value not stored":
      bump(c.notStored, reason);
      break;
    case "cache value larger than maxMb, not stored":
      c.tooLarge++;
      break;
    case "cache pruned":
      countPruned(c, f);
      break;
    case "serving stale cache entry":
      c.staleServes++;
      break;
  }
}

function parseLog(stderr: string): Counts {
  const all: Counts = {};
  for (const line of stderr.split("\n")) if (line.includes(" DEBUG ") || line.includes(" INFO ")) countLine(all, line);
  return all;
}

function addRecord(into: Record<string, number>, from: Record<string, number>): void {
  for (const [k, n] of Object.entries(from)) into[k] = (into[k] ?? 0) + n;
}

function addCounts(into: SourceCounts, from: SourceCounts): void {
  into.calls += from.calls;
  into.http += from.http;
  addRecord(into.misses, from.misses);
  addRecord(into.notStored, from.notStored);
  into.tooLarge += from.tooLarge;
  into.prunes += from.prunes;
  into.overBudgetPrunes += from.overBudgetPrunes;
  into.overBudgetRows += from.overBudgetRows;
  into.staleServes += from.staleServes;
  into.failed += from.failed;
}

function mergeCounts(parts: Counts[]): Counts {
  const all: Counts = {};
  for (const part of parts) for (const [source, c] of Object.entries(part)) addCounts(countsFor(all, source), c);
  return all;
}

function totalHttp(counts: Counts): number {
  return Object.values(counts).reduce((n, c) => n + c.http, 0);
}

function sum(rec: Record<string, number>): number {
  return Object.values(rec).reduce((n, v) => n + v, 0);
}

// ---------------------------------------------------------------------------------------------------------------
// one call, one pass

function failedRun(r: Run): boolean {
  return r.exit !== 0 || r.timedOut;
}

function callResult(argv: Argv, r: Run): CallResult {
  const counts = parseLog(r.stderr);
  const own = countsFor(counts, argv[0] ?? "?");
  own.calls++;
  if (failedRun(r)) own.failed++;
  const result: CallResult = { argv, exit: r.exit, ms: r.ms, timedOut: r.timedOut, counts };
  if (failedRun(r)) result.stderrHead = r.stderr.slice(0, 300);
  return result;
}

function runCall(argv: Argv, cacheDir: string): CallResult {
  const r = runMain(argv, cacheDir, CALL_TIMEOUT_MS);
  const result = callResult(argv, r);
  const tag = failedRun(r) ? `FAIL(${r.timedOut ? "timeout" : r.exit})` : "ok";
  console.error(`  ${tag} ${(r.ms / 1000).toFixed(1)}s http=${totalHttp(result.counts)} ${argv.join(" ").slice(0, 100)}`);
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// what the cache holds

function cacheStats(cacheDir: string): unknown {
  const r = runMain(["cache", "stats"], cacheDir, CALL_TIMEOUT_MS);
  try {
    return JSON.parse(r.stdout);
  } catch {
    return { error: `cache stats gave no JSON: ${(r.stdout + r.stderr).slice(0, 300)}` };
  }
}

async function sourceDb(file: string, source: string): Promise<SourceDb | undefined> {
  const db = await openDb(file);
  try {
    const total = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS b FROM entries").get<{ n: number; b: number }>();
    const largest = db
      .prepare("SELECT key, bytes, raw_bytes, codec, (fresh_until - fetched_at)/1000 AS ttl_s, (stale_until - fetched_at)/1000 AS stale_s FROM entries ORDER BY bytes DESC LIMIT 5")
      .all<EntryRow>();
    const ttl = db
      .prepare("SELECT ttl_s, COUNT(*) AS n, SUM(bytes) AS bytes FROM (SELECT (fresh_until - fetched_at)/1000 AS ttl_s, bytes FROM entries) GROUP BY ttl_s ORDER BY bytes DESC")
      .all<TtlRow>();
    return { source, count: total?.n ?? 0, bytes: total?.b ?? 0, largest, ttl };
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

async function sourceDbs(cacheDir: string): Promise<SourceDb[]> {
  const files = readdirSync(cacheDir).filter((f) => f.endsWith(".db") && f !== "wetten-index.db").sort();
  const dbs = await Promise.all(files.map((f) => sourceDb(join(cacheDir, f), f.slice(0, -3))));
  return dbs.filter((d): d is SourceDb => d !== undefined);
}

function fileSizes(cacheDir: string, name: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const suffix of ["", "-wal", "-shm"]) {
    const p = join(cacheDir, name + suffix);
    if (existsSync(p)) out[name + suffix] = statSync(p).size;
  }
  return out;
}

async function indexDb(cacheDir: string): Promise<IndexDb | undefined> {
  const file = join(cacheDir, "wetten-index.db");
  if (!existsSync(file)) return undefined;
  const db = await openDb(file);
  try {
    const laws = db.prepare("SELECT bwb_id, titel, bytes FROM laws ORDER BY bytes DESC").all<LawRow>();
    const lawBytes = db.prepare("SELECT COALESCE(SUM(bytes), 0) AS b FROM laws").get<{ b: number }>()?.b ?? 0;
    return { laws, lawBytes, files: fileSizes(cacheDir, "wetten-index.db") };
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------------------------------------------
// text report

function mb(bytes: number): string {
  return (bytes / MB).toFixed(2);
}

function kb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function rec(r: Record<string, number>): string {
  const parts = Object.entries(r).map(([k, n]) => `${k}:${n}`);
  return parts.length === 0 ? "-" : parts.join(" ");
}

function sourceLine(source: string, c: SourceCounts): string {
  const misses = `misses ${sum(c.misses)} (${rec(c.misses)})`;
  const stored = `not stored ${sum(c.notStored) + c.tooLarge} (${rec({ ...c.notStored, ...(c.tooLarge ? { tooLarge: c.tooLarge } : {}) })})`;
  const prunes = `prunes ${c.prunes} (over budget ${c.overBudgetPrunes}, ${c.overBudgetRows} rows)`;
  return `${source.padEnd(11)} calls ${c.calls}  http ${c.http}  ${misses}  ${stored}  ${prunes}  stale ${c.staleServes}  failed ${c.failed}`;
}

function printCounts(counts: Counts): void {
  for (const [source, c] of Object.entries(counts).sort(([a], [b]) => a.localeCompare(b))) console.log(sourceLine(source, c));
}

function printStats(stats: unknown): void {
  const sources = (stats as { sources?: Array<Record<string, unknown>> } | undefined)?.sources;
  if (!sources) return console.log(`cache stats: ${JSON.stringify(stats)}`);
  console.log("cache stats:");
  for (const s of sources) console.log(`  ${String(s["source"]).padEnd(11)} entries ${s["entries"]}  bodyBytes ${s["bodyBytes"]}  bytes ${s["bytes"]}  maxMb ${s["maxMb"]}`);
}

function printSourceDb(d: SourceDb): void {
  console.log(`\n${d.source}.db: ${d.count} entries, ${mb(d.bytes)} MB`);
  console.log("  largest entries (key, bytes, raw_bytes, codec, ttl_s, stale_s):");
  for (const e of d.largest) console.log(`    ${e.key.slice(0, 80)}  ${e.bytes}  ${e.raw_bytes}  ${e.codec}  ${e.ttl_s}  ${e.stale_s}`);
  console.log(`  ttl histogram (ttl_s: count, bytes): ${d.ttl.map((t) => `${t.ttl_s}: ${t.n}, ${t.bytes}`).join(" | ")}`);
}

function printIndex(i: IndexDb | undefined): void {
  if (!i) return console.log("\nwetten-index.db: none");
  console.log(`\nwetten-index.db laws (${i.laws.length}), ${mb(i.lawBytes)} MB of ${INDEX_BUDGET_MB} MB:`);
  for (const l of i.laws) console.log(`  ${l.bwb_id}  ${kb(l.bytes).padStart(12)}  ${l.titel.slice(0, 70)}`);
  console.log(`  files: ${Object.entries(i.files).map(([f, n]) => `${f} ${mb(n)} MB`).join(", ")}`);
}

function printPass(p: PassReport): void {
  console.log(`\n=== pass ${p.pass} ===`);
  printCounts(p.bySource);
  console.log("");
  printStats(p.stats);
  for (const d of p.dbs) printSourceDb(d);
  printIndex(p.index);
}

function repeated(p: PassReport): CallResult[] {
  return p.calls.filter((c) => totalHttp(c.counts) > 0);
}

function printRepeats(p: PassReport): void {
  const again = repeated(p);
  console.log(`\n=== pass ${p.pass}: calls that went upstream again (${again.length} of ${p.calls.length}) ===`);
  for (const c of again) {
    const misses = mergeCounts([c.counts]);
    const reasons = Object.fromEntries(Object.entries(misses).map(([s, v]) => [s, rec(v.misses)]));
    console.log(`  http ${totalHttp(c.counts)}  ${c.argv.join(" ").slice(0, 90)}  misses ${JSON.stringify(reasons)}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// main

interface Setup {
  exit: number | null;
  ms: number;
  http: number;
  counts: Counts;
  stderrHead?: string;
}

function runSetup(cacheDir: string): Setup {
  console.error("setup: wetten index");
  const r = runMain(["wetten", "index"], cacheDir, SETUP_TIMEOUT_MS);
  const counts = parseLog(r.stderr);
  const setup: Setup = { exit: r.exit, ms: r.ms, http: totalHttp(counts), counts };
  if (failedRun(r)) setup.stderrHead = r.stderr.slice(0, 300);
  console.log(`setup wetten index: exit ${r.exit}, ${(r.ms / 1000).toFixed(0)}s, upstream requests ${setup.http}${failedRun(r) ? ` (failed: ${setup.stderrHead})` : ""}`);
  return setup;
}

async function runPass(pass: number, calls: Argv[], cacheDir: string): Promise<PassReport> {
  console.error(`pass ${pass}`);
  const results = calls.map((argv) => runCall(argv, cacheDir));
  const bySource = mergeCounts(results.map((r) => r.counts));
  return { pass, calls: results, bySource, stats: cacheStats(cacheDir), dbs: await sourceDbs(cacheDir), index: await indexDb(cacheDir) };
}

interface Options {
  cacheDir: string | undefined;
  passes: number;
  only: string[] | undefined;
  limit: number | undefined;
  out: string | undefined;
  dryRun: boolean;
}

function options(argv: readonly string[]): Options {
  const { values } = parseArgs({
    args: [...argv],
    strict: true,
    options: {
      "cache-dir": { type: "string" },
      passes: { type: "string", default: "2" },
      only: { type: "string" },
      limit: { type: "string" },
      out: { type: "string" },
      "dry-run": { type: "boolean", default: false },
    },
  });
  return {
    cacheDir: values["cache-dir"],
    passes: Number(values.passes),
    only: values.only?.split(",").map((s) => s.trim()).filter(Boolean),
    limit: values.limit === undefined ? undefined : Number(values.limit),
    out: values.out,
    dryRun: values["dry-run"] ?? false,
  };
}

async function main(argv: readonly string[]): Promise<number> {
  const opts = options(argv);
  const calls = selectCalls(allCalls(), opts.only, opts.limit);
  if (opts.dryRun) {
    for (const c of calls) console.log(c.join(" "));
    console.log(`${calls.length} calls`);
    return 0;
  }
  // never the user's real cache: a fresh temp directory unless one is given
  const cacheDir = opts.cacheDir ?? mkdtempSync(join(tmpdir(), "dd-cache-replay-"));
  console.error(`cache dir: ${cacheDir}`);
  console.log(`cache dir: ${cacheDir}, ${calls.length} calls, ${opts.passes} passes`);
  const setup = runSetup(cacheDir);
  const passes: PassReport[] = [];
  for (let n = 1; n <= opts.passes; n++) passes.push(await runPass(n, calls, cacheDir));
  for (const p of passes) printPass(p);
  for (const p of passes.slice(1)) printRepeats(p);
  if (opts.out) writeFileSync(opts.out, JSON.stringify({ cacheDir, calls, setup, passes }, null, 2));
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
