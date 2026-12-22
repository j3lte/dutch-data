/**
 * OGC API: a scan without geometry that sends the server no filter keeps the collection's attribute rows, so another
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

/** A Part 3 server where `naam` is queryable and `code` is not (PDOK BRK gebieden). Unknown parameters are a 400. */
function part3(u: URL) {
  if (u.pathname.endsWith("/conformance"))
    return json({ conformsTo: ["http://www.opengis.net/spec/ogcapi-features-3/1.0/conf/filter", "http://www.opengis.net/spec/cql2/1.0/conf/cql2-text"] });
  return declaring(u);
}

/** A server that declares `naam` in /queryables and answers 400 to any other property parameter. */
function declaring(u: URL) {
  if (u.pathname.endsWith("/conformance")) return json({ conformsTo: [] });
  if (u.pathname.endsWith("/queryables")) return json({ properties: { naam: { type: "string" } } });
  if ([...u.searchParams.keys()].some((k) => !["f", "limit", "filter", "filter-lang", "crs", "naam"].includes(k))) return json({ title: "unknown query parameter(s)" }, 400);
  const features = [["a", "0363"], ["b", "0344"]].map(([naam, code]) => ({ type: "Feature", id: naam, properties: { naam, code }, geometry }));
  return json({ features, links: [] });
}

function items(): URL[] {
  return world()
    .calls.map((c) => new URL(c.url))
    .filter((u) => u.pathname.endsWith("/items"));
}

function both(a: Spec, b: Spec, r: Route): Promise<[Result, Result]> {
  return runTest(Effect.all([ogc(URL_C, a), ogc(URL_C, b)], { concurrency: 1 }), { route: r });
}

describe("OGC scan without a server-side filter", () => {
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

  test("Part 3: filters on a field that is not queryable share one download", async () => {
    const [a, b] = await both(spec({}, "code=0363"), spec({}, "code=0344"), part3);
    expect(a.rijen.map((r) => r.naam)).toEqual(["a"]);
    expect(b.rijen.map((r) => r.naam)).toEqual(["b"]);
    expect(items()).toHaveLength(1);
    expect(items()[0]!.searchParams.has("filter")).toBe(false);
  });

  test("Part 3: a group without filters uses the same rows", async () => {
    await both(spec({}, "code=0363"), spec({ group: ["code"] }), part3);
    expect(items()).toHaveLength(1);
  });

  test("Part 3: what the server can filter is still sent, the rest runs here", async () => {
    const r = await runTest(ogc(URL_C, spec({}, "naam=a", "code=0363")), { route: part3 });
    expect(items()[0]!.searchParams.get("filter")).toBe("naam = 'a'");
    expect(r.rijen.map((x) => x.naam)).toEqual(["a"]);
  });

  test("without Part 3: an equality on a declared parameter goes to the server", async () => {
    await runTest(ogc(URL_C, spec({}, "naam=a")), { route: declaring });
    expect(items()[0]!.searchParams.get("naam")).toBe("a");
  });

  test("without Part 3: an undeclared parameter is not sent (no 400), the kept rows answer", async () => {
    const [a, b] = await both(spec({}, "code=0363"), spec({}, "code=0344"), declaring);
    expect(a.rijen.map((r) => r.naam)).toEqual(["a"]);
    expect(b.rijen.map((r) => r.naam)).toEqual(["b"]);
    expect(items()).toHaveLength(1);
  });

  test("a plain count the server answers with numberMatched is not kept as the collection", async () => {
    const counting = (u: URL) =>
      u.pathname.endsWith("/conformance")
        ? json({ conformsTo: [] })
        : json({ features: [{ id: 1, properties: { naam: "a" }, geometry }], numberMatched: 7, links: [{ rel: "next", href: `${URL_C}/items?f=json&p=2` }] });
    const [a, b] = await both(spec({ count: true }), spec({ count: true }), counting);
    expect([a.totaal, b.totaal]).toEqual([7, 7]);
    expect(items()).toHaveLength(2);
  });

  test("geo: true asks the server as before", async () => {
    await runTest(ogc(URL_C, spec({ geo: true }, "naam=a")), { route: declaring });
    expect(items()[0]!.searchParams.get("naam")).toBe("a");
  });
});

