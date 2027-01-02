/**
 * OData helpers on Upstream (src/core/http/odata.ts): GET with the server's error messages and the caller's own
 * refusals, server-driven paging. The pure builders (lit/and/or/qs/odataMessage) are tested in test/lib/odata.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { TestClock } from "effect/testing";
import { withDeadline } from "../../src/core/deadline.ts";
import { BREAKER, Breaker } from "../../src/core/breaker.ts";
import { Cache } from "../../src/core/cache/cache.ts";
import { SourceUnavailable, UpstreamError } from "../../src/core/errors.ts";
import { followNextLinks, getJson, getPage, isMalformed } from "../../src/core/http/odata.ts";
import { Upstream } from "../../src/core/http/upstream.ts";
import { resetMidBody, stalledBody } from "../support/broken-bodies.ts";
import { json, type Route, runDriven, runDrivenExit, runTest, runTestExit, type TestServices, text, world } from "../support/effect.ts";

const O = { source: "testsrc", retries: 1 };
const API = "https://odata.example/T/TypedDataSet?$format=json";

class BadQuery {
  readonly _tag = "BadQuery";
  constructor(readonly message: string) {}
}
class TooBig {
  readonly _tag = "TooBig";
  constructor(readonly message: string) {}
}
function tooBig(body: string, message: string): TooBig | undefined {
  return body.includes("too big") ? new TooBig(message) : undefined;
}

function failure<A, E>(exit: Exit.Exit<A, E>): E {
  if (Exit.isSuccess(exit)) throw new Error("expected a failure");
  const reason = exit.cause.reasons.find((r) => r._tag === "Fail");
  if (!reason || reason._tag !== "Fail") throw new Error("expected a Fail reason");
  return reason.error;
}

describe("getJson", () => {
  test("ok: parsed JSON, accept header, counted under the caller's source", async () => {
    const r = await runTest(
      Effect.gen(function* () {
        const v = yield* getJson<{ value: number[] }>(API, O);
        return { v, stats: yield* Upstream.use((u) => u.stats()) };
      }),
      { route: () => json({ value: [1] }) },
    );
    expect(r.v).toEqual({ value: [1] });
    expect(r.stats.testsrc?.calls).toBe(1);
    expect(world().calls[0]?.headers.accept).toBe("application/json");
  });

  test("a 400 is an UpstreamError of the caller's source with the server message and the decoded URL", async () => {
    const exit = await runTestExit(getJson(API + "&$filter=a%20eq%201", O), { route: () => json({ error: { message: "Bad filter" } }, 400) });
    const err = failure(exit);
    expect(err).toBeInstanceOf(UpstreamError);
    const e = err as UpstreamError;
    expect(e.source).toBe("testsrc");
    expect(e.status).toBe(400);
    expect(e.reason).toBe("status");
    expect(e.url).toContain("odata.example");
    expect(e.message).toContain("Bad filter");
    expect(e.message).toContain("GET https://odata.example/T/TypedDataSet?$format=json&$filter=a eq 1");
    expect(world().calls.length).toBe(1);
  });

  test("a long URL is cut at 300 characters in the message", async () => {
    const exit = await runTestExit(getJson(`${API}&$filter=${"x".repeat(500)}`, O), { route: () => text("nope", 404) });
    const msg = (failure(exit) as UpstreamError).message;
    expect(msg).toContain("…");
    expect(msg.length).toBeLessThan(400);
  });

  test("a 500 the caller's `refuse` recognises is that error, without a retry", async () => {
    const exit = await runTestExit(getJson(API, { ...O, refuse: tooBig }), {
      route: () => json({ "odata.error": { message: { value: "result too big" } } }, 500),
    });
    const err = failure(exit);
    expect(err).toBeInstanceOf(TooBig);
    expect((err as TooBig).message).toBe("result too big");
    expect(world().calls.length).toBe(1);
  });

  test("a 400 with badRequest fails with the mapped error (the mapper gets the body and the server message)", async () => {
    const seen: string[][] = [];
    const exit = await runTestExit(
      getJson(API, {
        ...O,
        badRequest: (b, m) => {
          seen.push([b, m]);
          return new BadQuery(m);
        },
      }),
      { route: () => json({ error: { message: "bad filter" } }, 400) },
    );
    const err = failure(exit);
    expect(err).toBeInstanceOf(BadQuery);
    expect((err as BadQuery).message).toBe("bad filter");
    expect(seen).toEqual([[JSON.stringify({ error: { message: "bad filter" } }), "bad filter"]]);
    expect(world().calls.length).toBe(1);
  });

  test("a 400 without badRequest is the same UpstreamError as before", async () => {
    const exit = await runTestExit(getJson(API, O), { route: () => json({ error: { message: "bad filter" } }, 400) });
    const err = failure(exit) as UpstreamError;
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err.status).toBe(400);
    expect(err.reason).toBe("status");
    expect(err.message).toBe(`bad filter (GET ${API})`);
  });

  test("badRequest returning undefined keeps the UpstreamError", async () => {
    const exit = await runTestExit(getJson(API, { ...O, badRequest: () => undefined }), { route: () => json({ error: { message: "bad filter" } }, 400) });
    const err = failure(exit) as UpstreamError;
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err.status).toBe(400);
    expect(err.message).toBe(`bad filter (GET ${API})`);
  });

  test("a mapped 400 counts nothing towards the cutoff", async () => {
    const state = await runTest(
      Effect.gen(function* () {
        for (let i = 0; i < BREAKER.failures * 2; i++) yield* Effect.flip(getJson(API, { ...O, badRequest: (_b, m) => new BadQuery(m) }));
        return yield* Breaker.use((b) => b.state("testsrc"));
      }),
      { route: () => json({ error: { message: "bad filter" } }, 400) },
    );
    expect(state).toMatchObject({ _tag: "closed" });
    expect((state as { failures: number[] }).failures.length).toBe(0);
  });

  test("refuse gets the raw body and the extracted message", async () => {
    const seen: string[][] = [];
    await runTestExit(
      getJson(API, {
        ...O,
        refuse: (b, m) => {
          seen.push([b, m]);
          return undefined;
        },
      }),
      { route: () => text("Bad Request - not supported here", 500) },
    );
    expect(seen).toEqual([["Bad Request - not supported here", "Bad Request - not supported here"]]);
  });

  test("without `refuse` the same 500 is retried like any other", async () => {
    let n = 0;
    const v = await runTest(getJson(API, O), {
      route: () => (n++ === 0 ? json({ "odata.error": { message: { value: "result too big" } } }, 500) : json({ value: [1] })),
      env: { },
    });
    expect(v).toEqual({ value: [1] });
    expect(world().calls.length).toBe(2);
  });

  test("another 500 is retried; 'not supported' is not", async () => {
    let n = 0;
    expect(await runDriven(getJson(API, O), { route: () => (n++ === 0 ? text("transient", 500) : json({ value: [] })) })).toEqual({ value: [] });
    const exit = await runTestExit(getJson(API, O), { route: () => text("The query option $orderby is not supported", 500) });
    const err = failure(exit) as UpstreamError;
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err.status).toBe(500);
    expect(err.message).toContain("$orderby is not supported");
    expect(world().calls.length).toBe(1);
  });

  test("an unexplained 500 that keeps failing ends as an UpstreamError after the retries", async () => {
    const exit = await runDrivenExit(getJson(API, { ...O, retries: 1 }), { route: () => text("boom", 500) });
    const err = failure(exit) as UpstreamError;
    expect(err.status).toBe(500);
    expect(err.source).toBe("testsrc");
  });

  test("a persistent 500 opens the cutoff after 5 calls; the 6th makes no request", async () => {
    const r = await runTest(
      Effect.gen(function* () {
        for (let i = 0; i < BREAKER.failures; i++) yield* Effect.flip(getJson(API, { ...O, retries: 0 }));
        const before = world().calls.length;
        const sixth = yield* Effect.flip(getJson(API, { ...O, retries: 0 }));
        return { before, sixth, state: yield* Breaker.use((b) => b.state("testsrc")) };
      }),
      { route: () => text("boom", 500) },
    );
    expect(r.state._tag).toBe("open");
    expect(r.sixth).toBeInstanceOf(SourceUnavailable);
    expect(world().calls.length).toBe(r.before);
  });

  test("a 500 the caller refuses does not reset counted failures", async () => {
    const state = await runTest(
      Effect.gen(function* () {
        for (let i = 0; i < BREAKER.failures - 1; i++) yield* Effect.flip(getJson(API, { ...O, retries: 0 }));
        yield* Effect.flip(getJson(`${API}&$top=1`, { ...O, retries: 0, refuse: tooBig }));
        return yield* Breaker.use((b) => b.state("testsrc"));
      }),
      { route: (u) => (u.searchParams.has("$top") ? json({ "odata.error": { message: { value: "result too big" } } }, 500) : text("boom", 500)) },
    );
    expect(state).toMatchObject({ _tag: "closed" });
    expect((state as { failures: number[] }).failures.length).toBe(BREAKER.failures - 1);
  });

  test("invalid JSON is refused naming the host, with the status", async () => {
    const exit = await runTestExit(getJson(API, O), { route: () => text("<html/>", 200, "text/html") });
    const err = failure(exit) as UpstreamError;
    expect(err.reason).toBe("refused");
    expect(err.status).toBe(200);
    expect(err.message).toBe("invalid JSON from odata.example");
  });

  test("an HTML error body becomes '(HTML error page)'", async () => {
    const exit = await runTestExit(getJson(API, O), { route: () => text("<html><body>x</body></html>", 404, "text/html") });
    expect((failure(exit) as UpstreamError).message).toContain("(HTML error page)");
  });

  test("maxBytes caps the error body read and the success body", async () => {
    const big = JSON.stringify({ value: "x".repeat(2000) });
    const exit = await runTestExit(getJson(API, { ...O, maxBytes: 100 }), { route: () => text(big) });
    expect((failure(exit) as UpstreamError).reason).toBe("refused");
    const exit2 = await runTestExit(getJson(API, { ...O, maxBytes: 100 }), { route: () => text("y".repeat(2000), 400) });
    const e2 = failure(exit2) as UpstreamError;
    expect(e2.status).toBe(400);
    expect(e2.reason).toBe("status");
  });

  test("an unreadable error body leaves the status error with an empty message part", async () => {
    const exit = await runTestExit(getJson(API, O), { route: () => new Response(null, { status: 405 }) });
    const err = failure(exit) as UpstreamError;
    expect(err.status).toBe(405);
    expect(err.message).toBe(` (GET ${API})`);
  });

  test("a status outside the error list (403) fails through Upstream, not read here", async () => {
    const exit = await runTestExit(getJson(API, O), { route: () => text("denied", 403) });
    const err = failure(exit) as UpstreamError;
    expect(err.status).toBe(403);
    expect(world().calls.length).toBe(1);
  });

  test("a deadline-cut error body read fails deadline instead of being swallowed", async () => {
    const exit = await runTestExit(
      getJson(API, O).pipe(withDeadline("t", 0)),
      { route: () => json({ error: { message: "Bad" } }, 400), clock: "test" },
    );
    const err = failure(exit);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).reason).toBe("deadline");
  });
});

describe("getJson: an allowed 500 under a tight deadline", () => {
  test("a follow-up the deadline cuts still counts the 500 once for the cutoff", async () => {
    const { reason, state } = await runTest(
      Effect.gen(function* () {
        // 200 ms past the margin: the follow-up's first try gets its 500, its backoff (>= 375 ms) no longer fits
        const exit = yield* Effect.exit(getJson(API, O).pipe(withDeadline("t", 5.2)));
        const err = Exit.isFailure(exit) ? exit.cause.reasons.find((r) => r._tag === "Fail") : undefined;
        return {
          reason: err?._tag === "Fail" ? (err.error as UpstreamError).reason : undefined,
          state: yield* Breaker.use((b) => b.state("testsrc")),
        };
      }),
      { route: () => text("Internal Server Error", 500), clock: "test" },
    );
    expect(reason).toBe("deadline");
    expect(state._tag).toBe("closed");
    expect(state._tag === "closed" ? state.failures.length : -1).toBe(1);
  });

  test("a follow-up that fails on its own (counted) is not counted twice", async () => {
    const state = await runTest(
      Effect.gen(function* () {
        yield* Effect.exit(getJson(API, { ...O, retries: 0 }));
        return yield* Breaker.use((b) => b.state("testsrc"));
      }),
      { route: () => text("Internal Server Error", 500), clock: "test" },
    );
    expect(state._tag === "closed" ? state.failures.length : -1).toBe(1);
  });
});

/** Answers in turn; the last one goes on. */
function inTurn(...answers: (() => Response)[]): Route {
  return () => (answers[Math.min(world().calls.length, answers.length) - 1] as () => Response)();
}

