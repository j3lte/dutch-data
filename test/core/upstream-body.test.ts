import { describe, expect, test } from "bun:test";
import { Cause, Clock, Effect, Exit, Fiber, Ref } from "effect";
import { TestClock } from "effect/testing";
import { StaleNotes, type StaleNote } from "../../src/core/cache/stale.ts";
import { withDeadline } from "../../src/core/deadline.ts";
import { clientMessage, isCounted, isFallbackEligible, UpstreamError } from "../../src/core/errors.ts";
import { HostResolver } from "../../src/core/http/public-url.ts";
import { Upstream, type RequestSpec } from "../../src/core/http/upstream.ts";
import { json, runTest, runTestExit, text, world } from "../support/effect.ts";

const T = { clock: "test" } as const;
const URL_X = "https://example.org/x";
const encoder = new TextEncoder();

/** Lets the fake fetch's promises and other real macrotasks settle. */
const flush = Effect.promise(() => new Promise<void>((r) => setTimeout(r, 1)));

/** Run `effect` in a fiber, advancing the TestClock in `stepMs` steps until it is done; its exit and the clock time it ended at. */
function drive<A, E, R>(effect: Effect.Effect<A, E, R>, stepMs = 100, maxSteps = 20_000, onStep?: (at: number) => void) {
  return Effect.gen(function* () {
    const timed = Effect.exit(effect).pipe(Effect.flatMap((exit) => Effect.map(Clock.currentTimeMillis, (at) => ({ exit, at }))));
    const fiber = yield* Effect.forkChild(timed);
    for (let i = 0; i < maxSteps; i++) {
      yield* flush;
      if (fiber.pollUnsafe()) return yield* Fiber.join(fiber);
      yield* TestClock.adjust(stepMs);
      onStep?.(yield* Clock.currentTimeMillis);
    }
    throw new Error("fiber did not finish");
  });
}

function failure<A, E>(exit: Exit.Exit<A, E>): E {
  if (Exit.isSuccess(exit)) throw new Error("expected a failure");
  const reason = exit.cause.reasons.find((r) => r._tag === "Fail");
  if (!reason || reason._tag !== "Fail") throw new Error("expected a Fail reason");
  return reason.error;
}

function calls(): number {
  return world().calls.length;
}

type Spec = Omit<RequestSpec, "url"> & { url?: string };

function getJson<A>(spec: Spec & { cache?: { key: string; ttlSeconds: number } }) {
  return Upstream.use((u) => u.json<A>({ url: URL_X, ...spec }));
}

function getText(spec: Spec) {
  return Upstream.use((u) => u.text({ url: URL_X, ...spec }));
}

function status(spec: Spec) {
  return Upstream.use((u) => u.request({ url: URL_X, ...spec })).pipe(Effect.map((r) => r.status));
}

/** Sends a partial JSON body, then fails the stream the way a socket reset does. */
function resetMidBody(): Response {
  let pulls = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulls++ === 0) c.enqueue(encoder.encode('{"a":'));
        else c.error(new TypeError("terminated"));
      },
    }),
    { headers: { "content-type": "application/json" } },
  );
}

/** Sends a partial body, then never another byte. Records whether it was cancelled. */
function stalledBody(state: { cancelled: boolean }): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode('{"a":'));
      },
      cancel() {
        state.cancelled = true;
      },
    }),
  );
}

