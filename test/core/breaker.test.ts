import { describe, expect, test } from "bun:test";
import { Clock, Deferred, Effect, Fiber, Ref } from "effect";
import { TestClock } from "effect/testing";
import { BREAKER, Breaker } from "../../src/core/breaker.ts";
import { SourceUnavailable, UpstreamError } from "../../src/core/errors.ts";
import { loggerLayer } from "../../src/core/log.ts";
import { runTest } from "../support/effect.ts";

const SEC = 1000;

function up(reason: UpstreamError["reason"], status: number): UpstreamError {
  return new UpstreamError({ source: "tk", status, message: `${status}`, reason });
}

const fail503 = Effect.fail(up("status", 503));

/** Guards a failing effect `n` times through key "tk", counting how often it ran. */
function failTimes(n: number, runs: Ref.Ref<number>, gapMs = 0, err: UpstreamError = up("status", 503)) {
  return Effect.gen(function* () {
    const breaker = yield* Breaker;
    for (let i = 0; i < n; i++) {
      const eff = Ref.update(runs, (r) => r + 1).pipe(Effect.andThen(Effect.fail(err)));
      yield* Effect.flip(breaker.guard("tk", "tk", eff));
      if (gapMs > 0) yield* TestClock.adjust(gapMs);
    }
  });
}

function guardTk<A, E, R>(e: Effect.Effect<A, E, R>) {
  return Breaker.use((b) => b.guard("tk", "tk", e));
}

function openIt() {
  return Effect.gen(function* () {
    yield* failTimes(BREAKER.failures, yield* Ref.make(0));
  });
}

