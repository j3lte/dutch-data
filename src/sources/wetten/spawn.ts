/**
 * The one-shot CLI's route to an index build: a detached `dutch-data wetten index --quiet` child. The CLI answers live
 * and exits at once; the child outlives it, builds under the lease and exits. `stdio: "ignore"` because stdout belongs
 * to the CLI's result (and to the stdio transport in general). node:child_process works unchanged on Node and Bun.
 *
 * The spawner is a `Context.Reference` (default: the real spawn), so handlers need no extra service and tests provide
 * a recorder instead of starting processes.
 */
import { spawn } from "node:child_process";
import { Context, Effect } from "effect";

export type Spawner = (command: string, args: readonly string[]) => Effect.Effect<boolean>;

/**
 * Under `bun test` argv[1] is the test file: spawning `bun <file>.test.ts wetten index` would run that file again.
 * Tests inject a recorder; this is the safety net for one that forgets.
 */
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;

function detachedSpawn(command: string, args: readonly string[]): Effect.Effect<boolean> {
  if (TEST_FILE.test(args[0] ?? "")) return Effect.succeed(false);
  return Effect.try({
    try: () => {
      const child = spawn(command, [...args], { detached: true, stdio: "ignore", env: process.env });
      // a failed exec (ENOENT, EACCES) arrives as an 'error' event; unhandled it would crash this process
      child.on("error", () => undefined);
      child.unref();
      return true;
    },
    catch: (e) => e,
  }).pipe(
    Effect.catch((e) => Effect.logWarning("could not start the wetten index child").pipe(Effect.annotateLogs({ error: String(e) }), Effect.as(false))),
  );
}

export const SpawnChild = Context.Reference<Spawner>("dutch-data/wetten/SpawnChild", { defaultValue: () => detachedSpawn });

/** What the child runs: a full build, or `catchUp` (which falls through to a full build when one is due). */
export type ChildTask = "build" | "catch-up";

/**
 * Starts `<executable> <entry script> wetten index --quiet` (plus `--catch-up` for a catch-up), detached. False when
 * nothing could be started.
 */
export const spawnIndexChild = Effect.fn("wetten.spawnIndexChild")(function* (task: ChildTask = "build"): Effect.fn.Return<boolean> {
  const entry = process.argv[1];
  if (!entry) return false;
  const spawner = yield* SpawnChild;
  const args = [entry, "wetten", "index", "--quiet"];
  if (task === "catch-up") args.push("--catch-up");
  return yield* spawner(process.execPath, args);
});
