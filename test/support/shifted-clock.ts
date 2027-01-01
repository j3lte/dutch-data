/**
 * Preloaded by bunfig.toml for every `bun test`, active only when `TEST_DATE` is set: the suite then runs as if it
 * started at that time (`TEST_DATE=2028-02-29 bun test`; a bare day starts at noon UTC). The clock keeps running, so
 * tests that wait in real time still work. It finds tests that only pass on some days of the year.
 *
 * Limits: child processes and `Intl.DateTimeFormat().format()` without an argument keep the real clock, and
 * `spyOn(Date, "now")` has no effect. A pinned time is recognised by its distance from the process's own timer, so
 * when the machine's clock is changed (or the machine sleeps) during a run, the shift can stop: run it again.
 */
const RealDate = globalThis.Date;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** The real wall time, which `setSystemTime` of bun:test does not change. */
function wallNow(): number {
  return performance.timeOrigin + performance.now();
}

function startAt(date: string): number {
  const ms = RealDate.parse(DAY_RE.test(date) ? `${date}T12:00:00Z` : date);
  if (Number.isNaN(ms)) throw new Error(`TEST_DATE "${date}" is not a date`);
  return ms;
}

function shift(date: string): void {
  const offset = startAt(date) - wallNow();
  // a test that pinned the time with setSystemTime keeps its own time
  const now = (): number => (Math.abs(RealDate.now() - wallNow()) > 1000 ? RealDate.now() : Math.floor(wallNow() + offset));
  globalThis.Date = new Proxy(RealDate, {
    construct: (target, args, newTarget) => Reflect.construct(target, args.length === 0 ? [now()] : args, newTarget) as object,
    apply: () => new RealDate(now()).toString(),
    get: (target, key) => (key === "now" ? now : Reflect.get(target, key)),
  });
}

if (process.env.TEST_DATE) shift(process.env.TEST_DATE);
