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
    if (u.searchParams.get("returnCountOnly")) return json({ count: n });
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
    const r = await run(100, capped(5, 2));
    expect(r.ids).toEqual([1, 2, 3, 4, 5]);
    expect(r.meer).toBeUndefined();
    // null: the count, asked once when the short last page carries no flag
    expect(offsets()).toEqual(["0", "2", "4", null]);
  });

  test("without paging support a short page is not the whole layer", async () => {
    const r = await run(5000, capped(5, 2, false));
    expect(r.ids).toEqual([1, 2]);
    expect(r.meer).toBe(true);
    expect(r.let?.join(" ")).toContain("paging");
  });
});

/** At most `cap` rows per page and never an exceededTransferLimit flag; the layer reports no maxRecordCount. */
function silent(n: number, cap: number, pagination = true): Route {
  const flagged = capped(n, cap, pagination);
  return async (u, call) => {
    const res = (await flagged(u, call))!;
    const { exceededTransferLimit: _, ...body } = (await res.json()) as Record<string, unknown>;
    return json(body);
  };
}

describe("ArcGIS without maxRecordCount and without the flag", () => {
  function counts(): number {
    return world().calls.filter((c) => c.url.includes("returnCountOnly")).length;
  }

  test("a short page is checked against one count and paged on", async () => {
    const r = await run(100, silent(5, 2));
    expect(r.ids).toEqual([1, 2, 3, 4, 5]);
    expect(r.meer).toBeUndefined();
    expect(counts()).toBe(1);
  });

  test("without paging support: the note", async () => {
    const r = await run(5000, silent(5, 2, false));
    expect(r.ids).toEqual([1, 2]);
    expect(r.let?.join(" ")).toContain("paging");
  });

  test("a full page needs no count", async () => {
    await run(2, silent(5, 2));
    expect(counts()).toBe(0);
  });
});

/** outStatistics answers `groups` rows, with the flag when the server cut them. */
function statistics(groups: number, cut: boolean): Route {
  return (u) => {
    if (!u.pathname.endsWith("/query")) return json({ name: "l", fields: [] });
    const features = Array.from({ length: groups }, (_, i) => ({ attributes: { g: i, aantal: 1 } }));
    return json({ features, ...(cut ? { exceededTransferLimit: true } : {}) });
  };
}

describe("ArcGIS statistics", () => {
  test.each([
    ["past the server's cap: filter, not offset", 500, true, 500, "filter", "offset"],
    ["a page that reaches the cap", 500, true, 450, "filter", "offset"],
    ["within the cap: limit or offset", 500, true, 0, "offset", undefined],
  ] as const)("groups cut %s", async (_name, groups, cut, offset, has, hasNot) => {
    const r = await runTest(arcgis(LAYER, { filters: [], limit: 100, offset, group: ["g"] }), { route: statistics(groups, cut) });
    const notes = r.let?.join(" ") ?? "";
    expect(notes).toContain(has);
    if (hasNot) expect(notes).not.toContain(hasNot);
  });

  test("an aggregate over no features is one row with null", async () => {
    const r = await runTest(arcgis(LAYER, { filters: [], limit: 5, agg: { fn: "sum", veld: "n" } }), { route: statistics(0, false) });
    expect(r.rijen).toEqual([{ sum_n: null }]);
  });
});

/** A layer without an object id; resultOffset is ignored when `stuck`. */
function noOid(n: number, cap: number, stuck: boolean): Route {
  return (u) => {
    if (!u.pathname.endsWith("/query")) return json({ name: "l", fields: [], maxRecordCount: cap });
    const off = stuck ? 0 : Number(u.searchParams.get("resultOffset"));
    const size = Math.min(cap, Number(u.searchParams.get("resultRecordCount")), n - off);
    return json({ features: Array.from({ length: size }, (_, i) => ({ attributes: { k: off + i } })), exceededTransferLimit: true });
  };
}

describe("ArcGIS without an object id", () => {
  test.each([1000, 700])("an ignored resultOffset does not repeat rows up to limit %d", async (limit) => {
    const r = await runTest(arcgis(LAYER, { filters: [], limit }), { route: noOid(5000, 500, true) });
    expect(r.rijen).toHaveLength(500);
    expect(r.let?.join(" ")).toContain("resultOffset");
  });

  test("a server that pages is read to the limit", async () => {
    const r = await runTest(arcgis(LAYER, { filters: [], limit: 700 }), { route: noOid(5000, 500, false) });
    expect(r.rijen).toHaveLength(700);
    expect(r.let).toBeUndefined();
  });
});

test.each([
  ["a failing count", { error: { code: 400, message: "no" } }],
  ["an answer without the count", {}],
])("ArcGIS: %s keeps the rows that were read", async (_name, body) => {
  const rows = silent(5000, 30);
  const route: Route = (u, call) => (u.searchParams.get("returnCountOnly") ? json(body) : rows(u, call));
  const r = await runTest(arcgis(LAYER, { filters: [], limit: 100 }), { route });
  expect(r.rijen).toHaveLength(30);
  expect(r.meer).toBe(true);
  expect(r.let).toEqual(["de server meldt niet of er meer dan 30 rijen zijn"]);
});

test("ArcGIS: a page cap that would take over 100 requests is not paged, and says so", async () => {
  const r = await runTest(arcgis(LAYER, { filters: [], limit: 1000 }), { route: capped(5000, 1) });
  expect(offsets()).toHaveLength(1);
  expect(r.rijen).toHaveLength(1);
  expect(r.meer).toBe(true);
  expect(r.let?.join(" ")).toContain("onvolledig");
});

test("ArcGIS: a field named __proto__ stays when the added object id is taken out", async () => {
  const route: Route = (u) => {
    if (!u.pathname.endsWith("/query")) return json({ name: "l", fields: [{ name: "OBJECTID", type: "esriFieldTypeOID" }, { name: "__proto__", type: "esriFieldTypeString" }], maxRecordCount: 1000 });
    // JSON.parse, because `{ __proto__: … }` as a literal sets the prototype
    return json({ features: [{ attributes: JSON.parse('{"__proto__":"x","OBJECTID":1}') as unknown }] });
  };
  const r = await runTest(arcgis(LAYER, { filters: [], limit: 5, select: ["__proto__"] }), { route });
  expect(JSON.stringify(r.rijen)).toBe('[{"__proto__":"x"}]');
});