/** What `ask` ended with, the requests it took and the cutoff afterwards. */
function outcome(ask: Effect.Effect<unknown, unknown, TestServices>, route: Route) {
  const seen = Effect.gen(function* () {
    const exit = yield* Effect.exit(ask);
    const state = yield* Breaker.use((b) => b.state("testsrc"));
    return { exit, asked: world().calls.length, counted: state._tag === "closed" ? state.failures.length : -1 };
  });
  return runDriven(seen, { route });
}

describe("getJson: a body that breaks off", () => {
  const whole = () => json({ value: [1] });
  const internal = () => text("Internal Server Error", 500);
  const SPEC = { ...O, retries: 2, timeoutMs: 1_000 };

  test.each([["a reset", () => resetMidBody()], ["a stall", () => stalledBody()]])("%s, then fine: asked again, nothing counted", async (_name, broken) => {
    const r = await outcome(getJson(API, SPEC), inTurn(broken, whole));
    expect(r).toEqual({ exit: Exit.succeed({ value: [1] }), asked: 2, counted: 0 });
  });

  test.each([["network", () => resetMidBody()], ["timeout", () => stalledBody()]])("%s until the retries are used up: as many requests as Upstream.json sends, counted once", async (reason, broken) => {
    const plain = await outcome(Upstream.use((up) => up.json({ url: API, source: "testsrc", retries: 2, timeoutMs: 1_000 })), broken);
    const r = await outcome(getJson(API, SPEC), broken);
    expect(r).toMatchObject({ asked: 3, counted: 1 });
    expect(failure(r.exit)).toMatchObject({ reason, status: 0 });
    expect({ asked: plain.asked, counted: plain.counted, error: failure(plain.exit) }).toEqual({ asked: 3, counted: 1, error: failure(r.exit) });
  });

  test.each([
    // the backoff (at least 375 ms) goes past the margin of 5 s
    ["before the next try", () => resetMidBody(), 5.3],
    ["while the body is read", () => stalledBody(), 5.5],
  ])("the deadline %s ends it", async (_name, broken, seconds) => {
    const r = await outcome(getJson(API, SPEC).pipe(withDeadline("t", seconds)), broken);
    expect(r.asked).toBe(1);
    expect(failure(r.exit)).toMatchObject({ reason: "deadline" });
  });

  test("a body over the limit is refused, and not asked again", async () => {
    const r = await outcome(getJson(API, { ...SPEC, maxBytes: 10 }), () => json({ value: [1, 2, 3, 4, 5, 6] }));
    expect(r).toMatchObject({ asked: 1, counted: 0 });
    expect(failure(r.exit)).toMatchObject({ reason: "refused" });
  });

  test("a reset, then a 400: the server's message", async () => {
    const r = await outcome(getJson(API, SPEC), inTurn(resetMidBody, () => json({ error: { message: "Bad filter" } }, 400)));
    expect(r).toMatchObject({ asked: 2, counted: 0 });
    expect(failure(r.exit)).toMatchObject({ status: 400, message: expect.stringContaining("Bad filter") });
  });

  test.each([
    { resets: 0, asked: 4 },
    { resets: 1, asked: 4 },
    { resets: 2, asked: 4 },
  ])("$resets resets, then a 500 each time: the tries are shared, and counted once", async ({ resets, asked }) => {
    const r = await outcome(getJson(API, SPEC), inTurn(...Array.from({ length: resets }, () => () => resetMidBody()), internal));
    expect(r).toMatchObject({ asked, counted: 1 });
    expect(failure(r.exit)).toMatchObject({ status: 500 });
  });

  test.each([["a reset", (s: number) => resetMidBody("terminated", s)], ["a stall", (s: number) => stalledBody(undefined, s)]])("%s in the body of a 404 leaves the message empty: no second request", async (_name, broken) => {
    const r = await outcome(getJson(API, SPEC), () => broken(404));
    expect(r).toMatchObject({ asked: 1, counted: 0 });
    expect(failure(r.exit)).toMatchObject({ status: 404, reason: "status" });
  });

  test("a body of a 400 over the limit leaves the message empty too", async () => {
    const r = await outcome(getJson(API, { ...SPEC, maxBytes: 10 }), () => text("y".repeat(2_000), 400));
    expect(r.asked).toBe(1);
    expect(failure(r.exit)).toMatchObject({ status: 400, reason: "status", message: expect.not.stringContaining("yy") });
  });

  test("the deadline in the body of a 404 stays a deadline", async () => {
    const r = await outcome(getJson(API, SPEC).pipe(withDeadline("t", 5.5)), () => stalledBody(undefined, 404));
    expect(failure(r.exit)).toMatchObject({ reason: "deadline" });
  });
});