describe("Upstream redirects", () => {
  test("API-key headers never follow a redirect to another origin", () =>
    runTest(getJson({ source: "t", url: "https://api.example.org/a", headers: { "x-api-key": "secret" } }), {
      route: (url) => {
        if (url.hostname === "api.example.org" && url.pathname === "/a") return new Response(null, { status: 302, headers: { location: "/b" } });
        if (url.hostname === "api.example.org" && url.pathname === "/b")
          return new Response(null, { status: 301, headers: { location: "https://cdn.other.example/c" } });
        return json({ ok: true });
      },
    }).then((v) => {
      expect(v).toEqual({ ok: true });
      const c = world().calls;
      expect(c.map((x) => x.url)).toEqual(["https://api.example.org/a", "https://api.example.org/b", "https://cdn.other.example/c"]);
      expect(c[1]?.headers["x-api-key"]).toBe("secret");
      expect(c[2]?.headers["x-api-key"]).toBeUndefined();
      expect(c[2]?.headers["user-agent"]).toContain("dutch-data/");
      expect(c[2]?.headers.accept).toBe("application/json");
      // fetch must hand 3xx back instead of following them itself
      expect(c.map((x) => x.redirect)).toEqual(["manual", "manual", "manual"]);
    }));

  test("303 after POST continues as GET without body; 301 after POST too; 307 keeps POST and body", async () => {
    const to = (s: number) => (url: URL) => (url.pathname === "/post" ? new Response(null, { status: s, headers: { location: "/result" } }) : json({ done: true }));
    for (const s of [303, 301, 302]) {
      expect(await runTest(getJson({ source: "t", url: "https://example.org/post", method: "POST", body: "{}" }), { route: to(s) })).toEqual({ done: true });
      expect(world().calls[0]?.body).toBe("{}");
      expect(world().calls[1]).toMatchObject({ method: "GET", url: "https://example.org/result" });
      expect(world().calls[1]?.body).toBeUndefined();
    }
    await runTest(getJson({ source: "t", url: "https://example.org/post", method: "POST", body: "{}" }), { route: to(307) });
    expect(world().calls[1]).toMatchObject({ method: "POST", body: "{}" });
  });

  test("a redirect from GET keeps GET", async () => {
    await runTest(getJson({ source: "t", url: "https://example.org/post" }), {
      route: (url) => (url.pathname === "/post" ? new Response(null, { status: 301, headers: { location: "/r" } }) : json({})),
    });
    expect(world().calls.map((c) => c.method)).toEqual(["GET", "GET"]);
  });

  test("more than 5 redirects: refused, not retried", async () => {
    const exit = await runTestExit(status({ source: "t" }), {
      route: (url) => new Response(null, { status: 302, headers: { location: `/r${url.pathname.length}` } }),
    });
    expect(failure(exit)).toMatchObject({ reason: "refused", message: "too many redirects", url: URL_X });
    expect(calls()).toBe(6);
  });

  test("an invalid Location or a non-http(s) target is refused, not retried", async () => {
    const bad = await runTestExit(status({ source: "t" }), { route: () => new Response(null, { status: 302, headers: { location: "http://[::1" } }) });
    expect(failure(bad)).toMatchObject({ reason: "refused", status: 302, message: "redirect with an invalid Location header" });
    expect(calls()).toBe(1);
    const ftp = await runTestExit(status({ source: "t" }), { route: () => new Response(null, { status: 301, headers: { location: "ftp://example.org/f" } }) });
    expect(failure(ftp)).toMatchObject({ reason: "refused", status: 301, message: "redirect to an unsupported scheme (ftp:)" });
    expect(calls()).toBe(1);
  });

  test("a 3xx without Location is the final response", async () => {
    expect(await runTest(status({ source: "t", allowStatus: [304] }), { route: () => new Response(null, { status: 304 }) })).toBe(304);
  });
});

describe("Upstream allowRedirect", () => {
  const spec = { source: "t", url: "https://example.org/x", allowRedirect: (u: URL) => u.hostname === "example.org" };
  const to = (location: string) => (u: URL) => (u.pathname === "/x" ? new Response(null, { status: 302, headers: { location } }) : json({}));

  test("a hop the caller refuses is not requested; refused, so neither retried nor counted", async () => {
    const exit = await runTestExit(status(spec), { route: to("https://other.example/y") });
    const err = failure(exit);
    expect(err).toMatchObject({ reason: "refused", status: 302 });
    expect(err.message).toContain("other.example");
    expect(isCounted(err)).toBe(false);
    expect(calls()).toBe(1);
  });

  test("an accepted hop is followed", async () => {
    expect(await runTest(status(spec), { route: to("/y") })).toBe(200);
    expect(calls()).toBe(2);
  });
});

