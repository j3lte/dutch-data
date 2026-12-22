/**
 * OGC API without server-side filtering: a scan without geometry keeps the collection's attribute rows, so another
 * filter or group does not download the geometry again.
 */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ogc } from "../../../src/sources/overheid/ogc.ts";
import { parseCond, type Result, type Spec } from "../../../src/sources/overheid/spec.ts";
import { json, runTest, world, type Route } from "../../support/effect.ts";

const BASE = "https://93.184.216.34/x/ogc/v1";
const URL_C = `${BASE}/collections/c`;
const geometry = { type: "Point", coordinates: [5, 52] };

function spec(x: Partial<Spec>, ...filters: string[]): Spec {
  return { filters: filters.map(parseCond), limit: 5, ...x };
}

function route(names: readonly string[], pad = ""): Route {
  return (u) => {
    if (u.pathname.endsWith("/conformance")) return json({ conformsTo: [] });
    const honoured = u.searchParams.get("naam");
    const features = names.filter((n) => !honoured || n === honoured).map((naam) => ({ type: "Feature", id: naam, properties: { naam, pad }, geometry }));
    return json({ features, links: [] });
  };
}

function items(): URL[] {
  return world()
    .calls.map((c) => new URL(c.url))
    .filter((u) => u.pathname.endsWith("/items"));
}

function both(a: Spec, b: Spec, r: Route): Promise<[Result, Result]> {
  return runTest(Effect.all([ogc(URL_C, a), ogc(URL_C, b)], { concurrency: 1 }), { route: r });
}

describe("OGC scan without server-side filtering", () => {
  test("another filter, order or count is answered from the kept rows: one download, no filter parameter", async () => {
    const [a, b] = await both(spec({}, "naam~b"), spec({ count: true }, "naam!=b"), route(["a", "b", "c"]));
    expect(a.rijen).toEqual([{ id: "b", naam: "b", pad: "" }]);
    expect(b.totaal).toBe(2);
    expect(items()).toHaveLength(1);
    expect(items()[0]!.searchParams.has("naam")).toBe(false);
    expect(a.request).toBe(items()[0]!.toString());
  });

  test("a collection too large to keep still answers, and is not kept", async () => {
    const [a, b] = await both(spec({ order: { veld: "naam", desc: false } }), spec({ group: ["naam"] }), route(["a", "b"], "x".repeat(5_000_000)));
    expect(a.rijen).toHaveLength(2);
    expect(b.rijen).toHaveLength(2);
    expect(items()).toHaveLength(2);
  });

  test("an equality filter still goes to the server", async () => {
    await runTest(ogc(URL_C, spec({}, "naam=a")), { route: route(["a", "b"]) });
    expect(items()[0]!.searchParams.get("naam")).toBe("a");
  });

  test("geo: true asks the server as before", async () => {
    await runTest(ogc(URL_C, spec({ geo: true }, "naam=a")), { route: route(["a"]) });
    expect(items()[0]!.searchParams.get("naam")).toBe("a");
  });
});
