/**
 * Preloaded by bunfig.toml for every `bun test`, active only when `CI=true` or `CI=1` (a preload cannot be conditional there).
 * When the event loop stalls for over `LAG_MS`, one line goes to stderr, so a CI test that timed out after a stall of
 * the whole process leaves evidence: `[lag] event loop blocked 13120 ms`.
 */
const TICK_MS = 50;
// bound now: a test that patches process.stderr.write (test/core/log.test.ts) must not capture a tick
const write = process.stderr.write.bind(process.stderr);
const LAG_MS = 1000;

function monitor(): void {
  let last = performance.now();
  setInterval(() => {
    const now = performance.now();
    const late = now - last - TICK_MS;
    last = now;
    if (late > LAG_MS) write(`[lag] event loop blocked ${Math.round(late)} ms\n`);
  }, TICK_MS).unref();
}

if (process.env.CI === "true" || process.env.CI === "1") monitor();
