/**
 * Run by test/runtime/teardown.test.ts: one process per case, with `signalTeardown` as `serve` uses it. It prints
 * `ready` once a signal can be sent.
 *
 * - `stuck`: a shutdown that never finishes (as `server.stop()` waiting for a client that stopped reading).
 * - `stops`: a normal shutdown, with a deadline far past the test's own time limit.
 * - `drains`: the signal arrives and then the work ends by itself: the deadline must not keep the process alive.
 */
import { BunRuntime } from "@effect/platform-bun";
import { Effect } from "effect";
import { signalTeardown } from "../../src/runtime/teardown.ts";

const [mode, deadlineMs] = [process.argv[2], Number(process.argv[3])];
const ready = () => void process.stdout.write("ready\n");
const teardown = signalTeardown(deadlineMs);

if (mode === "drains") {
  const alive = setInterval(() => {}, 1000);
  process.once("SIGTERM", () => clearInterval(alive));
  ready();
} else {
  const waiting = Effect.sync(ready).pipe(Effect.andThen(Effect.never), Effect.ensuring(Effect.sync(() => void process.stdout.write("closed\n"))));
  BunRuntime.runMain(mode === "stuck" ? Effect.uninterruptible(waiting) : waiting, { teardown });
}
