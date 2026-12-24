import { describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { Cause, Effect, Exit, Fiber, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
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

type Spec = Omit<RequestSpec, "url" | "source"> & { url?: string };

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

  // a decoder can take a cut body for a whole one, so an encoded answer is not opened at all
  test.each(["gzip", "br", "GZip", "identity, gzip"])("refuses a %s answer before reading", async (coding) => {
    const { route, state } = source(["0123456789"], { "content-length": "4", "content-encoding": coding });
    const error = failure(await runTestExit(open(), { route }));
    expect([error.reason, error.message]).toEqual(["refused", "response is content-encoded although identity was asked for"]);
    expect(state.pulls).toBe(0);
    expect(state.cancelled).toBe(true);
  });

  test.each(["", "identity", "Identity"])("streams an answer with content-encoding %j", async (coding) => {
    const { route } = source(["abc"], { "content-length": "3", "content-encoding": coding });
    const out = await runTest(collect(), { route });
    expect([out.text, out.length]).toEqual(["abc", 3]);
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

/** Lets the stream's reader and timers settle; no time passes on the TestClock. */
const settle = Effect.promise(() => new Promise<void>((r) => setTimeout(r, 1)));

function until(done: () => boolean) {
  return Effect.gen(function* () {
    while (!done()) yield* settle;
  });
}

/** How reading `body` once and then once more ended, and what the second run delivered. */
function twice(spec: Spec) {
  return Effect.gen(function* () {
    const { body } = yield* open(spec);
    const first = yield* Effect.exit(Stream.runCollect(body));
    const second = yield* Effect.exit(Stream.runCollect(body));
    return { first, second };
  });
}

describe("Upstream.open asks for and accepts only a body whose end can be trusted", () => {
  test("asks for an unencoded body", async () => {
    await runTest(Effect.scoped(open()), { route: () => text("x") });
    expect(world().calls[0]?.headers["accept-encoding"]).toBe("identity");
  });

  test("keeps the caller's accept-encoding, whatever its case", async () => {
    await runTest(Effect.scoped(open({ headers: { "Accept-Encoding": "gzip" } })), { route: () => text("x") });
    expect(world().calls[0]?.headers["accept-encoding"]).toBe("gzip");
  });

  test("still asks for it after a redirect to another origin", async () => {
    await runTest(Effect.scoped(open()), {
      route: (url) => (url.host === "example.org" ? new Response(null, { status: 302, headers: { location: "https://files.example.org/x" } }) : text("x")),
    });
    expect(world().calls[1]?.headers["accept-encoding"]).toBe("identity");
  });

  test.each<[string, string, Record<string, string>]>([
    ["plain http", "http://example.org/x", {}],
    ["https with a connection header", URL_X, { connection: "close" }],
    ["http with a transfer-encoding that is not chunked", "http://example.org/x", { "transfer-encoding": "identity" }],
    ["https with a transfer-encoding that is not chunked", URL_X, { "transfer-encoding": "identity" }],
    ["http with chunked before another coding", "http://example.org/x", { "transfer-encoding": "chunked, gzip" }],
  ])("refuses %s without content-length or chunking", async (_name, url, headers) => {
    const { route, state } = source(["abc"], headers);
    const error = failure(await runTestExit(open({ url }), { route }));
    expect([error.reason, error.message]).toEqual(["refused", "response has no declared end (no content-length, not chunked)"]);
    expect(state.pulls).toBe(0);
    expect(state.cancelled).toBe(true);
  });

  test("refuses an answer that redirected to plain http without a declared end", async () => {
    const exit = await runTestExit(open(), {
      route: (url) => (url.protocol === "https:" ? new Response(null, { status: 302, headers: { location: "http://example.org/y" } }) : text("abc")),
    });
    expect(failure(exit).reason).toBe("refused");
  });

  test.each<[string, string, Record<string, string>]>([
    ["https without content-length, chunking or connection (HTTP/2)", URL_X, {}],
    ["http with chunking", "http://example.org/x", { "transfer-encoding": "chunked", connection: "keep-alive" }],
    ["http with a content-length", "http://example.org/x", { "content-length": "3", connection: "close" }],
    ["http with chunked as the last coding", "http://example.org/x", { "transfer-encoding": "gzip, Chunked" }],
  ])("streams %s", async (_name, url, headers) => {
    const { route } = source(["abc"], headers);
    expect((await runTest(collect({ url }), { route })).text).toBe("abc");
  });

  test.each([
    [206, "part"],
    [204, null],
    [404, "gone"],
  ])("refuses status %i and discards its body", async (status, body) => {
    const state = { cancelled: false };
    const stream =
      body === null
        ? null
        : new ReadableStream<Uint8Array>({
            cancel() {
              state.cancelled = true;
            },
          });
    const error = failure(await runTestExit(open({ allowStatus: [404] }), { route: () => new Response(stream, { status }) }));
    expect([error.reason, error.status, error.message]).toEqual(["refused", status, `HTTP ${status} is not a whole document`]);
    expect(state.cancelled).toBe(body !== null);
  });

  test("a declared body cut halfway on a real socket fails", async () => {
    const server = createServer((socket) => {
      socket.once("data", () => socket.end("HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\nabcd"));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as { port: number };
    try {
      const exit = await runTestExit(collect({ url: `http://127.0.0.1:${port}/x`, retries: 0 }), {
        route: (url, call) => fetch(url, { headers: call.headers, signal: call.signal }),
      });
      expect(failure(exit).reason).toBe("network");
    } finally {
      server.close();
    }
  });
});

describe("Upstream.open body after its first run", () => {
  test("stays failed after too large", async () => {
    // the oversized chunk is the last one: reading on would find a normal end
    const { route } = source(["0123", "456789"]);
    const { first, second } = await runTest(twice({ maxBytes: 5 }), { route });
    expect(isTooLarge(failure(first))).toBe(true);
    expect(failure(second).message).toBe(failure(first).message);
  });

  test("stays failed after a stall, also when the source then ends", async () => {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        c.enqueue(encoder.encode("abc"));
      },
    });
    const { first, second } = await runTest(
      drive(
        Effect.gen(function* () {
          const o = yield* open({ timeoutMs: 1000 });
          const first = yield* Effect.exit(Stream.runCollect(o.body));
          controller?.close();
          return { first, second: yield* Effect.exit(Stream.runCollect(o.body)) };
        }),
      ),
      { route: () => new Response(body), clock: "test" },
    );
    expect(failure(first).reason).toBe("timeout");
    expect(failure(second).message).toBe(failure(first).message);
  });

  test("fails a second run after a complete one", async () => {
    const { route } = source(["abc"]);
    const { first, second } = await runTest(twice({}), { route });
    expect(Exit.isSuccess(first)).toBe(true);
    expect(failure(second).reason).toBe("network");
  });

  test("fails a second run after a partial one", async () => {
    const { route } = source(["a", "b", "c"]);
    const exit = await runTestExit(
      open().pipe(Effect.flatMap((o) => Stream.runCollect(Stream.take(o.body, 1)).pipe(Effect.andThen(Stream.runCollect(o.body))))),
      { route },
    );
    expect(failure(exit).reason).toBe("network");
  });

  test("fails a run after an interrupted one", async () => {
    const { route, state } = source(["abc"], {}, true);
    const exit = await runTest(
      Effect.gen(function* () {
        const { body } = yield* open();
        const fiber = yield* Effect.forkChild(Stream.runCollect(body));
        yield* until(() => state.pulls === 2);
        yield* Fiber.interrupt(fiber);
        return yield* Effect.exit(Stream.runCollect(body));
      }),
      { route },
    );
    expect(failure(exit).reason).toBe("network");
    expect(failure(exit).message).toContain("interrupted");
  });
});

describe("Upstream.open per-chunk timeout", () => {
  test("does not count the time the consumer takes", async () => {
    const { route } = source(["a", "b", "c"]);
    const got = await runTest(
      drive(
        Effect.gen(function* () {
          const { body } = yield* open({ timeoutMs: 1000 });
          const chunks: Uint8Array[] = [];
          yield* Stream.runForEach(body, (c) => Effect.sleep(3000).pipe(Effect.andThen(Effect.sync(() => void chunks.push(c)))));
          return Buffer.concat(chunks).toString("utf8");
        }),
      ),
      { route, clock: "test" },
    );
    expect(got).toBe("abc");
  });

  test("applies to each chunk, not to the whole body", async () => {
    const waiting: (() => void)[] = [];
    let sent = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          if (sent === 4) return void c.close();
          return new Promise<void>((release) => {
            waiting.push(() => {
              sent++;
              c.enqueue(encoder.encode("x"));
              release();
            });
          });
        },
      },
      { highWaterMark: 0 },
    );
    const got = await runTest(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(collect({ timeoutMs: 1000 }));
        for (let i = 0; i < 4; i++) {
          yield* until(() => waiting.length > 0);
          yield* settle;
          yield* TestClock.adjust(600);
          waiting.shift()?.();
        }
        return yield* Fiber.join(fiber);
      }),
      { route: () => new Response(body), clock: "test" },
    );
    expect(got.text).toBe("xxxx");
  });
});
