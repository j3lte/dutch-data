import { describe, expect, test } from "bun:test";
import { reserve, type Slots, type ThrottleSpec, type Windows } from "../../src/core/http/throttle.ts";

const MAX_WAIT = 60_000;
const spec = (window: ThrottleSpec["window"], perSecond = 1000): ThrottleSpec => ({ key: "k", perSecond, window });

function run(t: ThrottleSpec, nows: number[], maxWait = MAX_WAIT, latest = Infinity) {
  const slots: Slots = new Map();
  const windows: Windows = new Map();
  return { slots, windows, out: nows.map((now) => reserve(slots, t, now, maxWait, latest, windows)) };
}

describe("reserve with a sliding window", () => {
  test("starts up to max per window without waiting, then waits until the oldest start + ms", () => {
    const { out } = run(spec({ max: 3, ms: 1000 }), [0, 0, 0, 0, 0]);
    // spacing 1 ms: starts at 0, 1, 2; the 4th waits for 0 + 1000, the 5th for 1 + 1000
    expect(out).toEqual([
      { _tag: "wait", ms: 0 },
      { _tag: "wait", ms: 1 },
      { _tag: "wait", ms: 2 },
      { _tag: "wait", ms: 1000 },
      { _tag: "wait", ms: 1001 },
    ]);
  });

  test("a start after the window has passed does not wait", () => {
    const { out } = run(spec({ max: 2, ms: 1000 }), [0, 0, 5000, 5000]);
    expect(out.map((r) => (r._tag === "wait" ? r.ms : -1))).toEqual([0, 1, 0, 1]);
  });

  test("the ring wraps: the window keeps sliding over many calls", () => {
    const t = spec({ max: 2, ms: 1000 }, 1e6);
    const { out } = run(t, [0, 0, 0, 0, 0, 0]);
    // starts 0, 0, 1000, 1000, 2000, 2000 (spacing is 0.001 ms)
    const starts = out.map((r) => (r._tag === "wait" ? r.ms : NaN));
    expect(starts.map(Math.round)).toEqual([0, 0, 1000, 1000, 2000, 2000]);
  });

  test("overloaded when the wait exceeds maxQueueWaitMs, and nothing is reserved", () => {
    const { out, slots, windows } = run(spec({ max: 2, ms: 10_000 }), [0, 0, 0], 5000);
    expect(out[2]).toEqual({ _tag: "full", ms: 10_000 });
    expect(windows.get("k")?.times).toEqual([0, 1]);
    const spacing = slots.get("k");
    expect(reserve(slots, spec({ max: 2, ms: 10_000 }), 0, 5000, Infinity, windows)).toEqual({ _tag: "full", ms: 10_000 });
    expect(slots.get("k")).toBe(spacing);
    // once the oldest start has aged out, the same caller fits
    expect(reserve(slots, spec({ max: 2, ms: 10_000 }), 6000, 5000, Infinity, windows)).toEqual({ _tag: "wait", ms: 4000 });
  });

  test("deadline when the window start is past the latest start, and nothing is reserved", () => {
    const t = spec({ max: 1, ms: 1000 });
    const slots: Slots = new Map();
    const windows: Windows = new Map();
    expect(reserve(slots, t, 0, MAX_WAIT, Infinity, windows)).toEqual({ _tag: "wait", ms: 0 });
    const spacing = slots.get("k");
    expect(reserve(slots, t, 0, MAX_WAIT, 500, windows)).toEqual({ _tag: "deadline" });
    expect(windows.get("k")?.times).toEqual([0]);
    expect(slots.get("k")).toBe(spacing);
  });

  test("spacing and window combine: the later of the two wins", () => {
    // 1 per second spacing, 2 per 1500 ms window: starts 0, 1000, the 3rd: window says 1500, spacing says 2000, spacing wins
    const { out } = run(spec({ max: 2, ms: 1500 }, 1), [0, 0, 0, 0]);
    expect(out.map((r) => (r._tag === "wait" ? r.ms : -1))).toEqual([0, 1000, 2000, 3000]);
    // window dominates when it is the longer constraint: 1 per 100 ms spacing, 2 per 5 s window
    const w = run(spec({ max: 2, ms: 5000 }, 10), [0, 0, 0, 0]);
    expect(w.out.map((r) => (r._tag === "wait" ? r.ms : -1))).toEqual([0, 100, 5000, 5100]);
  });

  test("keys have their own windows", () => {
    const slots: Slots = new Map();
    const windows: Windows = new Map();
    const a: ThrottleSpec = { key: "a", perSecond: 1000, window: { max: 1, ms: 1000 } };
    const b: ThrottleSpec = { ...a, key: "b" };
    expect(reserve(slots, a, 0, MAX_WAIT, Infinity, windows)).toEqual({ _tag: "wait", ms: 0 });
    expect(reserve(slots, b, 0, MAX_WAIT, Infinity, windows)).toEqual({ _tag: "wait", ms: 0 });
  });

  test("without a window nothing is recorded: today's path", () => {
    const { out, windows } = run({ key: "k", perSecond: 10 }, [0, 0]);
    expect(out).toEqual([{ _tag: "wait", ms: 0 }, { _tag: "wait", ms: 100 }]);
    expect(windows.size).toBe(0);
  });
});
