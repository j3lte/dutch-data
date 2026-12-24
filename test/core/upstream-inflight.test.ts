import { describe, expect, test } from "bun:test";
import { Clock, Effect, Exit, Fiber } from "effect";
import { withDeadline } from "../../src/core/deadline.ts";
import { UpstreamError } from "../../src/core/errors.ts";
import { UpstreamSettings } from "../../src/core/http/settings.ts";
import type { ThrottleSpec } from "../../src/core/http/throttle.ts";
import { Upstream, type RequestSpec } from "../../src/core/http/upstream.ts";
import { drive, json, runTest, text, world } from "../support/effect.ts";
import { holds, latch, until } from "../support/latch.ts";

const T = { clock: "test" } as const;
const URL_X = "https://example.org/x";

function spec(throttle: ThrottleSpec, more: Partial<RequestSpec> = {}): RequestSpec {
  return { source: "t", url: URL_X, throttle, ...more };
}

function cap(maxInFlight: number, key = "f"): ThrottleSpec {
  return { key, perSecond: 1000, maxInFlight };
}

function get(s: RequestSpec) {
  return Upstream.use((u) => u.json<unknown>(s));
}

function calls(): number {
  return world().calls.length;
}

/** Every request but those to `/free` hangs until released. */
function gate() {
  return latch(
    () => json({}),
    (u) => u.pathname !== "/free",
  );
}

/** The `UpstreamError` of a failed exit, as a plain value to match on. */
function failure<A, E>(exit: Exit.Exit<A, E>): unknown {
  if (Exit.isSuccess(exit)) return undefined;
  const reason = exit.cause.reasons.find((r) => r._tag === "Fail");
  return reason?._tag === "Fail" ? reason.error : undefined;
}