/** `total` features in pages of 1000 with numberMatched; no queryables document. */
function paged(total: number): Route {
  return (u) => {
    if (u.pathname.endsWith("/conformance")) return json({ conformsTo: [] });
    if (u.pathname.endsWith("/queryables")) return json({}, 404);
    const from = Number(u.searchParams.get("o") ?? 0);
    const features = Array.from({ length: Math.min(1000, total - from) }, (_, i) => ({ type: "Feature", id: from + i, properties: { g: "a", n: 1 }, geometry }));
    const links = from + 1000 < total ? [{ rel: "next", href: `${URL_C}/items?o=${from + 1000}` }] : [];
    return json({ features, numberMatched: total, links });
  };
}

describe("OGC scans in flight together", () => {
  test("a plain count does not cut the group and sum that run beside it", async () => {
    const all = Effect.all([ogc(URL_C, spec({ count: true })), ogc(URL_C, spec({ group: ["g"] })), ogc(URL_C, spec({ agg: { fn: "sum", veld: "n" } }))], {
      concurrency: 3,
    });
    const [count, group, sum] = await runTest(all, { route: paged(3000) });
    expect(count.totaal).toBe(3000);
    expect(group.rijen).toEqual([{ g: "a", aantal: 3000 }]);
    expect(sum.rijen).toEqual([{ sum_n: 3000 }]);
  });
});

describe("without Part 3 and without a queryables document", () => {
  const found = { type: "Feature", id: 20000, properties: { n: 20000 }, geometry };

  function server(onParam: () => Response): Route {
    const rest = paged(3000);
    return (u) => (u.pathname.endsWith("/items") && u.searchParams.has("n") ? onParam() : rest(u, undefined as never));
  }

  test.each([
    ["rows", {}],
    ["a count", { count: true }],
    ["a group", { group: ["n"] }],
  ])("%s: the equality goes to the server as a parameter", async (_name, x) => {
    const r = await runTest(ogc(URL_C, spec(x, "n=20000")), { route: server(() => json({ features: [found], numberMatched: 1, links: [] })) });
    expect(r.rijen.length + (r.totaal ?? 0)).toBeGreaterThan(0);
    expect(items()).toHaveLength(1);
    expect(items()[0]!.searchParams.get("n")).toBe("20000");
  });

  test("a 400 on the parameter: the scan runs here", async () => {
    const r = await runTest(ogc(URL_C, spec({ count: true }, "n=1")), { route: server(() => json({ title: "unknown query parameter" }, 400)) });
    expect(r.totaal).toBe(3000);
    expect(items().filter((u) => u.searchParams.has("n"))).toHaveLength(1);
  });
});

describe("a collection too large to keep", () => {
  test("calls in flight together share one download; a later one downloads again", async () => {
    const big = route(["a", "b"], "x".repeat(2_100_000));
    const out = await runTest(
      Effect.gen(function* () {
        const together = yield* Effect.all([ogc(URL_C, spec({ group: ["naam"] })), ogc(URL_C, spec({ order: { veld: "naam", desc: true } }))], { concurrency: 2 });
        const inFlight = items().length;
        yield* ogc(URL_C, spec({ group: ["naam"] }));
        return { together, inFlight, after: items().length };
      }),
      { route: big },
    );
    expect(out.together.map((r) => r.rijen.length)).toEqual([2, 2]);
    expect(out.inFlight).toBe(1);
    expect(out.after).toBe(2);
  });
});

test("without Part 3: a declared field the server leaves out can be filtered with any operator", async () => {
  const route: Route = (u) => {
    if (u.pathname.endsWith("/conformance")) return json({ conformsTo: [] });
    if (u.pathname.endsWith("/queryables")) return json({ properties: { naam: { type: "string" }, leeg: { type: "integer" } } });
    return json({ features: [{ id: 1, properties: { naam: "a" }, geometry }], links: [] });
  };
  const r = await runTest(ogc(URL_C, spec({ count: true }, "leeg<5")), { route });
  expect(r.totaal).toBe(0);
});
