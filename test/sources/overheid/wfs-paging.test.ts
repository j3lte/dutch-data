// A WFS whose page cap is below ours: the scan pages on by the rows received, or says that it is cut.
import { describe, expect, test } from "bun:test";
import { wfs } from "../../../src/sources/overheid/wfs.ts";
import type { Spec } from "../../../src/sources/overheid/spec.ts";
import { json, runTest, text, world, type Route } from "../../support/effect.ts";

const WFS = "https://93.184.216.34/wfs";

function spec(x: Partial<Spec>): Spec {
  return { filters: [], limit: 25, ...x };
}

function capabilities(u: URL): Response | undefined {
  return u.searchParams.get("request") === "GetCapabilities" ? text("<FeatureType><Name>t</Name></FeatureType>", 200, "application/xml") : undefined;
}

/** `total` features, at most `cap` per page whatever is asked; `offset` false: startIndex is ignored. */
function capped(total: number, cap: number, offset = true): Route {
  return (u) => {
    const from = offset ? Number(u.searchParams.get("startIndex")) : 0;
    const n = Math.max(0, Math.min(cap, Number(u.searchParams.get("count")), total - from));
    const features = Array.from({ length: n }, (_, i) => ({ id: from + i, properties: { g: "a", n: 1 } }));
    return capabilities(u) ?? json({ features, numberMatched: total });
  };
}

function pages(): number {
  return world().calls.filter((c) => c.url.includes("GetFeature")).length;
}

describe("WFS with a lower page cap", () => {
  test("a sum pages on until every match is read", async () => {
    const r = await runTest(wfs(WFS, spec({ agg: { fn: "sum", veld: "n" } })), { route: capped(1700, 500) });
    expect(r.totaal).toBe(1700);
    expect(r.rijen).toEqual([{ sum_n: 1700 }]);
    expect(r.let).toBeUndefined();
    expect(pages()).toBe(4);
  });

  test("plain rows up to the limit", async () => {
    const r = await runTest(wfs(WFS, spec({ limit: 900, offset: 100 })), { route: capped(5000, 500) });
    expect(r.rijen).toHaveLength(900);
    expect(r.rijen[0]!.id).toBe(100);
    expect(r.meer).toBe(true);
  });

  test.each([
    ["a sum", spec({ agg: { fn: "sum", veld: "n" } })],
    ["a group", spec({ group: ["g"] })],
  ])("%s over a server that ignores startIndex: a lower bound with a note", async (_name, s) => {
    const r = await runTest(wfs(WFS, s), { route: capped(5000, 500, false) });
    expect(r.totaal).toBeUndefined();
    expect(r.totaalMinimaal).toBe(500);
    expect(r.let?.join(" ")).toContain("500 van 5000");
  });
});

test("a server that ignores an unknown propertyName: the typo note lists every field", async () => {
  const route: Route = (u) =>
    capabilities(u) ?? json({ features: [{ id: 1, properties: u.searchParams.get("propertyName") ? {} : { gemeente: "x", code: "1" } }] });
  const r = await runTest(wfs(WFS, spec({ group: ["gemeentte"] })), { route });
  expect(r.let?.join(" ")).toContain("velden: id, gemeente, code");
});