describe("Upstream publicOnly", () => {
  test("a non-public first hop is refused without a call", async () => {
    const exit = await runTestExit(status({ source: "t", url: "http://127.0.0.1/admin", publicOnly: true }), { route: () => json({}) });
    const err = failure(exit);
    expect(err).toMatchObject({ reason: "refused" });
    expect(err.message).toContain("non-public");
    expect(isCounted(err)).toBe(false);
    expect(calls()).toBe(0);
  });

  test("every redirect hop is re-checked; the refusal is not retried", async () => {
    const exit = await runTestExit(status({ source: "t", url: "http://93.184.215.14/", publicOnly: true }), {
      route: () => new Response(null, { status: 302, headers: { location: "http://[::ffff:7f00:1]/admin" } }),
    });
    expect(failure(exit).message).toContain("non-public");
    expect(calls()).toBe(1);
  });

  test("DNS rebinding: the request goes to the address that was checked, never re-resolved", async () => {
    let lookups = 0;
    const resolver: HostResolver = async () => (lookups++ === 0 ? [{ address: "93.184.215.14", family: 4 }] : [{ address: "127.0.0.1", family: 4 }]);
    const call = status({ source: "t", url: "http://rebind.test:8080/x?y=1", publicOnly: true }).pipe(Effect.provideService(HostResolver, resolver));
    expect(await runTest(call, { route: () => json({}) })).toBe(200);
    const sent = world().calls[0];
    expect(sent && new URL(sent.url).host).toBe("93.184.215.14:8080");
    expect(sent?.headers.host).toBe("rebind.test:8080");
    expect(lookups).toBe(1);
  });

  test("DNS rebinding over https: pinned address, SNI and certificate check for the host name", async () => {
    const resolver: HostResolver = async () => [{ address: "2606:4700:4700::1111", family: 6 }];
    const call = status({ source: "t", url: "https://rebind.test/x", publicOnly: true }).pipe(Effect.provideService(HostResolver, resolver));
    expect(await runTest(call, { route: () => json({}) })).toBe(200);
    const sent = world().calls[0];
    expect(sent?.url).toBe("https://[2606:4700:4700::1111]/x");
    expect(sent?.headers.host).toBe("rebind.test");
    expect(sent?.tls).toMatchObject({ serverName: "rebind.test" });
    expect(typeof (sent?.tls as { checkServerIdentity?: unknown }).checkServerIdentity).toBe("function");
  });

  test("a public chain passes", async () => {
    expect(
      await runTest(status({ source: "t", url: "http://93.184.215.14/", publicOnly: true }), {
        route: (url) => (url.hostname === "93.184.215.14" ? new Response(null, { status: 302, headers: { location: "http://8.8.8.8/" } }) : json({})),
      }),
    ).toBe(200);
    expect(calls()).toBe(2);
  });
});

describe("Upstream body caps", () => {
  test("a streamed body over maxBytes is refused once, not retried, not counted", async () => {
    const exit = await runTestExit(getText({ source: "t", maxBytes: 1024 }), { route: () => new Response("x".repeat(2048)) });
    const err = failure(exit);
    expect(err).toMatchObject({ reason: "refused", status: 200, message: "response too large (over 1024 bytes)" });
    expect(isCounted(err)).toBe(false);
    expect(isFallbackEligible(err)).toBe(false);
    expect(calls()).toBe(1);
    expect((await runTest(getText({ source: "t", maxBytes: 1024 }), { route: () => new Response("x".repeat(512)) })).length).toBe(512);
  });

  test("a declared content-length over the cap is refused before reading", async () => {
    let pulled = 0;
    let cancelled = false;
    const exit = await runTestExit(getJson({ source: "t", maxBytes: 1024 }), {
      route: () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(c) {
              pulled++;
              c.enqueue(encoder.encode("{}"));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { "content-length": "999999" } },
        ),
    });
    expect(failure(exit)).toMatchObject({ reason: "refused", message: "response too large (999999 bytes, limit 1024)" });
    expect(calls()).toBe(1);
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(1); // the stream's own prefetch at most; nothing read by us
  });

  test("the default cap comes from UpstreamSettings (64 MiB)", async () => {
    const exit = await runTestExit(getText({ source: "t" }), {
      route: () => new Response("{}", { headers: { "content-length": String(64 * 1024 * 1024 + 1) } }),
    });
    expect(failure(exit)).toMatchObject({ message: `response too large (${64 * 1024 * 1024 + 1} bytes, limit ${64 * 1024 * 1024})` });
  });
});

