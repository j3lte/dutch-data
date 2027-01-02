/** v4 paging: the server names each next page; with `max` none is asked once that many rows are in. */
import { describe, expect, test } from "bun:test";
import { v4All } from "../../../src/sources/cbs/http.ts";
import { json, runTest, world } from "../../support/effect.ts";

const BASE = "https://datasets.cbs.nl/odata/v1/CBS/03759ned/Observations?$filter=RegioS%20eq%20'NL01'&$select=Value";

/** 5 observations, 2 per page; each nextLink carries the next $skip. */
function pages(url: URL): Response {
  const all = [0, 1, 2, 3, 4].map((i) => ({ Id: i, Value: i * 10 }));
  const skip = Number(url.searchParams.get("$skip") ?? 0);
  const value = all.slice(skip, skip + 2);
  return json({ value, ...(skip + 2 < all.length ? { "@odata.nextLink": `${url.origin}${url.pathname}?$skip=${skip + 2}` } : {}) });
}

describe("v4All", () => {
  test("follows every next link; the rows come back complete and in order", async () => {
    const rows = await runTest(v4All(BASE), { route: pages });
    expect(rows.map((r) => r.Id)).toEqual([0, 1, 2, 3, 4]);
    expect(world().calls.length).toBe(3);
  });
  test("with max, no page is asked once that many rows are in", async () => {
    const rows = await runTest(v4All(BASE, 2), { route: pages });
    expect(rows.map((r) => r.Id)).toEqual([0, 1]);
    expect(world().calls.length).toBe(1);
  });
});
