/**
 * OData helpers (src/lib/odata.ts): literals and filters, error messages, GET with the caller's own refusals (no
 * upstream knowledge here: the CBS v3 row cap and its ODataFeed fallback are tested in test/sources/cbs/v3.test.ts).
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { UpstreamError } from "../../src/errors.ts";
import { httpStats } from "../../src/http-client.ts";
import { and, followNextLinks, getJson, lit, odataMessage, or, qs, type PageLike } from "../../src/lib/odata.ts";
import { cleanupTempDirs, json, mockFetch, restoreFetch, text, useTempConfig } from "../helpers.ts";

beforeEach(() => {
  useTempConfig();
});
afterEach(() => restoreFetch());
afterAll(() => cleanupTempDirs());

const O = { source: "testsrc" };
const API = "https://odata.example/T/TypedDataSet?$format=json";

class TooBig extends Error {}
/** A caller's refusal: a 500 whose body says the result is too big is final (the caller has a fallback). */
function tooBig(body: string, message: string): Error | undefined {
  return body.includes("too big") ? new TooBig(message) : undefined;
}

describe("query building", () => {
  test("lit escapes quotes; and/or join clauses", () => {
    expect(lit("'s-Hertogenbosch")).toBe("'''s-Hertogenbosch'");
    expect(and("a eq 1", false, undefined, null, "", "b eq 2")).toBe("a eq 1 and b eq 2");
    expect(and()).toBe("");
    expect(or(["a eq 1"])).toBe("a eq 1");
    expect(or(["a eq 1", "a eq 2"])).toBe("(a eq 1 or a eq 2)");
  });
  test("qs: encoded, empty and undefined values left out", () => {
    expect(qs({ $filter: "RegioS eq 'GM0363'", $top: 5, $skip: undefined, $select: "" })).toBe("?$filter=RegioS%20eq%20'GM0363'&$top=5");
    expect(qs({})).toBe("");
  });
});

describe("followNextLinks", () => {
  /** Pages p0 → p1 → … → p<n-1>, `per` rows each; v3 or v4 nextLink key; count on the first page. */
  function pages(n: number, per: number, key: "@odata.nextLink" | "odata.nextLink" = "@odata.nextLink") {
    const got: string[] = [];
    async function get(u: string): Promise<PageLike<number>> {
      got.push(u);
      const i = Number(u.slice(1));
      const page: PageLike<number> = { value: Array.from({ length: per }, (_, k) => i * per + k) };
      if (i === 0) page["@odata.count"] = n * per;
      if (i + 1 < n) page[key] = `p${i + 1}`;
      return page;
    }
    return { get, got };
  }
  test.each([
    { name: "all pages", n: 3, max: Infinity, maxPages: Infinity, rows: 6, fetched: 3, next: undefined },
    { name: "row cap: the last page stays whole", n: 5, max: 3, maxPages: Infinity, rows: 4, fetched: 2, next: "p2" },
    { name: "page cap", n: 5, max: Infinity, maxPages: 2, rows: 4, fetched: 2, next: "p2" },
    { name: "max 0 fetches nothing", n: 3, max: 0, maxPages: Infinity, rows: 0, fetched: 0, next: "p0" },
  ])("$name", async ({ n, max, maxPages, rows, fetched, next }) => {
    const p = pages(n, 2);
    const out: number[] = [];
    const r = await followNextLinks("p0", p.get, out, max, maxPages);
    expect(out.length).toBe(rows);
    expect(p.got.length).toBe(fetched);
    expect(r.next).toBe(next);
    if (fetched) expect(r.count).toBe(n * 2);
  });
  test("v3 odata.nextLink; rows already in `out` count towards max; a page without value is empty", async () => {
    const p = pages(4, 2, "odata.nextLink");
    const out = [-2, -1];
    await followNextLinks("p1", p.get, out, 4);
    expect(out).toEqual([-2, -1, 2, 3]);
    expect(p.got).toEqual(["p1"]);
    const r = await followNextLinks("x", async () => ({}), out);
    expect(r).toEqual({});
    expect(out.length).toBe(4);
  });
});

describe("odataMessage", () => {
  test.each([
    ['{"error":{"message":"Bad filter"}}', "Bad filter"],
    ['{"odata.error":{"message":{"value":"v3 says no"}}}', "v3 says no"],
    ["Bad Request - Error in query syntax.\r\n", "Bad Request - Error in query syntax."],
    ["<html><body>500</body></html>", "(HTML error page)"],
  ])("%s", (body, want) => {
    expect(odataMessage(body)).toBe(want);
  });
});

describe("getJson", () => {
  test("ok: parsed JSON, counted under the caller's source", async () => {
    mockFetch(() => json({ value: [1] }));
    expect(await getJson<{ value: number[] }>(API, O)).toEqual({ value: [1] });
    expect(httpStats().testsrc?.calls).toBe(1);
  });
  test("a 400 is an UpstreamError of the caller's source with the server message and the URL", async () => {
    mockFetch(() => json({ error: { message: "Bad filter" } }, 400));
    const err = await getJson(API, O).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).source).toBe("testsrc");
    expect((err as UpstreamError).message).toContain("Bad filter");
    expect((err as UpstreamError).message).toContain("GET https://odata.example/T/TypedDataSet");
  });
  test("a 500 the caller's `refuse` recognises is thrown as is, without a retry", async () => {
    const calls = mockFetch(() => json({ "odata.error": { message: { value: "result too big" } } }, 500));
    const err = await getJson(API, { ...O, refuse: tooBig }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TooBig);
    expect((err as TooBig).message).toBe("result too big");
    expect(calls.length).toBe(1);
  });
  test("without `refuse` the same 500 is retried like any other", async () => {
    let n = 0;
    const calls = mockFetch(() => (n++ === 0 ? json({ "odata.error": { message: { value: "result too big" } } }, 500) : json({ value: [1] })));
    expect(await getJson(API, O)).toEqual({ value: [1] });
    expect(calls.length).toBe(2);
  });
  test("another 500 is retried; 'not supported' is not", async () => {
    let n = 0;
    mockFetch(() => (n++ === 0 ? text("transient", 500) : json({ value: [] })));
    expect(await getJson(API, O)).toEqual({ value: [] });
    const calls = mockFetch(() => text("The query option $orderby is not supported", 500));
    await expect(getJson(API, O)).rejects.toBeInstanceOf(UpstreamError);
    expect(calls.length).toBe(1);
  });
  test("invalid JSON → UpstreamError", async () => {
    mockFetch(() => text("<html/>", 200, "text/html"));
    await expect(getJson(API, O)).rejects.toThrow(/invalid JSON/);
  });
});