describe("Upstream body reads", () => {
  test("json, text and bytes count the body bytes", () =>
    runTest(
      Effect.gen(function* () {
        const u = yield* Upstream;
        expect(yield* u.json({ source: "j", url: URL_X })).toEqual({ a: 1 });
        expect(yield* u.text({ source: "j", url: URL_X })).toBe('{"a":1}');
        expect([...(yield* u.bytes({ source: "j", url: URL_X }))]).toEqual([...encoder.encode('{"a":1}')]);
        expect((yield* u.stats()).j).toEqual({ calls: 3, bytes: 21, retries: 0 });
      }),
      { route: () => json({ a: 1 }) },
    ));

  test("text keeps a byte order mark (callers strip it)", async () => {
    expect(await runTest(getText({ source: "t" }), { route: () => new Response("\uFEFFhoi") })).toBe("\uFEFFhoi");
  });

  test("a reset mid-body: json retries the whole request", () =>
    runTest(
      Effect.gen(function* () {
        const { exit } = yield* drive(getJson({ source: "t" }));
        expect(Exit.isSuccess(exit) && exit.value).toEqual({ a: 1 });
        expect(calls()).toBe(2);
        expect((yield* Upstream.use((u) => u.stats())).t?.retries).toBe(1);
      }),
      { ...T, route: () => (calls() === 1 ? resetMidBody() : json({ a: 1 })) },
    ));

  test("a stalled body times out with the route timeout and text retries it", () => {
    const state = { cancelled: false };
    return runTest(
      Effect.gen(function* () {
        const { exit, at } = yield* drive(getText({ source: "t", timeoutMs: 50 }), 10);
        expect(Exit.isSuccess(exit) && exit.value).toBe("done");
        expect(calls()).toBe(2);
        expect(state.cancelled).toBe(true);
        expect(at).toBeGreaterThanOrEqual(50);
      }),
      { ...T, route: () => (calls() === 1 ? stalledBody(state) : new Response("done")) },
    );
  });

  test("a body-read failure without retries left: UpstreamError status 0, counted, client-readable", () =>
    runTest(
      Effect.gen(function* () {
        const { exit } = yield* drive(getJson({ source: "t", retries: 1 }));
        const err = failure(exit);
        expect(err).toBeInstanceOf(UpstreamError);
        expect(err).toMatchObject({ status: 0, reason: "network", message: "connection failed while reading the response body: terminated" });
        expect(isCounted(err)).toBe(true);
        expect(clientMessage(Exit.isFailure(exit) ? exit.cause : Cause.empty, 0).expected).toBe(true);
        expect(calls()).toBe(2);
      }),
      { ...T, route: () => resetMidBody() },
    ));

  test("a stalled body without retries left fails with reason timeout", () =>
    runTest(
      Effect.gen(function* () {
        const { exit, at } = yield* drive(getText({ source: "t", retries: 0, timeoutMs: 30 }), 10);
        expect(failure(exit)).toMatchObject({ status: 0, reason: "timeout", message: "timeout while reading the response body" });
        expect(at).toBeLessThanOrEqual(40);
      }),
      { ...T, route: () => stalledBody({ cancelled: false }) },
    ));

  test("invalid JSON is refused with the host, not retried", async () => {
    const exit = await runTestExit(getJson({ source: "t" }), { route: () => text("<html>oops</html>", 200, "text/html") });
    expect(failure(exit)).toMatchObject({ reason: "refused", status: 200, message: "invalid JSON from example.org", url: URL_X });
    expect(calls()).toBe(1);
  });

  const html = { route: () => text("<html>secret-key-123456</html>", 200, "text/html") };

  test("`report` words the refusal of a body that is no JSON, the secret masked", async () => {
    const spec = { source: "t", secret: "secret-key-123456", report: (body: string) => `said ${body} to secret-key-123456` };
    const exit = await runTestExit(getJson(spec), html);
    expect(failure(exit)).toMatchObject({ reason: "refused", status: 200, message: "example.org: said <html>***</html> to ***", url: URL_X });
    expect(calls()).toBe(1);
  });

  test("`report` without a text of its own leaves the usual message", async () => {
    const exit = await runTestExit(getJson({ source: "t", report: () => undefined }), html);
    expect(failure(exit)).toMatchObject({ reason: "refused", status: 200, message: "invalid JSON from example.org" });
  });

  test.each([
    ["json", 400, 1],
    ["text", 400, 1],
    ["json", 503, 3],
    ["text", 503, 3],
  ] as const)("`report` words an error status too: %s, %i, the same tries", async (kind, status, tries) => {
    const spec = { source: "t", retries: 2, secret: "secret-key-123456", report: (body: string) => `said ${body} to secret-key-123456` };
    const route = () => new Response("<e>secret-key-123456</e>", { status, statusText: "Not Now" });
    const ask: Effect.Effect<unknown, unknown, Upstream> = kind === "json" ? getJson(spec) : getText(spec);
    const { exit } = await runTest(drive(ask), { ...T, route });
    expect(failure(exit)).toMatchObject({ reason: "status", status, message: `${status} Not Now: said <e>***</e> to ***`, url: URL_X });
    expect(calls()).toBe(tries);
  });

  test("an error status without a report keeps its message: the first 300 characters on one line", async () => {
    const body = `<html>\n  ${"x".repeat(400)}`;
    const route = () => new Response(body, { status: 400, statusText: "Bad Request" });
    const want = `400 Bad Request: ${body.slice(0, 300).replace(/\s+/g, " ")}`;
    for (const report of [undefined, () => undefined])
      expect(failure(await runTestExit(getText({ source: "t", ...(report ? { report } : {}) }), { route }))).toMatchObject({ reason: "status", status: 400, message: want });
  });

  test("an error status without a body asks for no report", async () => {
    const route = () => new Response(null, { status: 404, statusText: "Not Found" });
    const exit = await runTestExit(getText({ source: "t", report: () => "never" }), { route });
    expect(failure(exit)).toMatchObject({ status: 404, message: "404 Not Found" });
  });

  test("interrupt mid-body cancels the stream and aborts the fetch", () => {
    const state = { cancelled: false };
    let signal: AbortSignal | undefined;
    return runTest(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(getText({ source: "t" }));
        yield* flush;
        yield* flush;
        expect(calls()).toBe(1);
        expect(signal?.aborted).toBe(false);
        yield* Fiber.interrupt(fiber);
        yield* flush;
        expect(state.cancelled).toBe(true);
        expect(signal?.aborted).toBe(true);
      }),
      {
        ...T,
        route: (_u, call) => {
          signal = call.signal;
          return stalledBody(state);
        },
      },
    );
  });
});

