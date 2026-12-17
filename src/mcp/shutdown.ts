/** Process shutdown shared by the stdio and HTTP servers. */

/**
 * Run `close` once, then exit with the given code: on SIGINT (130), on SIGTERM (143), or when the returned function
 * is called (e.g. the stdio transport closed). Later triggers while closing are ignored. `exit` is replaceable for tests.
 */
export function onShutdown(close: () => Promise<void>, exit: (code: number) => void = (code) => process.exit(code)): (code: number) => Promise<void> {
  let closing = false;
  async function shutdown(code: number): Promise<void> {
    if (closing) return;
    closing = true;
    await close();
    exit(code);
  }
  process.once("SIGINT", () => void shutdown(130));
  process.once("SIGTERM", () => void shutdown(143));
  return shutdown;
}
