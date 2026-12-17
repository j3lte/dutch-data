/**
 * The CBS v3 row cap (src/sources/cbs/v3.ts): ODataApi refuses more than 10 000 rows with an HTTP 500; the request
 * then goes to the ODataFeed variant of the same URL, whose pages are followed. Shared with politie (dataderden).
 */
import { describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { UpstreamError } from "../../../src/core/errors.ts";
import { getJson } from "../../../src/core/http/odata.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { CBS } from "../../../src/sources/cbs/http.ts";
import { capAsUpstream, CapError, capRefusal, v3Fetch } from "../../../src/sources/cbs/v3.ts";
import { json, runTest, runTestExit, text, world, type Route } from "../../support/effect.ts";

const O = { source: "testsrc" };
const API = "https://dataderden.cbs.nl/ODataApi/OData/T/TypedDataSet?$format=json";
const CAP_BODY = { "odata.error": { code: "", message: { lang: "en-US", value: "The response exceeds the limit; select less than 10000 records" } } };

/** Backoff of 1 ms: the retry test doesn't wait for real backoff. */
const fastRetry = Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 });

function rows<T>(url: string, o: Parameters<typeof v3Fetch>[1], route: Route): Promise<T[]> {
  return runTest(v3Fetch<T>(url, o).pipe(fastRetry), { route });
}

describe("row cap", () => {
  test("capRefusal: the cap message is a CapError, anything else is not a refusal", () => {
    expect(capRefusal(JSON.stringify(CAP_BODY), "m")).toBeInstanceOf(CapError);
    expect(capRefusal("Bad Request - Error in query syntax.", "m")).toBeUndefined();
  });
  test("capAsUpstream: the cap message is a refusal of the given source, anything else is not", () => {
    const err = capAsUpstream("politie", JSON.stringify(CAP_BODY), "m");
    expect(err).toBeInstanceOf(UpstreamError);
    expect([err?.source, err?.status, err?.reason, err?.message]).toEqual(["politie", 500, "refused", "m"]);
    expect(capAsUpstream("cbs", "Bad Request - Error in query syntax.", "m")).toBeUndefined();
  });
  test("CBS requests refuse the cap without a retry (an UpstreamError, no stale fallback)", async () => {
    const exit = await runTestExit(getJson(API, CBS).pipe(fastRetry), { route: () => json(CAP_BODY, 500) });
    expect(world().calls.length).toBe(1);
    expect(Exit.isFailure(exit)).toBe(true);
    const err = Exit.isFailure(exit) ? exit.cause.reasons.map((r) => ("error" in r ? r.error : undefined))[0] : undefined;
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).reason).toBe("refused");
  });
  test("v3Fetch recognises the cap whatever options it gets; another 500 is still retried", async () => {
    expect(await rows(API, O, (u: URL) => (u.pathname.includes("/ODataApi/") ? json(CAP_BODY, 500) : json({ value: [{ a: 1 }] })))).toEqual([{ a: 1 }]);
    expect(world().calls.length).toBe(2);
    let n = 0;
    expect(await rows(API, O, () => (n++ === 0 ? text("transient", 500) : json({ value: [] })))).toEqual([]);
  });
});

describe("v3Fetch", () => {
  function feedRoute(total: number, page: number): Route {
    return (u: URL) => {
      if (u.pathname.includes("/ODataApi/")) return json(CAP_BODY, 500);
      const skip = Number(u.searchParams.get("$skip") ?? 0);
      const value = Array.from({ length: Math.min(page, total - skip) }, (_, i) => ({ i: skip + i }));
      const next = skip + page < total ? `https://dataderden.cbs.nl/ODataFeed/OData/T/TypedDataSet?$format=json&$skip=${skip + page}` : undefined;
      return json({ value, ...(next ? { "odata.nextLink": next } : {}) });
    };
  }
  test("ODataApi first; above the row cap the ODataFeed pages are followed", async () => {
    const got = await rows<{ i: number }>(API, O, feedRoute(25, 10));
    expect(got.map((r) => r.i)).toEqual(Array.from({ length: 25 }, (_, i) => i));
    expect(world().calls.map((c) => new URL(c.url).pathname.split("/")[1])).toEqual(["ODataApi", "ODataFeed", "ODataFeed", "ODataFeed"]);
  });
  test("feed: straight to the ODataFeed; max stops paging", async () => {
    const got = await rows(API, { ...O, feed: true, max: 11 }, feedRoute(25, 10));
    expect(got.length).toBe(20);
    expect(world().calls.every((c) => c.url.includes("/ODataFeed/"))).toBe(true);
    expect(world().calls.length).toBe(2);
  });
  test("under the cap: one ODataApi call", async () => {
    expect(await rows(API, O, () => json({ value: [{ a: 1 }] }))).toEqual([{ a: 1 }]);
    expect(world().calls.length).toBe(1);
  });
});
