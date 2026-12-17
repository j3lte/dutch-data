/**
 * The CBS v3 row cap (src/sources/cbs/v3.ts): ODataApi refuses more than 10 000 rows with an HTTP 500; the request
 * then goes to the ODataFeed variant of the same URL, whose pages are followed. Shared with politie (dataderden).
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getJson } from "../../../src/lib/odata.ts";
import { CapError, capRefusal, v3Fetch } from "../../../src/sources/cbs/v3.ts";
import { CBS } from "../../../src/sources/cbs/http.ts";
import { cleanupTempDirs, json, mockFetch, restoreFetch, text, useTempConfig } from "../../helpers.ts";

beforeEach(() => {
  useTempConfig();
});
afterEach(() => restoreFetch());
afterAll(() => cleanupTempDirs());

const O = { source: "testsrc" };
const API = "https://dataderden.cbs.nl/ODataApi/OData/T/TypedDataSet?$format=json";
const CAP_BODY = { "odata.error": { code: "", message: { lang: "en-US", value: "The response exceeds the limit; select less than 10000 records" } } };

describe("row cap", () => {
  test("capRefusal: the cap message is a CapError, anything else is not a refusal", () => {
    expect(capRefusal(JSON.stringify(CAP_BODY), "m")).toBeInstanceOf(CapError);
    expect(capRefusal("Bad Request - Error in query syntax.", "m")).toBeUndefined();
  });
  test("CBS requests throw CapError on the cap (no retry)", async () => {
    const calls = mockFetch(() => json(CAP_BODY, 500));
    await expect(getJson(API, CBS)).rejects.toBeInstanceOf(CapError);
    expect(calls.length).toBe(1);
  });
  test("v3Fetch recognises the cap whatever options it gets; another 500 is still retried", async () => {
    const calls = mockFetch((u: URL) => (u.pathname.includes("/ODataApi/") ? json(CAP_BODY, 500) : json({ value: [{ a: 1 }] })));
    expect(await v3Fetch(API, O)).toEqual([{ a: 1 }]);
    expect(calls.length).toBe(2);
    let n = 0;
    mockFetch(() => (n++ === 0 ? text("transient", 500) : json({ value: [] })));
    expect(await v3Fetch(API, O)).toEqual([]);
  });
});

describe("v3Fetch", () => {
  function feedRoute(total: number, page: number) {
    return (u: URL) => {
      if (u.pathname.includes("/ODataApi/")) return json(CAP_BODY, 500);
      const skip = Number(u.searchParams.get("$skip") ?? 0);
      const value = Array.from({ length: Math.min(page, total - skip) }, (_, i) => ({ i: skip + i }));
      const next = skip + page < total ? `https://dataderden.cbs.nl/ODataFeed/OData/T/TypedDataSet?$format=json&$skip=${skip + page}` : undefined;
      return json({ value, ...(next ? { "odata.nextLink": next } : {}) });
    };
  }
  test("ODataApi first; above the row cap the ODataFeed pages are followed", async () => {
    const calls = mockFetch(feedRoute(25, 10));
    const rows = await v3Fetch<{ i: number }>(API, O);
    expect(rows.map((r) => r.i)).toEqual(Array.from({ length: 25 }, (_, i) => i));
    expect(calls.map((c) => new URL(c.url).pathname.split("/")[1])).toEqual(["ODataApi", "ODataFeed", "ODataFeed", "ODataFeed"]);
  });
  test("feed: straight to the ODataFeed; max stops paging", async () => {
    const calls = mockFetch(feedRoute(25, 10));
    const rows = await v3Fetch(API, { ...O, feed: true, max: 11 });
    expect(rows.length).toBe(20);
    expect(calls.every((c) => c.url.includes("/ODataFeed/"))).toBe(true);
    expect(calls.length).toBe(2);
  });
  test("under the cap: one ODataApi call", async () => {
    const calls = mockFetch(() => json({ value: [{ a: 1 }] }));
    expect(await v3Fetch(API, O)).toEqual([{ a: 1 }]);
    expect(calls.length).toBe(1);
  });
});
