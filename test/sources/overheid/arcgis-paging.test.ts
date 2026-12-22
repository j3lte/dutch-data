// A layer without maxRecordCount may page below our 1000: exceededTransferLimit, not the page size, says there is more.
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { arcgis } from "../../../src/sources/overheid/arcgis.ts";
import { json, runTest, world, type Route } from "../../support/effect.ts";

const LAYER = "https://93.184.216.34/arcgis/rest/services/L/FeatureServer/0";

/** `n` rows, `cap` per page whatever is asked; the layer reports no maxRecordCount. */
function capped(n: number, cap: number, pagination = true): Route {
  return (u) => {
    if (!u.pathname.endsWith("/query"))
      return json({ name: "l", fields: [{ name: "OBJECTID", type: "esriFieldTypeOID" }], advancedQueryCapabilities: { supportsPagination: pagination } });
    const off = Number(u.searchParams.get("resultOffset"));
    const ids = Array.from({ length: Math.min(cap, n - off) }, (_, i) => off + i + 1);
    return json({ features: ids.map((id) => ({ attributes: { OBJECTID: id } })), ...(off + ids.length < n ? { exceededTransferLimit: true } : {}) });
  };
}

function run(limit: number, route: Route) {
  return runTest(arcgis(LAYER, { filters: [], limit }).pipe(Effect.map((r) => ({ ids: r.rijen.map((x) => x.OBJECTID), meer: r.meer, let: r.let }))), { route });
}

function offsets(): (string | null)[] {
  return world()
    .calls.map((c) => new URL(c.url))
    .filter((u) => u.pathname.endsWith("/query"))
    .map((u) => u.searchParams.get("resultOffset"));
}

describe("ArcGIS paging without maxRecordCount", () => {
  test("pages below the asked size are followed, from the rows received", async () => {
    const r = await run(5000, capped(5, 2));
    expect(r.ids).toEqual([1, 2, 3, 4, 5]);
    expect(r.meer).toBeUndefined();
    expect(offsets()).toEqual(["0", "2", "4"]);
  });

  test("without paging support a short page is not the whole layer", async () => {
    const r = await run(5000, capped(5, 2, false));
    expect(r.ids).toEqual([1, 2]);
    expect(r.meer).toBe(true);
    expect(r.let?.join(" ")).toContain("paging");
  });
});
