/**
 * Exit codes for `runMain`: Effect's default teardown reports every interrupt as 130. Today's process exits 143 on
 * SIGTERM (Docker stop, a client killing the server) and 130 on SIGINT, so remember which signal arrived.
 *
 * A signal also starts a deadline, after which the process exits with that signal's code however far the teardown got:
 * Bun's `server.stop()` waits for a client that stopped reading its response, which left the process running for good.
 */
import { Runtime } from "effect";

/** Under Docker's 10 s stop grace, after which the kill is a SIGKILL. */
const SHUTDOWN_DEADLINE_MS = 5_000;

export function signalTeardown(deadlineMs = SHUTDOWN_DEADLINE_MS): Runtime.Teardown {
  let sigterm = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  // unref'd: a process whose work is done must not wait for it
  const exitLater = (code: number) => void (deadline ??= setTimeout(() => process.exit(code), deadlineMs).unref());
  // registered before runMain's own listener, so it runs first; signal listeners do not keep the process alive
  process.once("SIGTERM", () => {
    sigterm = true;
    exitLater(143);
  });
  process.once("SIGINT", () => exitLater(130));
  return (exit, onExit) => Runtime.defaultTeardown(exit, (code) => onExit(sigterm && code === 130 ? 143 : code));
}
