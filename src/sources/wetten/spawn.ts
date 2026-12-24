/**
 * The one-shot CLI's route to an index build: a detached `dutch-data wetten index --quiet` child. The CLI answers live
 * and exits at once; the child outlives it, builds under the lease and exits. `stdio: "ignore"` because stdout belongs
 * to the CLI's result (and to the stdio transport in general). node:child_process works unchanged on Node and Bun.
 *
 * Starting a process is opt-in: `SpawnChild` (a `Context.Reference`) starts nothing by default, and only src/main.ts
 * passes `processSpawner` (to `cliMain`, which provides it). The child is `process.argv[1]` again, which is the CLI only when main.ts is the entry
 * point: a script or test that imports the source would otherwise start itself, and each copy the next ones.
 */
import { spawn } from "node:child_process";
import { Context, Effect } from "effect";
import { withoutSecrets } from "../../core/config.ts";

export type Spawner = (command: string, args: readonly string[]) => Effect.Effect<boolean>;

/** Set in the index child's environment. A process that has it never starts another, whatever its entry point does. */
export const INDEX_CHILD_ENV = "DUTCH_DATA_INDEX_CHILD";

/** The real spawner, for the CLI entry point; `env` is this process's environment. */
export function processSpawner(env: Record<string, string | undefined>): Spawner {
  return (command, args) => {
    if (env[INDEX_CHILD_ENV]) return Effect.succeed(false);
    return Effect.try({
      try: () => {
        const child = spawn(command, [...args], { detached: true, stdio: "ignore", env: { ...withoutSecrets(env), [INDEX_CHILD_ENV]: "1" } });
        // a failed exec (ENOENT, EACCES) arrives as an 'error' event; unhandled it would crash this process
        child.on("error", () => undefined);
        child.unref();
        return true;
      },
      catch: (e) => e,
    }).pipe(
      Effect.catch((e) => Effect.logWarning("could not start the wetten index child").pipe(Effect.annotateLogs({ error: String(e) }), Effect.as(false))),
    );
  };
}

export const SpawnChild = Context.Reference<Spawner>("dutch-data/wetten/SpawnChild", { defaultValue: () => () => Effect.succeed(false) });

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