describe("followNextLinks", () => {
  const PER = 2;
  /** Pages p0 -> p1 -> ... -> p<n-1> under /p<i>; v3 or v4 nextLink key; count on the first page. */
  function pages(n: number, key: "@odata.nextLink" | "odata.nextLink" = "@odata.nextLink") {
    return (u: URL) => {
      const i = Number(u.pathname.slice(2));
      const page: Record<string, unknown> = { value: Array.from({ length: PER }, (_, k) => i * PER + k) };
      if (i === 0) page["@odata.count"] = n * PER;
      if (i + 1 < n) page[key] = `https://odata.example/p${i + 1}`;
      return json(page);
    };
  }
  const FIRST = "https://odata.example/p0";

  test.each([
    { name: "all pages", n: 3, max: Infinity, maxPages: undefined, rows: 6, fetched: 3, next: undefined },
    { name: "row cap: the last page stays whole", n: 5, max: 3, maxPages: undefined, rows: 4, fetched: 2, next: "https://odata.example/p2" },
    { name: "page cap", n: 5, max: Infinity, maxPages: 2, rows: 4, fetched: 2, next: "https://odata.example/p2" },
    { name: "max 0 fetches nothing", n: 3, max: 0, maxPages: undefined, rows: 0, fetched: 0, next: FIRST },
  ])("$name", async ({ n, max, maxPages, rows, fetched, next }) => {
    const r = await runTest(followNextLinks<number>(FIRST, { source: "testsrc", max, ...(maxPages === undefined ? {} : { maxPages }) }), { route: pages(n) });
    expect(r.rows.length).toBe(rows);
    expect(world().calls.length).toBe(fetched);
    expect(r.next).toBe(next);
    if (fetched) expect(r.count).toBe(n * PER);
    else expect(r.count).toBeUndefined();
  });

  test("v3 odata.nextLink; rows come in page order", async () => {
    const r = await runTest(followNextLinks<number>(FIRST, { source: "testsrc", max: 100 }), { route: pages(3, "odata.nextLink") });
    expect(r.rows).toEqual([0, 1, 2, 3, 4, 5]);
    expect(r.next).toBeUndefined();
  });

  test("seed rows count towards max and lead the result", async () => {
    const r = await runTest(followNextLinks<number>("https://odata.example/p1", { source: "testsrc", max: 4, seed: [-2, -1] }), { route: pages(4) });
    expect(r.rows).toEqual([-2, -1, 2, 3]);
    expect(world().calls.map((c) => c.url)).toEqual(["https://odata.example/p1"]);
  });

  test("a page with an empty value is empty", async () => {
    const r = await runTest(followNextLinks<number>(FIRST, { source: "testsrc", max: 10 }), { route: () => json({ value: [] }) });
    expect(r).toEqual({ rows: [] });
  });

  test("an empty page between two others does not end the read", async () => {
    const route = (u: URL) => (u.pathname === "/p1" ? json({ value: [], "@odata.nextLink": "https://odata.example/p2" }) : pages(3)(u));
    const r = await runTest(followNextLinks<number>(FIRST, { source: "testsrc", max: 100 }), { route });
    expect(r.rows).toEqual([0, 1, 4, 5]);
  });

  test("a page error fails the whole read with that page's message", async () => {
    const route = (u: URL) => (u.pathname === "/p1" ? json({ error: { message: "page 2 broke" } }, 400) : pages(3)(u));
    const exit = await runTestExit(followNextLinks<number>(FIRST, { source: "testsrc", max: 100 }), { route });
    expect((failure(exit) as UpstreamError).message).toContain("page 2 broke");
  });

  test("a page whose body breaks off is asked again: no row twice, no row missing", async () => {
    let broken = 0;
    const route = (u: URL) => (u.pathname === "/p1" && broken++ === 0 ? resetMidBody() : pages(3)(u));
    const r = await runDriven(followNextLinks<number>(FIRST, { source: "testsrc", max: 100 }), { route });
    expect(r).toEqual({ rows: [0, 1, 2, 3, 4, 5], count: 6 });
    expect(world().calls.map((c) => new URL(c.url).pathname)).toEqual(["/p0", "/p1", "/p1", "/p2"]);
  });

  test("the caller's refuse applies to a later page", async () => {
    const route = (u: URL) => (u.pathname === "/p1" ? json({ "odata.error": { message: { value: "too big" } } }, 500) : pages(3)(u));
    const exit = await runTestExit(followNextLinks<number, TooBig>(FIRST, { source: "testsrc", max: 100, refuse: tooBig }), { route });
    expect(failure(exit)).toBeInstanceOf(TooBig);
  });

  test("each page is one exchange: pages are sequential", async () => {
    const order: string[] = [];
    await runTest(followNextLinks<number>(FIRST, { source: "testsrc", max: 100 }), {
      route: (u) => {
        order.push(u.pathname);
        return pages(3)(u);
      },
    });
    expect(order).toEqual(["/p0", "/p1", "/p2"]);
  });
});

