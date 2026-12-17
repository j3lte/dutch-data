/**
 * Exit codes for `runMain`: Effect's default teardown reports every interrupt as 130. Today's process exits 143 on
 * SIGTERM (Docker stop, a client killing the server) and 130 on SIGINT, so remember which signal arrived.
 */
import { Runtime } from "effect";

export function signalTeardown(): Runtime.Teardown {
  let sigterm = false;
  // registered before runMain's own listener, so it runs first; signal listeners do not keep the process alive
  process.once("SIGTERM", () => {
    sigterm = true;
  });
  return (exit, onExit) => Runtime.defaultTeardown(exit, (code) => onExit(sigterm && code === 130 ? 143 : code));
}
