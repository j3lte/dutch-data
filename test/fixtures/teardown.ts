/**
 * Run by test/runtime/teardown.test.ts: one process per case, with `signalTeardown` as `serve` uses it. It prints
 * `ready` once a signal can be sent.
 *
 * - `stuck`: a shutdown that never finishes (as `server.stop()` waiting for a client that stopped reading).
 * - `stops`: a normal shutdown, with a deadline far past the test's own time limit.
 * - `drains`: the signal arrives and then the work ends by itself: the deadline must not keep the process alive.
 * - `lingers`: the work ended with code 0 and something still keeps the process alive; `ready` comes after the teardown.
 * - `twice`: two signals, the one named first; timers are recorded instead of started, and the recorded one then run.
 */
import { BunRuntime } from "@effect/platform-bun";
import { Effect } from "effect";
import { signalTeardown } from "../../src/runtime/teardown.ts";

const [mode, deadlineMs] = [process.argv[2], Number(process.argv[3])];
const ready = () => void process.stdout.write("ready\n");
const teardown = signalTeardown(deadlineMs);

if (mode === "twice") {
  const started: (() => void)[] = [];
  globalThis.setTimeout = ((run: () => void) => (started.push(run), { unref() { return this; } })) as unknown as typeof setTimeout;
  const second = process.argv[4] === "SIGINT" ? "SIGTERM" : "SIGINT";
  for (const signal of [process.argv[4] ?? "", second]) process.emit(signal as "SIGINT");
  process.stdout.write(`${started.length} deadline\n`);
  started[0]?.();
} else if (mode === "lingers") {
  setInterval(() => {}, 1000);
  BunRuntime.runMain(Effect.void, {
    teardown: (exit, onExit) => {
      teardown(exit, onExit);
      ready();
    },
  });
} else if (mode === "drains") {
  const alive = setInterval(() => {}, 1000);
  process.once("SIGTERM", () => clearInterval(alive));
  ready();
} else {
  const waiting = Effect.sync(ready).pipe(Effect.andThen(Effect.never), Effect.ensuring(Effect.sync(() => void process.stdout.write("closed\n"))));
  BunRuntime.runMain(mode === "stuck" ? Effect.uninterruptible(waiting) : waiting, { teardown });
}