// ---------- a page that is no page ----------

const P0 = "https://odata.example/p0";
const P1 = "https://odata.example/p1";
const NO_PAGE = "no rows in the answer from odata.example";

/** Bodies with status 200 that are not the rows asked for, and the message each gives. */
const NO_PAGES: [string, unknown, string][] = [
  ["an empty object", {}, NO_PAGE],
  ["null", null, NO_PAGE],
  ["a bare list", [1, 2], NO_PAGE],
  ["a text", "busy", NO_PAGE],
  ["a count without rows", { "@odata.count": 7 }, NO_PAGE],
  ["a next link without rows", { "@odata.nextLink": "https://odata.example/p2" }, NO_PAGE],
  ["value null", { value: null }, NO_PAGE],
  ["value an object", { value: { a: 1 } }, NO_PAGE],
  ["value a text", { value: "abc" }, NO_PAGE],
  ["a v4 error", { error: { code: "500", message: "time limit" } }, "error in the answer from odata.example: time limit"],
  ["a v3 error", { "odata.error": { code: "", message: { value: "time limit" } } }, "error in the answer from odata.example: time limit"],
  ["rows and a v4 error", { value: [1], error: { message: "time limit" } }, "error in the answer from odata.example: time limit"],
  ["rows and a v3 error", { value: [1], "odata.error": { message: { value: "time limit" } } }, "error in the answer from odata.example: time limit"],
  ["rows and an error without a message", { value: [1], error: "broken" }, "error in the answer from odata.example: broken"],
];

