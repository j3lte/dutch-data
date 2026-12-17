/** v4 paging: parallel $skip pages need a stable order or they can overlap and miss rows. */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { v4Parallel } from "../../../src/sources/cbs/http.ts";
import { cleanupTempDirs, json, mockFetch, restoreFetch, useTempConfig } from "../../helpers.ts";

beforeEach(() => {
  useTempConfig();
});
afterEach(() => restoreFetch());
afterAll(() => cleanupTempDirs());

const BASE = "https://datasets.cbs.nl/odata/v1/CBS/03759ned/Observations?$filter=RegioS%20eq%20'NL01'&$select=Value";

/** 5 observations, 2 per page; pages are taken from the requested $skip. */
function pages(url: URL): Response {
  const all = [0, 1, 2, 3, 4].map((i) => ({ Id: i, Value: i * 10 }));
  const skip = Number(url.searchParams.get("$skip") ?? 0);
  const value = all.slice(skip, skip + 2);
  return json({ value, "@odata.count": all.length, ...(skip + 2 < all.length ? { "@odata.nextLink": `${url.origin}${url.pathname}?$skip=${skip + 2}` } : {}) });
}

describe("v4Parallel", () => {
  test("every $skip page is ordered on Id; the rows come back complete and in order", async () => {
    const calls = mockFetch(pages);
    const rows = await v4Parallel(BASE);
    expect(rows.map((r) => r.Id)).toEqual([0, 1, 2, 3, 4]);
    expect(calls.length).toBe(3);
    for (const c of calls) expect(new URL(c.url).searchParams.get("$orderby")).toBe("Id");
    expect(calls.map((c) => new URL(c.url).searchParams.get("$skip"))).toEqual([null, "2", "4"]);
  });
  test("an existing $orderby (ranking) is kept", async () => {
    const calls = mockFetch(pages);
    await v4Parallel(`${BASE}&$orderby=Value%20desc`);
    for (const c of calls) expect(new URL(c.url).searchParams.getAll("$orderby")).toEqual(["Value desc"]);
  });
});
