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

interface Odd {
  total: number;
  /** Rows per page at most; absent: what is asked. */
  cap?: number;
  ignoresStart?: boolean;
  ignoresCount?: boolean;
  id?: (i: number) => unknown;
  matched?: unknown;
  /** Past the last row: the first page again, or a 400. */
  past?: "wrap" | "400";
}

function odd(o: Odd): Route {
  return (u) => {
    const meta = capabilities(u);
    if (meta) return meta;
    let from = o.ignoresStart ? 0 : Number(u.searchParams.get("startIndex"));
    if (from >= o.total && o.past === "400") return json({ error: "startIndex" }, 400);
    if (from >= o.total && o.past === "wrap") from = 0;
    const size = o.ignoresCount ? (o.cap as number) : Math.min(o.cap ?? Number.POSITIVE_INFINITY, Number(u.searchParams.get("count")));
    const features = Array.from({ length: Math.max(0, Math.min(size, o.total - from)) }, (_, i) => ({
      ...(o.id ? { id: o.id(from + i) } : {}),
      properties: { n: 1, k: from + i },
    }));
    return json({ features, numberMatched: "matched" in o ? o.matched : o.total });
  };
}

const SUM = spec({ agg: { fn: "sum", veld: "n" } });

describe("WFS without usable ids", () => {
  test("a server that ignores startIndex: each row once, as a lower bound", async () => {
    const r = await runTest(wfs(WFS, SUM), { route: odd({ total: 5000, cap: 500, ignoresStart: true }) });
    expect(r.rijen).toEqual([{ sum_n: 500 }]);
    expect(r.totaalMinimaal).toBe(500);
    expect(r.let?.join(" ")).toContain("onvolledig");
  });

  test("plain rows of such a server are not repeated", async () => {
    const r = await runTest(wfs(WFS, spec({ limit: 900 })), { route: odd({ total: 5000, cap: 500, ignoresStart: true }) });
    expect(r.rijen).toHaveLength(500);
    expect(r.let?.join(" ")).toContain("onvolledig");
  });

  test.each([
    ["no id", undefined],
    ["id null", () => null],
    ["id empty", () => ""],
  ])("a server that pages correctly with %s is read to the end", async (_name, id) => {
    const r = await runTest(wfs(WFS, SUM), { route: odd({ total: 1700, cap: 500, ...(id ? { id } : {}) }) });
    expect(r.rijen).toEqual([{ sum_n: 1700 }]);
    expect(r.totaal).toBe(1700);
    expect(r.let).toBeUndefined();
  });
});

describe("WFS end of paging and odd totals", () => {
  const id = (i: number) => i;

  test.each([
    ["the first page again past the end", "wrap"],
    ["a 400 past the end", "400"],
  ] as const)("a total that is a multiple of the cap, %s", async (_name, past) => {
    const r = await runTest(wfs(WFS, SUM), { route: odd({ total: 2000, cap: 500, id, past }) });
    expect(r.rijen).toEqual([{ sum_n: 2000 }]);
    expect(r.totaal).toBe(2000);
    expect(r.let).toBeUndefined();
  });

  test("a cap that would take over 100 requests is not paged, and says so", async () => {
    const r = await runTest(wfs(WFS, SUM), { route: odd({ total: 5000, cap: 1, id }) });
    expect(pages()).toBeLessThanOrEqual(2);
    expect(r.totaalMinimaal).toBe(1);
    expect(r.let?.join(" ")).toContain("onvolledig");
  });

  test("full pages of a server that ignores startIndex are read once", async () => {
    const r = await runTest(wfs(WFS, SUM), { route: odd({ total: 5000, cap: 1000, ignoresStart: true, id }) });
    expect(r.rijen).toEqual([{ sum_n: 1000 }]);
    expect(r.totaalMinimaal).toBe(1000);
  });

  test.each([3000, 7000])("a server that ignores count does not count %d rows twice", async (total) => {
    const r = await runTest(wfs(WFS, SUM), { route: odd({ total, cap: 3000, ignoresCount: true, id }) });
    expect(r.rijen).toEqual([{ sum_n: total }]);
    expect(r.totaal).toBe(total);
  });

  test.each([-1, "unknown"])("numberMatched %p is no total", async (matched) => {
    const r = await runTest(wfs(WFS, spec({ limit: 5 })), { route: odd({ total: 5, id, matched }) });
    expect(r.totaal).toBeUndefined();
    expect(r.rijen).toHaveLength(5);
  });

  test("a sum over the first 10000 of more does not stand under their full count", async () => {
    const r = await runTest(wfs(WFS, SUM), { route: odd({ total: 12_000, id }) });
    expect(r.totaal).toBeUndefined();
    expect(r.totaalMinimaal).toBe(10_000);
  });
});

test("a server that ignores count does not return more rows than asked", async () => {
  const r = await runTest(wfs(WFS, spec({ limit: 5 })), { route: odd({ total: 3000, cap: 3000, ignoresCount: true, id: (i) => i }) });
  expect(r.rijen).toHaveLength(5);
  expect(r.totaal).toBe(3000);
});

// GeoServer on a view without a primary key (several data.rivm.nl maps) refuses any startIndex, 0 included
test("the first page is asked without startIndex", async () => {
  const route: Route = (u) =>
    capabilities(u) ??
    (u.searchParams.has("startIndex") ? text("Cannot do natural order without a primary key", 400) : json({ features: [{ id: 1, properties: { n: 1 } }], numberMatched: 342 }));
  const r = await runTest(wfs(WFS, spec({ limit: 1 })), { route });
  expect(r.rijen).toHaveLength(1);
});