/** The pages p0 and p1, of which one is `bad`. */
function badAt(path: string, bad: () => Response) {
  return (u: URL): Response => {
    if (u.pathname === path) return bad();
    return json(u.pathname === "/p0" ? { value: [1], "@odata.nextLink": P1 } : { value: [2] });
  };
}

describe.each(NO_PAGES)("a page that is %s", (_name, body, message) => {
  test.each([
    { at: "/p0", url: P0, calls: 1 },
    { at: "/p1", url: P1, calls: 2 },
  ])("followNextLinks at $at: no short answer", async ({ at, url, calls }) => {
    const exit = await runTestExit(followNextLinks<number>(P0, { ...O, max: 100 }), { route: badAt(at, () => json(body)) });
    const e = failure(exit) as UpstreamError;
    expect(e).toBeInstanceOf(UpstreamError);
    expect(e).toMatchObject({ source: "testsrc", status: 200, reason: "refused", message, url });
    expect(isMalformed(e)).toBe(true);
    expect(world().calls.length).toBe(calls);
  });

  test("getPage", async () => {
    expect(failure(await runTestExit(getPage(P0, O), { route: () => json(body) }))).toMatchObject({ status: 200, reason: "refused", message });
  });
});

describe("getPage", () => {
  test("the page as the server sent it; an empty one too", async () => {
    const page = { value: [1], "@odata.count": 9, "@odata.nextLink": P1 };
    expect(await runTest(getPage<number>(P0, O), { route: () => json(page) })).toEqual(page);
    expect(await runTest(getPage<number>(P0, O), { route: () => json({ value: [] }) })).toEqual({ value: [] });
  });

  test("the error is also seen in the answer after a retried 500", async () => {
    const route = () => (world().calls.length === 1 ? text("boom", 500) : json({ error: { message: "time limit" } }));
    expect(failure(await runTestExit(getPage(P0, O), { route }))).toMatchObject({ message: "error in the answer from odata.example: time limit" });
  });
});

