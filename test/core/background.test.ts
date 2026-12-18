import { describe, expect, test } from "bun:test";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Ref, References, Scope } from "effect";
import { TestClock } from "effect/testing";
import { StaleNotes, type StaleNote } from "../../src/core/cache/stale.ts";
import { attemptBudget, currentDeadline, withDeadline } from "../../src/core/deadline.ts";
import { Background, backgroundLayer } from "../../src/core/background.ts";
import { AppConfig, loadConfig } from "../../src/core/config.ts";
import { loggerLayer } from "../../src/core/log.ts";
import { runTest, world } from "../support/effect.ts";

/** Yield until `check` holds (a forked fiber's finaliser runs a few steps after the work ends). */
function eventually(check: Effect.Effect<boolean>): Effect.Effect<void> {
  return Effect.gen(function* () {
    for (let i = 0; i < 1_000; i++) {
      if (yield* check) return;
      yield* Effect.yieldNow;
    }
    throw new Error("condition never held");
  });
}

const server = { processMode: "server" } as const;

describe("Background in server mode", () => {
  test("a second fork with a running key is refused; another key starts", () =>
    runTest(
      Effect.gen(function* () {
        const bg = yield* Background;
        expect(yield* bg.fork("index", Effect.never)).toBe(true);
        expect(yield* bg.fork("index", Effect.never)).toBe(false);
        expect(yield* bg.running("index")).toBe(true);
        expect(yield* bg.fork("other", Effect.never)).toBe(true);
        expect(yield* bg.running("nope")).toBe(false);
        expect(world().forks).toEqual([
          { key: "index", started: true },
          { key: "index", started: false },
          { key: "other", started: true },
        ]);
      }),
      server,
    ));

  test("the work outlives the interrupted fiber that started it", () =>
    runTest(
      Effect.gen(function* () {
        const bg = yield* Background;
        const gate = yield* Deferred.make<void>();
        const done = yield* Deferred.make<void>();
        const work = Deferred.await(gate).pipe(Effect.andThen(Deferred.succeed(done, undefined)), Effect.asVoid);
        const caller = yield* Effect.forkChild(bg.fork("index", work).pipe(Effect.andThen(Effect.never)));
        yield* eventually(bg.running("index"));
        yield* Fiber.interrupt(caller);
        expect(yield* bg.running("index")).toBe(true);
        yield* Deferred.succeed(gate, undefined);
        yield* Deferred.await(done);
        yield* eventually(Effect.map(bg.running("index"), (r) => !r));
        // the key is free again
        expect(yield* bg.fork("index", Effect.void)).toBe(true);
      }),
      server,
    ));

  test("closing the layer's scope interrupts running work", () =>
    runTest(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const config = Layer.succeed(AppConfig, { ...loadConfig({ CACHE_DIR: world().cacheDir }), processMode: "server" });
        const ctx = yield* Layer.buildWithScope(backgroundLayer.pipe(Layer.provide(config)), scope);
        const bg = Context.get(ctx, Background);
        const interrupted = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        const work = Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          Effect.asVoid,
        );
        expect(yield* bg.fork("index", work)).toBe(true);
        yield* Deferred.await(started);
        yield* Scope.close(scope, Exit.void);
        yield* Deferred.await(interrupted).pipe(Effect.timeout("2 seconds"));
      }),
    ));

  test("the work drops the call's deadline, stale notes and log annotations", () =>
    runTest(
      Effect.gen(function* () {
        const bg = yield* Background;
        const seen = yield* Deferred.make<{ deadline: number | undefined; budget: number | undefined; notes: boolean; annotations: Record<string, unknown> }>();
        const work = Effect.gen(function* () {
          yield* Effect.sleep("2 seconds");
          const deadline = yield* currentDeadline();
          const budget = yield* attemptBudget(60_000);
          const notes = (yield* Effect.serviceOption(StaleNotes))._tag === "Some";
          const annotations = { ...(yield* References.CurrentLogAnnotations) };
          yield* Deferred.succeed(seen, { deadline, budget, notes, annotations });
        });
        const notes = yield* Ref.make<StaleNote[]>([]);
        const call = bg.fork("index", work).pipe(
          Effect.andThen(Effect.never),
          withDeadline("t", 1),
          Effect.provideService(StaleNotes, notes),
          Effect.annotateLogs({ tool: "t" }),
        );
        const caller = yield* Effect.forkChild(Effect.exit(call));
        yield* TestClock.adjust("3 seconds");
        expect((yield* Fiber.join(caller))._tag).toBe("Failure");
        expect(yield* Deferred.await(seen)).toEqual({ deadline: undefined, budget: 60_000, notes: false, annotations: { key: "index" } });
      }),
      { ...server, clock: "test" },
    ));

  test("a failing or dying work is logged, never surfaced, and frees its key", () => {
    const lines: string[] = [];
    return runTest(
      Effect.gen(function* () {
        const bg = yield* Background;
        expect(yield* bg.fork("index", Effect.die(new Error("boom")))).toBe(true);
        yield* eventually(Effect.map(bg.running("index"), (r) => !r));
        expect(yield* bg.fork("index", Effect.void)).toBe(true);
        expect(lines.some((l) => l.includes("background work failed") && l.includes("boom") && l.includes("key=index"))).toBe(true);
      }).pipe(Effect.provide(loggerLayer("debug", (l) => void lines.push(l)))),
      server,
    );
  });
});

describe("Background in a one-shot CLI run", () => {
  test("fork runs nothing and answers false", () =>
    runTest(
      Effect.gen(function* () {
        const bg = yield* Background;
        let ran = false;
        expect(yield* bg.fork("index", Effect.sync(() => void (ran = true)))).toBe(false);
        yield* Effect.yieldNow;
        expect(ran).toBe(false);
        expect(yield* bg.running("index")).toBe(false);
        expect(world().forks).toEqual([{ key: "index", started: false }]);
      }),
    ));
});