/** Runs `f` with a StaleNotes ref; returns its result and the notes. */
function withNotes<A, E, R>(f: Effect.Effect<A, E, R>): Effect.Effect<{ value: A; notes: StaleNote[] }, E, R> {
  return Effect.gen(function* () {
    const ref = yield* Ref.make<StaleNote[]>([]);
    const value = yield* f.pipe(Effect.provideService(StaleNotes, ref));
    return { value, notes: yield* Ref.get(ref) };
  });
}

describe("Upstream read", () => {
  /** `request()` (400 allowed), then `read()` of its body. */
  function requestThenRead(spec: Spec) {
    return Effect.scoped(
      Upstream.use((u) =>
        Effect.gen(function* () {
          const full = { url: URL_X, allowStatus: [400], ...spec };
          const res = yield* u.request(full);
          return yield* u.read(res, full);
        }),
      ),
    );
  }

  test("reads the body of a request() response as text (BOM kept) and counts the bytes", async () => {
    const r = await runTest(
      Effect.gen(function* () {
        const body = yield* requestThenRead({ source: "r" });
        return { body, stats: yield* Upstream.use((u) => u.stats()) };
      }),
      { route: () => text("\ufeffoops", 400) },
    );
    expect(r.body).toBe("\ufeffoops");
    expect(r.stats.r?.bytes).toBe(7);
  });

  test("a body over maxBytes is refused, not counted, not fallback-eligible", async () => {
    const err = failure(await runTestExit(requestThenRead({ source: "r", maxBytes: 100 }), { route: () => text("x".repeat(500), 400) }));
    expect(err).toMatchObject({ reason: "refused", status: 400, message: "response too large (over 100 bytes)" });
    expect(isCounted(err)).toBe(false);
    expect(isFallbackEligible(err)).toBe(false);
  });

  test("a declared content-length over the cap is refused unread", async () => {
    const err = failure(
      await runTestExit(requestThenRead({ source: "r", maxBytes: 100 }), { route: () => new Response("{}", { status: 400, headers: { "content-length": "5000" } }) }),
    );
    expect(err).toMatchObject({ reason: "refused", message: "response too large (5000 bytes, limit 100)" });
  });

  test("a reset mid-body fails with reason network (no retry: the response is in hand)", async () => {
    const err = failure(await runTestExit(requestThenRead({ source: "r" }), { route: () => resetMidBody() }));
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err).toMatchObject({ reason: "network", message: "connection failed while reading the response body: terminated" });
    expect(calls()).toBe(1);
  });

  test("a stalled body fails with reason timeout after the route timeout, stream cancelled", () => {
    const state = { cancelled: false };
    return runTest(
      Effect.gen(function* () {
        const { exit, at } = yield* drive(requestThenRead({ source: "r", timeoutMs: 30 }), 10);
        expect(failure(exit)).toMatchObject({ reason: "timeout", message: "timeout while reading the response body" });
        expect(at).toBeLessThanOrEqual(60);
        expect(state.cancelled).toBe(true);
      }),
      { ...T, route: () => stalledBody(state) },
    );
  });

  test("the deadline cuts the read: reason deadline", () =>
    runTest(
      Effect.gen(function* () {
        const { exit } = yield* drive(requestThenRead({ source: "r", timeoutMs: 120_000 }).pipe(withDeadline("t", 60)), 1000);
        expect(failure(exit)).toMatchObject({ reason: "deadline" });
        expect(isFallbackEligible(failure(exit))).toBe(true);
      }),
      { ...T, route: () => stalledBody({ cancelled: false }) },
    ));
});