describe("getJson: an error in a body with status 200", () => {
  test("is an error, also where no rows are asked for", async () => {
    const exit = await runTestExit(getJson(API, O), { route: () => json({ error: { message: "time limit" } }) });
    expect(failure(exit)).toMatchObject({ status: 200, reason: "refused", message: "error in the answer from odata.example: time limit" });
  });

  test.each([[{ Title: "T" }], [[1]], [7], ["text"], [{ error: null }], [{ "@odata.context": "$metadata#T", "@odata.null": true }], [[]]])("%j is given as it is", async (body) => {
    expect(await runTest(getJson<unknown>(API, O), { route: () => json(body) })).toEqual(body);
  });
});

describe("getJson: a body that holds nothing", () => {
  test.each([[null], [{}], [{ "@odata.context": "$metadata#T" }], [{ "odata.metadata": "$metadata#T" }]])("%j is a refusal, asked once", async (body) => {
    const out = await runTest(
      Effect.gen(function* () {
        const e = yield* Effect.flip(getJson(API, O));
        return { e, asked: world().calls.length, state: yield* Breaker.use((b) => b.state("testsrc")) };
      }),
      { route: () => json(body) },
    );
    expect(out.e).toMatchObject({ status: 200, reason: "refused", message: "no data in the answer from odata.example" });
    expect(out).toMatchObject({ asked: 1, state: { _tag: "closed", failures: [] } });
  });
});

