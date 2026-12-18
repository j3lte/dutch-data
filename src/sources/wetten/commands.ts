/**
 * `dutch-data wetten index [--quiet] [--catch-up]`: a full build (or the daily catch-up) of the wetten index, in the
 * foreground. It is what the one-shot CLI's detached child runs (spawn.ts, `--quiet`), and what a person runs to build
 * the index by hand (also under `WETTEN_INDEX=off`, which only stops automatic runs). It runs the indexer directly,
 * never ensureIndex: this process is the build.
 *
 * Progress per page goes to stderr through the logger (the CLI logs warn and up by default, so the command raises the
 * level to info unless LOG_LEVEL is set); the summary is the CLI result on stdout. `--quiet`: neither. Another
 * process holding the lease is not an error: one warning line, exit 0. A failed run is exit 1, its cause logged above.
 */
import { join } from "node:path";
import { Clock, Effect, References } from "effect";
import { AppConfig } from "../../core/config.ts";
import { inputError, ToolInputError } from "../../core/errors.ts";
import type { SourceCommandEntry, ToolServices } from "../../core/tool.ts";
import { INDEX_FILE, indexDb } from "./index-db.ts";
import { buildIndex, type CatchUpResult, catchUp, indexOwner } from "./indexer.ts";

const USAGE = `dutch-data wetten index [--quiet] [--catch-up]

Builds the local wetten index (<CACHE_DIR>/wetten-index.db: every regeling in force today, from the BWB SRU) in the
foreground. Progress on stderr, the summary on stdout. Exit 0 when built or when another process is building, 1 on
failure.

  --quiet     no progress and no summary (the index child the CLI starts)
  --catch-up  only the changes since the last catch-up; a full build when there is no index or a rebuild is due`;

interface IndexArgs {
  quiet: boolean;
  catchUp: boolean;
  help: boolean;
}

const FLAGS = new Map<string, keyof IndexArgs>([
  ["--quiet", "quiet"],
  ["--catch-up", "catchUp"],
  ["--help", "help"],
  ["-h", "help"],
]);

function parseIndexArgs(args: readonly string[]): IndexArgs | ToolInputError {
  const parsed: IndexArgs = { quiet: false, catchUp: false, help: false };
  for (const arg of args) {
    const key = FLAGS.get(arg);
    if (!key) return inputError(`${arg.startsWith("-") ? "unknown flag" : "unexpected argument"} ${arg}\n\n${USAGE}`);
    parsed[key] = true;
  }
  return parsed;
}

/** Why the index file cannot be used, naming it: exit 1, never "busy". */
const unavailable = Effect.fn("wetten.indexUnavailable")(function* (cacheDir: string): Effect.fn.Return<never, ToolInputError, ToolServices> {
  const st = yield* (yield* indexDb()).state();
  return yield* inputError(`wetten index unavailable: cannot use ${join(cacheDir, INDEX_FILE)}${st.reason ? ` (${st.reason})` : ""}`);
});

/** The summary line: regelingen in the current generation, the generation and the time taken. */
const summary = Effect.fn("wetten.indexSummary")(function* (startedAt: number) {
  const db = yield* indexDb();
  const st = yield* db.state();
  const seconds = Math.round(((yield* Clock.currentTimeMillis) - startedAt) / 1000);
  return `index: ${yield* db.regelingen()} regelingen, generatie ${st.generation ?? 0}, ${seconds} s`;
});

const indexCommand = Effect.fn("wetten.indexCommand")(function* (args: readonly string[]): Effect.fn.Return<string, ToolInputError, ToolServices> {
  const opts = parseIndexArgs(args);
  if (opts instanceof ToolInputError) return yield* opts;
  if (opts.help) return USAGE;
  const config = yield* AppConfig;
  if (config.cacheDisabled) return yield* inputError("the wetten index lives in the cache directory: unset CACHE_DISABLED to build it");
  const startedAt = yield* Clock.currentTimeMillis;
  const owner = yield* indexOwner();
  // by hand the retry guard does not apply; the CLI's child (`--quiet`) is an automatic run and keeps it
  const run: Effect.Effect<CatchUpResult, never, ToolServices> = opts.catchUp ? catchUp(owner, { force: !opts.quiet }) : buildIndex(owner);
  const progress = opts.quiet || config.logLevelSet ? run : run.pipe(Effect.provideService(References.MinimumLogLevel, "Info"));
  const result = yield* progress;
  if (result === "failed") return yield* inputError("wetten index failed (the cause is in the log above)");
  if (result === "unavailable") return yield* unavailable(config.cacheDir);
  if (result === "busy") {
    yield* Effect.logWarning("wetten index: another process is building the index; this run does nothing");
    return "";
  }
  return opts.quiet ? "" : yield* summary(startedAt);
});

export const commands: ReadonlyMap<string, SourceCommandEntry> = new Map([
  ["index", { summary: "Build or catch up the local wetten metadata index (runs in the background on its own)", run: indexCommand }],
]);