describe("Upstream scan", () => {
  /** `request()`, then `scan()` of its body into `push`. */
  function requestThenScan(spec: Spec, push: (chunk: Uint8Array) => boolean) {
    return Effect.scoped(
      Upstream.use((u) =>
        Effect.gen(function* () {
          const full = { url: URL_X, ...spec };
          const res = yield* u.request(full);
          return yield* u.scan(res, full, push);
        }),
      ),
    );
  }

  /** A body of `n` chunks of 10 bytes; records how many were pulled and whether the stream was cancelled. */
  function chunked(n: number, state: { pulled: number; cancelled: boolean }): Response {
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(c) {
          if (state.pulled++ >= n) return c.close();
          c.enqueue(encoder.encode("0123456789"));
        },
        cancel() {
          state.cancelled = true;
        },
      }),
    );
  }

  test("pushes every chunk to the end and counts the bytes", async () => {
    const got: string[] = [];
    const r = await runTest(
      Effect.gen(function* () {
        const scanned = yield* requestThenScan({ source: "s" }, (c) => {
          got.push(new TextDecoder().decode(c));
          return false;
        });
        return { scanned, stats: yield* Upstream.use((u) => u.stats()) };
      }),
      { route: () => chunked(3, { pulled: 0, cancelled: false }) },
    );
    expect(got.join("")).toBe("0123456789".repeat(3));
    expect(r.scanned).toEqual({ bytes: 30, stopped: false, over: false });
    expect(r.stats.s?.bytes).toBe(30);
  });

  test("push returning true stops the read and cancels the stream", async () => {
    const state = { pulled: 0, cancelled: false };
    const r = await runTest(requestThenScan({ source: "s" }, () => true), { route: () => chunked(1000, state) });
    expect(r).toEqual({ bytes: 10, stopped: true, over: false });
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThan(10);
  });

  test("more than maxBytes stops with over (no refusal): the caller answers from what it got", async () => {
    const state = { pulled: 0, cancelled: false };
    const r = await runTest(requestThenScan({ source: "s", maxBytes: 25 }, () => false), { route: () => chunked(1000, state) });
    expect(r).toEqual({ bytes: 30, stopped: false, over: true });
    expect(state.cancelled).toBe(true);
  });

  test("a reset mid-body fails with reason network", async () => {
    const err = failure(await runTestExit(requestThenScan({ source: "s" }, () => false), { route: () => resetMidBody() }));
    expect(err).toMatchObject({ reason: "network", message: "connection failed while reading the response body: terminated" });
  });

  test("a stalled body fails with reason timeout after the route timeout, stream cancelled", () => {
    const state = { cancelled: false };
    return runTest(
      Effect.gen(function* () {
        const { exit, at } = yield* drive(requestThenScan({ source: "s", timeoutMs: 30 }, () => false), 10);
        expect(failure(exit)).toMatchObject({ reason: "timeout", message: "timeout while reading the response body" });
        expect(at).toBeLessThanOrEqual(60);
        expect(state.cancelled).toBe(true);
      }),
      { ...T, route: () => stalledBody(state) },
    );
  });

  test("the deadline cuts the scan: reason deadline", () =>
    runTest(
      Effect.gen(function* () {
        const { exit } = yield* drive(requestThenScan({ source: "s", timeoutMs: 120_000 }, () => false).pipe(withDeadline("t", 60)), 1000);
        expect(failure(exit)).toMatchObject({ reason: "deadline" });
      }),
      { ...T, route: () => stalledBody({ cancelled: false }) },
    ));
});