/** What a caller sees of a bad answer: the failure, the requests, the cutoff, and what the cache then holds. */
async function seen(bad: () => Response, at: string, stored: boolean): Promise<unknown> {
  let broken = !stored;
  const route = (u: URL) => (broken ? badAt(at, bad)(u) : badAt("none", bad)(u));
  return runTest(
    Effect.gen(function* () {
      const ask = (yield* Cache).cached({ source: "testsrc", key: "k", ttlSeconds: 60 }, followNextLinks<number>(P0, { ...O, retries: 2, max: 100 }));
      if (stored) yield* ask;
      yield* TestClock.adjust("2 minutes");
      broken = true;
      const before = world().calls.length;
      const e = yield* Effect.flip(ask);
      const asked = world().calls.length - before;
      const state = yield* Breaker.use((b) => b.state("testsrc"));
      broken = false;
      const after = (yield* ask).rows;
      return { tag: e._tag, reason: (e as UpstreamError).reason, status: (e as UpstreamError).status, asked, state, after };
    }),
    { route, clock: "test" },
  );
}

describe("a page that is no page behaves as a body that is not JSON", () => {
  const html = () => text("<html>maintenance</html>");

  test.each(
    [true, false].flatMap((stored) => ["/p0", "/p1"].flatMap((at) => NO_PAGES.map(([name, body]) => ({ name, body, at, stored })))),
  )("$name at $at, older answer stored: $stored", async ({ body, at, stored }) => {
    const malformed = await seen(html, at, stored);
    expect(malformed).toMatchObject({ reason: "refused", asked: at === "/p0" ? 1 : 2, state: { _tag: "closed", failures: [] }, after: [1, 2] });
    expect(await seen(() => json(body), at, stored)).toEqual(malformed);
  });
});

test("isMalformed: a body that is no answer, not any other refusal or failure", () => {
  const e = (message: string, reason: UpstreamError["reason"] = "refused") => new UpstreamError({ source: "s", status: 200, message, reason });
  expect([e("invalid JSON from x.nl"), e("no data in the answer from x.nl"), e("no rows in the answer from x.nl"), e("error in the answer from x.nl: y")].map(isMalformed)).toEqual([true, true, true, true]);
  expect([e("response larger than 5 MB"), e("no rows in the answer from x.nl", "status"), new SourceUnavailable({ source: "s", until: 0 })].map(isMalformed)).toEqual([false, false, false]);
});