describe("Breaker", () => {
  test("4 counted failures stay closed, 5th opens; open rejects without running", () =>
    runTest(
      Effect.gen(function* () {
        const breaker = yield* Breaker;
        const runs = yield* Ref.make(0);
        yield* failTimes(4, runs);
        expect((yield* breaker.state("tk"))._tag).toBe("closed");
        yield* failTimes(1, runs);
        const st = yield* breaker.state("tk");
        expect(st).toEqual({ _tag: "open", until: (yield* Clock.currentTimeMillis) + BREAKER.openMs });
        const err = yield* Effect.flip(guardTk(Ref.update(runs, (r) => r + 1)));
        expect(err).toBeInstanceOf(SourceUnavailable);
        expect((err as SourceUnavailable).source).toBe("tk");
        expect(yield* Ref.get(runs)).toBe(5);
      }),
      { clock: "test" },
    ));

  test("5 failures spread over more than 60 s stay closed", () =>
    runTest(
      Effect.gen(function* () {
        const breaker = yield* Breaker;
        yield* failTimes(6, yield* Ref.make(0), 20 * SEC);
        expect((yield* breaker.state("tk"))._tag).toBe("closed");
      }),
      { clock: "test" },
    ));

  test("404 and refused do not count; success resets the count", () =>
    runTest(
      Effect.gen(function* () {
        const breaker = yield* Breaker;
        const runs = yield* Ref.make(0);
        yield* failTimes(10, runs, 0, up("status", 404));
        yield* failTimes(10, runs, 0, up("refused", 0));
        expect((yield* breaker.state("tk"))._tag).toBe("closed");
        yield* failTimes(4, runs);
        yield* guardTk(Effect.void);
        yield* failTimes(4, runs);
        expect((yield* breaker.state("tk"))._tag).toBe("closed");
      }),
      { clock: "test" },
    ));

  test("half-open: one probe runs, concurrent call rejected; probe success closes", () =>
    runTest(
      Effect.gen(function* () {
        const breaker = yield* Breaker;
        yield* openIt();
        yield* TestClock.adjust(BREAKER.openMs);
        const gate = yield* Deferred.make<void>();
        const runs = yield* Ref.make(0);
        const probe = yield* Effect.forkChild(guardTk(Ref.update(runs, (r) => r + 1).pipe(Effect.andThen(Deferred.await(gate)))));
        yield* Effect.yieldNow;
        expect((yield* breaker.state("tk"))._tag).toBe("half-open");
        const second = yield* Effect.flip(guardTk(Ref.update(runs, (r) => r + 1)));
        expect(second).toBeInstanceOf(SourceUnavailable);
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(probe);
        expect(yield* Ref.get(runs)).toBe(1);
        expect(yield* breaker.state("tk")).toEqual({ _tag: "closed", failures: [] });
      }),
      { clock: "test" },
    ));

  test("probe failure reopens for another 30 s", () =>
    runTest(
      Effect.gen(function* () {
        const breaker = yield* Breaker;
        yield* openIt();
        yield* TestClock.adjust(BREAKER.openMs);
        yield* Effect.flip(guardTk(fail503));
        const now = yield* Clock.currentTimeMillis;
        expect(yield* breaker.state("tk")).toEqual({ _tag: "open", until: now + BREAKER.openMs });
        yield* TestClock.adjust(BREAKER.openMs - 1);
        expect(yield* Effect.flip(guardTk(Effect.void))).toBeInstanceOf(SourceUnavailable);
      }),
      { clock: "test" },
    ));

  test("interrupted probe returns to open with the old deadline; next call probes", () =>
    runTest(
      Effect.gen(function* () {
        const breaker = yield* Breaker;
        yield* openIt();
        yield* TestClock.adjust(BREAKER.openMs);
        const probe = yield* Effect.forkChild(guardTk(Effect.never));
        yield* Effect.yieldNow;
        expect((yield* breaker.state("tk"))._tag).toBe("half-open");
        yield* Fiber.interrupt(probe);
        const st = yield* breaker.state("tk");
        expect(st._tag).toBe("open");
        expect(yield* guardTk(Effect.succeed(7))).toBe(7);
        expect(yield* breaker.state("tk")).toEqual({ _tag: "closed", failures: [] });
      }),
      { clock: "test" },
    ));

  test("an inconclusive success neither resets failures nor closes a probe", () =>
    runTest(
      Effect.gen(function* () {
        const breaker = yield* Breaker;
        const is500 = (n: number) => n === 500;
        yield* failTimes(4, yield* Ref.make(0));
        expect(yield* breaker.guard("tk", "tk", Effect.succeed(500), is500)).toBe(500);
        expect((yield* breaker.state("tk")) as { failures: number[] }).toMatchObject({ _tag: "closed", failures: [0, 0, 0, 0] });
        yield* failTimes(1, yield* Ref.make(0));
        expect((yield* breaker.state("tk"))._tag).toBe("open");
        yield* TestClock.adjust(BREAKER.openMs);
        yield* breaker.guard("tk", "tk", Effect.succeed(500), is500);
        expect((yield* breaker.state("tk"))._tag).toBe("open");
        expect(yield* breaker.guard("tk", "tk", Effect.succeed(200), is500)).toBe(200);
        expect((yield* breaker.state("tk"))._tag).toBe("closed");
      }),
      { clock: "test" },
    ));

  test("keys are independent", () =>
    runTest(
      Effect.gen(function* () {
        const breaker = yield* Breaker;
        yield* openIt();
        expect(yield* breaker.guard("cbs", "cbs", Effect.succeed(1))).toBe(1);
        expect((yield* breaker.state("cbs"))._tag).toBe("closed");
        expect((yield* breaker.state("tk"))._tag).toBe("open");
      }),
      { clock: "test" },
    ));

  test("logs warn on open and info on close", () => {
    const lines: string[] = [];
    return runTest(
      Effect.gen(function* () {
        yield* openIt();
        yield* TestClock.adjust(BREAKER.openMs);
        yield* guardTk(Effect.void);
        const warn = lines.filter((l) => l.includes(" WARN breaker open"));
        expect(warn).toHaveLength(1);
        expect(warn[0]).toContain("key=tk");
        expect(warn[0]).toContain(`until=${BREAKER.openMs}`);
        expect(lines.filter((l) => l.includes(" INFO breaker closed"))).toHaveLength(1);
      }).pipe(Effect.provide(loggerLayer("debug", (l) => lines.push(l)))),
      { clock: "test" },
    );
  });

  describe("bounded key map", () => {
    test("10 000 successful calls on distinct keys store nothing (absent = closed)", () =>
      runTest(
        Effect.gen(function* () {
          const breaker = yield* Breaker;
          yield* Effect.forEach(Array.from({ length: 10_000 }, (_, i) => `k${i}`), (k) => breaker.guard(k, "x", Effect.void), { discard: true });
          expect(yield* breaker.size()).toBe(0);
        }),
        { clock: "test" },
      ));

    test("a success after counted failures deletes the key", () =>
      runTest(
        Effect.gen(function* () {
          const breaker = yield* Breaker;
          yield* failTimes(2, yield* Ref.make(0));
          expect(yield* breaker.size()).toBe(1);
          yield* guardTk(Effect.void);
          expect(yield* breaker.size()).toBe(0);
          expect(yield* breaker.state("tk")).toEqual({ _tag: "closed", failures: [] });
        }),
        { clock: "test" },
      ));

    test("failures that left the window are dropped when the key is touched", () =>
      runTest(
        Effect.gen(function* () {
          const breaker = yield* Breaker;
          yield* failTimes(1, yield* Ref.make(0));
          yield* TestClock.adjust(BREAKER.windowMs + 1);
          yield* Effect.flip(guardTk(Effect.fail(up("status", 404))));
          expect(yield* breaker.size()).toBe(0);
        }),
        { clock: "test" },
      ));

    test("a full map of caller-host keys evicts them first: an open source key survives", () =>
      runTest(
        Effect.gen(function* () {
          const breaker = yield* Breaker;
          for (let i = 0; i < BREAKER.failures; i++) yield* Effect.flip(breaker.guard("cbs", "cbs", fail503));
          expect((yield* breaker.state("cbs"))._tag).toBe("open");
          // the open cbs key is the least recently touched; every later key is a caller host with a live failure
          const failOn = (k: string) => Effect.flip(breaker.guard(k, "overheid", fail503));
          yield* Effect.forEach(Array.from({ length: BREAKER.maxKeys + 10 }, (_, i) => `overheid:h${i}.example`), failOn, { discard: true });
          expect(yield* breaker.size()).toBe(BREAKER.maxKeys);
          expect((yield* breaker.state("cbs"))._tag).toBe("open");
          // the oldest caller keys went instead
          expect(yield* breaker.state("overheid:h0.example")).toEqual({ _tag: "closed", failures: [] });
        }),
        { clock: "test" },
      ));

    test("counted failures on many distinct keys stay within the cap; expired keys go first", () =>
      runTest(
        Effect.gen(function* () {
          const breaker = yield* Breaker;
          const failOn = (k: string) => Effect.flip(breaker.guard(k, "x", fail503));
          yield* Effect.forEach(Array.from({ length: BREAKER.maxKeys + 500 }, (_, i) => `k${i}`), failOn, { discard: true });
          expect(yield* breaker.size()).toBeLessThanOrEqual(BREAKER.maxKeys);
          // a key with 4 live failures survives evictions of the oldest
          yield* failTimes(4, yield* Ref.make(0));
          yield* Effect.forEach(Array.from({ length: 100 }, (_, i) => `n${i}`), failOn, { discard: true });
          expect((yield* breaker.state("tk")) as { failures: number[] }).toMatchObject({ failures: [0, 0, 0, 0] });
          yield* TestClock.adjust(BREAKER.windowMs + 1);
          yield* failOn("late");
          expect(yield* breaker.size()).toBe(1);
        }),
        { clock: "test" },
      ));
  });
});