describe("Upstream cache routing", () => {
  const START = Date.parse("2026-12-17T12:00:00Z");
  const cache = { key: "k", ttlSeconds: 600 };

  test("json with cache: the second call is a hit; after the TTL a 503 answers stale with a note", () => {
    let up = true;
    return runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        expect(yield* getJson({ source: "tk", cache })).toEqual({ v: 1 });
        expect(yield* getJson({ source: "tk", cache })).toEqual({ v: 1 });
        expect(calls()).toBe(1);
        yield* TestClock.adjust("11 minutes");
        up = false;
        const { value, notes } = yield* withNotes(getJson({ source: "tk", cache, retries: 0 }));
        expect(value).toEqual({ v: 1 });
        expect(calls()).toBe(2);
        expect(notes).toHaveLength(1);
        expect(notes[0]).toMatchObject({ source: "tk", fetchedAt: START });
        expect(notes[0]?.reason).toContain("503");
      }),
      { ...T, route: () => (up ? json({ v: 1 }) : text("down", 503)) },
    );
  });

  test("text with cache: the second call is a hit", async () => {
    await runTest(
      Effect.gen(function* () {
        expect(yield* getText({ source: "t", cache } as Spec)).toBe("x");
        expect(yield* Upstream.use((u) => u.text({ source: "t", url: URL_X, cache }))).toBe("x");
      }),
      { route: () => new Response("x") },
    );
    expect(calls()).toBe(1);
  });

  test("Review Focus 4: a body still streaming at the deadline margin is cut; the stale value answers in time", () => {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let cancelled = false;
    let streaming = false;
    return runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        expect(yield* getJson({ source: "tk", cache })).toEqual({ v: 1 });
        yield* TestClock.adjust("11 minutes");
        streaming = true;
        const t0 = yield* Clock.currentTimeMillis;
        // a long route timeout: only the deadline can cut the read
        const call = withDeadline("t", 60)(withNotes(getJson({ source: "tk", cache, timeoutMs: 120_000 })));
        let last = t0;
        const { exit, at } = yield* drive(call, 1000, 200, (now) => {
          // one chunk per 10 s, never the end
          if (now - last >= 10_000) {
            last = now;
            controller?.enqueue(encoder.encode(" ".repeat(10)));
          }
        });
        expect(Exit.isSuccess(exit)).toBe(true);
        const out = Exit.isSuccess(exit) ? exit.value : undefined;
        expect(out?.value).toEqual({ v: 1 });
        expect(out?.notes).toHaveLength(1);
        // cut by the deadline itself, not a route timeout that then found no time for a retry
        expect(out?.notes[0]?.reason).toBe("timeout while reading the response body; no time left within the tool's deadline");
        expect(at - t0).toBeLessThanOrEqual(55_000);
        expect(at - t0).toBeGreaterThanOrEqual(50_000);
        expect(cancelled).toBe(true);
        expect(calls()).toBe(2);
      }),
      {
        ...T,
        route: () =>
          streaming
            ? new Response(
                new ReadableStream<Uint8Array>({
                  start(c) {
                    controller = c;
                    c.enqueue(encoder.encode('{"v":'));
                  },
                  cancel() {
                    cancelled = true;
                  },
                }),
              )
            : json({ v: 1 }),
      },
    );
  });
});
