/**
 * OData helpers on Upstream (src/core/http/odata.ts): GET with the server's error messages and the caller's own
 * refusals, server-driven paging. The pure builders (lit/and/or/qs/odataMessage) are tested in test/lib/odata.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { withDeadline } from "../../src/core/deadline.ts";
import { BREAKER, Breaker } from "../../src/core/breaker.ts";
import { SourceUnavailable, UpstreamError } from "../../src/core/errors.ts";
import { followNextLinks, getJson } from "../../src/core/http/odata.ts";
import { Upstream } from "../../src/core/http/upstream.ts";
import { json, runDriven, runDrivenExit, runTest, runTestExit, text, world } from "../support/effect.ts";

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

  test("a page without value is empty", async () => {
    const r = await runTest(followNextLinks<number>(FIRST, { source: "testsrc", max: 10 }), { route: () => json({}) });
    expect(r).toEqual({ rows: [] });
  });

  test("a page error fails the whole read with that page's message", async () => {
    const route = (u: URL) => (u.pathname === "/p1" ? json({ error: { message: "page 2 broke" } }, 400) : pages(3)(u));
    const exit = await runTestExit(followNextLinks<number>(FIRST, { source: "testsrc", max: 100 }), { route });
    expect((failure(exit) as UpstreamError).message).toContain("page 2 broke");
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