describe("Upstream maxInFlight", () => {
  test("a 4th request waits for a free place with maxInFlight 3", () => {
    const l = gate();
    return runTest(
      drive(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(Effect.all([0, 1, 2, 3].map(() => get(spec(cap(3)))), { concurrency: "unbounded" }));
          yield* until(() => l.started() === 3, "three requests in flight");
          yield* holds(() => l.started() === 3, "no 4th request while three are open");
          l.release();
          yield* until(() => l.started() === 4, "the 4th request");
          l.open();
          yield* Fiber.join(fiber);
        }),
      ),
      { ...T, route: l.route },
    );
  });

  test("without maxInFlight nothing waits", () => {
    const l = gate();
    return runTest(
      drive(
        Effect.gen(function* () {
          const s = spec({ key: "f", perSecond: 1000 });
          const fiber = yield* Effect.forkChild(Effect.all([0, 1, 2, 3].map(() => get(s)), { concurrency: "unbounded" }));
          yield* until(() => l.started() === 4, "all four in flight");
          l.open();
          yield* Fiber.join(fiber);
        }),
      ),
      { ...T, route: l.route },
    );
  });

  test("the place is held while the body is read", () => {
    let end: (() => void) | undefined;
    const slowBody = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode("{"));
            end = () => {
              c.enqueue(new TextEncoder().encode("}"));
              c.close();
            };
          },
        }),
      );
    return runTest(
      drive(
        Effect.gen(function* () {
          const first = yield* Effect.forkChild(get(spec(cap(1))));
          yield* until(() => calls() === 1, "the first request");
          const second = yield* Effect.forkChild(get(spec(cap(1))));
          yield* holds(() => calls() === 1, "no second request while the first body is open");
          end?.();
          yield* until(() => calls() === 2, "the second request");
          yield* until(() => end !== undefined, "the second body");
          end?.();
          yield* Fiber.join(first);
          yield* Fiber.join(second);
        }),
      ),
      { ...T, route: slowBody },
    );
  });

  test("request holds the place until the response's scope closes", () =>
    runTest(
      drive(
        Effect.gen(function* () {
          const open = Upstream.use((u) => u.request(spec(cap(1))));
          const next = yield* Effect.scoped(
            Effect.gen(function* () {
              yield* open;
              const fiber = yield* Effect.forkChild(get(spec(cap(1))));
              yield* holds(() => calls() === 1, "no second request while the response is open");
              return fiber;
            }),
          );
          yield* Fiber.join(next);
          expect(calls()).toBe(2);
        }),
      ),
      { ...T, route: () => json({}) },
    ));

  test.each([
    ["a status failure", () => text("nope", 404)],
    ["invalid JSON", () => text("<html>")],
    ["a route timeout", () => new Promise<Response>(() => undefined)],
  ])("the place is released on %s", (_name, bad) =>
    runTest(
      drive(
        Effect.gen(function* () {
          const failed = yield* Effect.exit(get(spec(cap(1), { retries: 0 })));
          expect(failure(failed)).toBeInstanceOf(UpstreamError);
          expect(yield* get(spec(cap(1), { url: "https://example.org/free" }))).toEqual({});
          expect(calls()).toBe(2);
        }),
      ),
      { ...T, route: (u) => (u.pathname === "/free" ? json({}) : bad()) },
    ));

  test("a failed request gives its place back while the caller's scope is still open", () =>
    runTest(
      drive(
        Effect.scoped(
          Effect.gen(function* () {
            const failed = yield* Effect.exit(Upstream.use((u) => u.request(spec(cap(1), { retries: 0 }))));
            expect(failure(failed)).toBeInstanceOf(UpstreamError);
            expect(yield* get(spec(cap(1), { url: "https://example.org/free" }))).toEqual({});
          }),
        ),
      ),
      { ...T, route: (u) => (u.pathname === "/free" ? json({}) : text("nope", 404)) },
    ));

  test("the place is released on interruption", () => {
    const l = gate();
    return runTest(
      drive(
        Effect.gen(function* () {
          const holder = yield* Effect.forkChild(get(spec(cap(1))));
          yield* until(() => l.started() === 1, "the holder");
          const waiter = yield* Effect.forkChild(get(spec(cap(1), { url: "https://example.org/free" })));
          yield* holds(() => calls() === 1, "the waiter waits");
          yield* Fiber.interrupt(holder);
          expect(yield* Fiber.join(waiter)).toEqual({});
        }),
      ),
      { ...T, route: l.route },
    );
  });

  test("an interrupted waiter does not take a place", () => {
    const l = gate();
    return runTest(
      drive(
        Effect.gen(function* () {
          const holder = yield* Effect.forkChild(get(spec(cap(1))));
          yield* until(() => l.started() === 1, "the holder");
          const waiter = yield* Effect.forkChild(get(spec(cap(1))));
          yield* holds(() => calls() === 1, "the waiter waits");
          yield* Fiber.interrupt(waiter);
          l.open();
          yield* Fiber.join(holder);
          yield* get(spec(cap(1)));
          expect(calls()).toBe(2);
        }),
      ),
      { ...T, route: l.route },
    );
  });

  test("a retry's backoff does not hold a place", () =>
    runTest(
      drive(
        Effect.gen(function* () {
          const settings = { ...(yield* UpstreamSettings), backoffMs: 10_000 };
          const retried = yield* Effect.forkChild(get(spec(cap(1))).pipe(Effect.provideService(UpstreamSettings, settings)));
          yield* until(() => calls() === 1, "the first try");
          expect(yield* get(spec(cap(1), { url: "https://example.org/free" }))).toEqual({});
          // done during the backoff: the retry has not been sent yet
          expect(calls()).toBe(2);
          yield* Fiber.join(retried);
          expect(calls()).toBe(3);
        }),
      ),
      { ...T, route: (u) => (u.pathname !== "/free" && calls() === 1 ? text("busy", 503) : json({})) },
    ));

  test.each([
    ["overloaded", 150, "too many requests in flight (waited 1 s); try again later"],
    ["deadline", 60_000, "no time left within the tool's deadline"],
  ] as const)("no place in time fails %s and nothing is sent", (reason, maxQueueWaitMs, message) => {
    const l = gate();
    return runTest(
      drive(
        Effect.gen(function* () {
          const settings = { ...(yield* UpstreamSettings), maxQueueWaitMs, timeoutMs: 600_000 };
          const holder = yield* Effect.forkChild(get(spec(cap(1))).pipe(Effect.provideService(UpstreamSettings, settings)));
          yield* until(() => l.started() === 1, "the holder");
          const before = yield* Clock.currentTimeMillis;
          const waiter = withDeadline("t", 10)(get(spec(cap(1)))).pipe(Effect.provideService(UpstreamSettings, settings));
          const exit = yield* Effect.exit(waiter);
          expect(failure(exit)).toMatchObject({ source: "t", reason, message });
          // 150 ms of queueing, or the 10 s deadline less its 5 s margin, at the drive's 100 ms steps
          expect((yield* Clock.currentTimeMillis) - before).toBeLessThanOrEqual(reason === "deadline" ? 5_000 : 200);
          expect(calls()).toBe(1);
          l.open();
          yield* Fiber.join(holder);
        }),
      ),
      { ...T, route: l.route },
    );
  });

  test("the wait for a place counts against maxQueueWaitMs for the slot too", () =>
    runTest(
      drive(
        Effect.gen(function* () {
          // 10 s between starts, 15 s of queueing allowed: 3rd caller would queue 20 s in all
          const settings = { ...(yield* UpstreamSettings), maxQueueWaitMs: 15_000 };
          const s = spec({ key: "f", perSecond: 0.1, maxInFlight: 1 });
          const one = Effect.exit(get(s)).pipe(Effect.provideService(UpstreamSettings, settings));
          const exits = yield* Effect.all([one, one, one], { concurrency: "unbounded" });
          expect(exits.map((e) => e._tag)).toEqual(["Success", "Success", "Failure"]);
          expect(failure(exits[2] as Exit.Exit<unknown, unknown>)).toMatchObject({ reason: "overloaded" });
        }),
      ),
      { ...T, route: () => json({}) },
    ));

  test("two keys are independent", () => {
    const l = gate();
    return runTest(
      drive(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(Effect.all([get(spec(cap(1, "a"))), get(spec(cap(1, "b")))], { concurrency: "unbounded" }));
          yield* until(() => l.started() === 2, "one request per key in flight");
          l.open();
          yield* Fiber.join(fiber);
        }),
      ),
      { ...T, route: l.route },
    );
  });
});
