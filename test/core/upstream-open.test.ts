import { describe, expect, test } from "bun:test";
import { Cause, Effect, Exit, Fiber, Scope, Stream } from "effect";
import { isTooLarge, UpstreamError } from "../../src/core/errors.ts";
import { Upstream, type RequestSpec } from "../../src/core/http/upstream.ts";
import { drive, runTest, runTestExit, text, world } from "../support/effect.ts";

const URL_X = "https://example.org/x";
const encoder = new TextEncoder();

interface Source {
  pulls: number;
  cancelled: boolean;
}

/** A body that produces a chunk only when one is asked for; after the last one it ends, or stalls with `open`. */
function source(chunks: readonly string[], headers: Record<string, string> = {}, open = false) {
  const state: Source = { pulls: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(c) {
        const chunk = chunks[state.pulls++];
        if (chunk !== undefined) return void c.enqueue(encoder.encode(chunk));
        if (!open) return void c.close();
        return new Promise<void>(() => undefined);
      },
      cancel() {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { state, route: () => new Response(body, { headers }) };
}

type Spec = Omit<RequestSpec, "url" | "source">;

function open(spec: Spec = {}) {
  return Upstream.use((u) => u.open({ source: "test", url: URL_X, ...spec }));
}

function collect(spec: Spec = {}) {
  return open(spec).pipe(
    Effect.flatMap((o) => Stream.runCollect(o.body).pipe(Effect.map((chunks) => ({ ...o, text: Buffer.concat(chunks).toString("utf8") })))),
  );
}

/** The body's chunks as they arrive, and how reading ended. */
function deliver(spec: Spec) {
  return Effect.gen(function* () {
    const got: Uint8Array[] = [];
    const { body } = yield* open(spec);
    const exit = yield* Effect.exit(Stream.runForEach(body, (c) => Effect.sync(() => void got.push(c))));
    return { exit, bytes: got.reduce((n, c) => n + c.byteLength, 0) };
  });
}

function failure<A, E>(exit: Exit.Exit<A, E>): UpstreamError {
  if (Exit.isSuccess(exit)) throw new Error("expected a failure");
  const reason = exit.cause.reasons.find((r) => r._tag === "Fail");
  if (!reason || reason._tag !== "Fail") throw new Error(`expected a Fail reason: ${Cause.pretty(exit.cause)}`);
  return reason.error as UpstreamError;
}

describe("Upstream.open", () => {
  test("streams the chunks in order", async () => {
    const { route } = source(["one,", "two,", "three"], { "content-length": "13", "content-type": "text/plain" });
    const out = await runTest(
      Effect.gen(function* () {
        const o = yield* collect();
        return { o, stats: yield* Upstream.use((u) => u.stats()) };
      }),
      { route },
    );
    expect(out.o.text).toBe("one,two,three");
    expect(out.o.status).toBe(200);
    expect(out.o.contentType).toBe("text/plain");
    expect(out.o.length).toBe(13);
    expect(out.stats.test?.bytes).toBe(13);
  });

  test("reads no further than the consumer pulls", async () => {
    const { route, state } = source(Array.from({ length: 1000 }, () => "x"));
    const taken = await runTest(
      Effect.scoped(open().pipe(Effect.flatMap((o) => Stream.runCollect(Stream.take(o.body, 2))))),
      { route },
    );
    expect(taken.length).toBe(2);
    expect(state.pulls).toBeLessThanOrEqual(4);
    expect(state.cancelled).toBe(true);
  });

  test("refuses a declared size over maxBytes before reading", async () => {
    const { route, state } = source(["0123456789"], { "content-length": "10" });
    const error = failure(await runTestExit(open({ maxBytes: 9 }), { route }));
    expect(isTooLarge(error)).toBe(true);
    expect(error.message).toBe("response too large (10 bytes, limit 9)");
    expect(state.pulls).toBe(0);
  });

  test("fails when more than maxBytes arrive undeclared", async () => {
    const { route } = source(["0123", "4567", "89"]);
    const { exit, bytes } = await runTest(deliver({ maxBytes: 9 }), { route });
    const error = failure(exit);
    expect(isTooLarge(error)).toBe(true);
    expect(error.message).toBe("response too large (over 9 bytes)");
    expect(bytes).toBeLessThanOrEqual(9);
  });

  test("a body shorter than declared fails instead of ending", async () => {
    const { route } = source(["0123"], { "content-length": "10" });
    const error = failure(await runTestExit(collect(), { route }));
    expect(error.reason).toBe("network");
    expect(error.message).toBe("connection failed while reading the response body: ended early");
  });

  test("a reset mid-body fails", async () => {
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulls++ === 0) c.enqueue(encoder.encode("abc"));
        else c.error(new TypeError("terminated"));
      },
    });
    const error = failure(await runTestExit(collect(), { route: () => new Response(body) }));
    expect(error.reason).toBe("network");
    expect(error.message).toContain("connection failed while reading the response body");
  });

  test("a content-encoded response has no length", async () => {
    const { route } = source(["0123456789"], { "content-length": "4", "content-encoding": "gzip" });
    const out = await runTest(collect(), { route });
    expect(out.length).toBeUndefined();
    expect(out.text).toBe("0123456789");
  });

  test("a content-encoded response declared over maxBytes is still refused", async () => {
    const { route } = source(["0123"], { "content-length": "10", "content-encoding": "gzip" });
    expect(isTooLarge(failure(await runTestExit(open({ maxBytes: 9 }), { route })))).toBe(true);
  });

  test("a stall fails with timeout", async () => {
    const { route } = source(["abc"], {}, true);
    const error = failure(await runTestExit(drive(collect({ timeoutMs: 1000 })), { route, clock: "test" }));
    expect(error.reason).toBe("timeout");
  });

  test("closing the scope mid-body fails the pending pull", async () => {
    const { route, state } = source(["abc"], {}, true);
    const exit = await runTest(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const o = yield* open().pipe(Scope.provide(scope));
        const fiber = yield* Effect.forkChild(Effect.exit(Stream.runCollect(o.body)));
        // the second pull is the one that never gets an answer
        while (state.pulls < 2) yield* Effect.promise(() => new Promise<void>((r) => setTimeout(r, 0)));
        yield* Scope.close(scope, Exit.void);
        return yield* Fiber.join(fiber);
      }),
      { route },
    );
    expect(failure(exit).reason).toBe("network");
    expect(state.cancelled).toBe(true);
  });

  test("a pull after the scope closed fails", async () => {
    const { route } = source(["abc"]);
    const exit = await runTestExit(
      Effect.scoped(open()).pipe(Effect.flatMap((o) => Stream.runCollect(o.body))),
      { route },
    );
    expect(failure(exit).reason).toBe("network");
  });

  test("a 404 fails like request()", async () => {
    const error = failure(await runTestExit(open(), { route: () => text("nothing here", 404) }));
    expect([error.reason, error.status]).toEqual(["status", 404]);
    expect(error.message).toContain("nothing here");
  });

  test("a 429 fails like request(), after its retries", async () => {
    const error = failure(await runTestExit(drive(open({ retries: 2 })), { route: () => text("slow down", 429), clock: "test" }));
    expect([error.reason, error.status]).toEqual(["status", 429]);
    expect(world().calls).toHaveLength(3);
  });

  test("an open breaker fails like request()", async () => {
    const exit = await runTestExit(
      Effect.gen(function* () {
        for (let i = 0; i < 5; i++) yield* Effect.exit(open({ retries: 0 }));
        return yield* open({ retries: 0 });
      }),
      { route: () => text("boom", 500) },
    );
    expect((failure(exit) as { _tag: string })._tag).toBe("SourceUnavailable");
    expect(world().calls).toHaveLength(5);
  });
});
