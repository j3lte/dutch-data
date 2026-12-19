// Lighter WFS and OGC scans: propertyName on group scans, pages 2..n in parallel (bounded), cold OGC lookups in parallel.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { source } from "../../../src/sources/overheid/index.ts";
import { json, runTest, text, world, type Route } from "../../support/effect.ts";

const FIX = join(import.meta.dirname, "..", "..", "fixtures", "overheid");
const PUBLIC = "https://93.184.216.34";
const WFS = `${PUBLIC}/wfs`;

type Obj = Record<string, unknown>;

const query = source.tools.find((t) => t.name === "overheid_query") as ToolDef;
const fastRetry = Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 });

function callE(input: Obj): Effect.Effect<Obj, unknown, ToolServices> {
  const decoded = Schema.decodeUnknownEffect(query.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => query.handler(i) as Effect.Effect<Obj, unknown, ToolServices>).pipe(fastRetry);
}
function run(input: Obj, route: Route): Promise<Obj> {
  return runTest(callE(input), { route });
}
function features(from: number, n: number): Obj[] {
  return Array.from({ length: n }, (_, i) => ({ type: "Feature", id: from + i, properties: { naam: `n${(from + i) % 3}`, n: from + i } }));
}
const caps = (): Response => text(readFileSync(join(FIX, "wfs-capabilities.xml"), "utf8"), 200, "application/xml");
const featureCalls = (): URL[] => world().calls.filter((c) => c.url.includes("GetFeature")).map((c) => new URL(c.url));

/** A WFS with `total` features, 1000 per page; counts the requests in flight (each answer waits a few turns). */
function pagedWfs(total: number, flight: { now: number; max: number }): Route {
  return async (u) => {
    if (u.searchParams.get("request") === "GetCapabilities") return caps();
    const start = Number(u.searchParams.get("startIndex") ?? 0);
    const count = Number(u.searchParams.get("count") ?? 1000);
    flight.now++;
    flight.max = Math.max(flight.max, flight.now);
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    flight.now--;
    return json({ type: "FeatureCollection", numberMatched: total, features: features(start, Math.max(0, Math.min(count, total - start))) });
  };
}

const base0 = { dataset: WFS, type: "wfs", layer: "gemeentegebied" };
describe("WFS group scan: propertyName", () => {
  const route: Route = (u) => (u.searchParams.get("request") === "GetCapabilities" ? caps() : json({ features: features(0, 4) }));
  const base = { dataset: WFS, type: "wfs", layer: "gemeentegebied" };
  test("a group scan asks for the group and aggregate fields only", async () => {
    const r = await run({ ...base, group: ["naam"], agg: "sum:n" }, route);
    expect(featureCalls()[0]?.searchParams.get("propertyName")).toBe("naam,n");
    expect(r.rijen).toBeArray();
  });
  test("agg count adds no field; the same field for group and agg is listed once", async () => {
    await run({ ...base, group: ["naam"], agg: "count" }, route);
    expect(featureCalls()[0]?.searchParams.get("propertyName")).toBe("naam");
    await run({ ...base, group: ["naam"], agg: "max:naam" }, route);
    expect(featureCalls()[0]?.searchParams.get("propertyName")).toBe("naam");
  });
  test("a server that refuses propertyName gets the plain request, so an unknown field ends in our hint", async () => {
    const refusing: Route = (u) => {
      if (u.searchParams.get("request") === "GetCapabilities") return caps();
      if (u.searchParams.has("propertyName")) return json({ error: "bad property" }, 400);
      return json({ features: features(0, 4) });
    };
    const e = await runTest(Effect.flip(callE({ dataset: WFS, type: "wfs", layer: "gemeentegebied", group: ["nope"] })), { route: refusing });
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).message).toContain("nope");
    expect((e as ToolInputError).hint).toContain("Fields");
  });
  test("both the lean and the plain request refused: the plain request's 4xx comes back", async () => {
    const refusing: Route = (u) => (u.searchParams.get("request") === "GetCapabilities" ? caps() : json({ error: "bad" }, 400));
    const e = await runTest(Effect.flip(callE({ ...base0, group: ["naam"] })), { route: refusing });
    expect(e).toBeInstanceOf(UpstreamError);
    expect((e as UpstreamError).status).toBe(400);
    expect(featureCalls().map((u) => u.searchParams.has("propertyName"))).toEqual([true, false]);
  });
  test("a 200 XML exception for the lean request falls back to the plain one (unknown-field hint)", async () => {
    const xml: Route = (u) => {
      if (u.searchParams.get("request") === "GetCapabilities") return caps();
      if (u.searchParams.has("propertyName")) return text("<ExceptionReport><Exception/></ExceptionReport>", 200, "text/xml");
      return json({ features: features(0, 4) });
    };
    const e = await runTest(Effect.flip(callE({ ...base0, group: ["nope"] })), { route: xml });
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).hint).toContain("Fields");
    expect(featureCalls().map((u) => u.searchParams.has("propertyName"))).toEqual([true, false]);
  });
  test("a 429 for the lean request is not retried plain", async () => {
    const limited: Route = (u) => (u.searchParams.get("request") === "GetCapabilities" ? caps() : text("slow down", 429, "text/plain"));
    const noRetry = Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), retries: 0 });
    const e = await runTest(Effect.flip(callE({ ...base0, group: ["naam"] }).pipe(noRetry)), { route: limited });
    expect(e).toBeInstanceOf(UpstreamError);
    expect((e as UpstreamError).status).toBe(429);
    expect(featureCalls().every((u) => u.searchParams.has("propertyName"))).toBe(true);
  });
  test("not sent with geo, with a bbox (the geometry is needed), or without a group", async () => {
    await run({ ...base, group: ["naam"], geo: true }, route);
    expect(featureCalls()[0]?.searchParams.has("propertyName")).toBe(false);
    await run({ ...base, group: ["naam"], bbox: [4, 52, 5, 53] }, route);
    expect(featureCalls()[0]?.searchParams.has("propertyName")).toBe(false);
    await run({ ...base, order: "n" }, route);
    expect(featureCalls()[0]?.searchParams.has("propertyName")).toBe(false);
  });
});

describe("WFS paging", () => {
  test("pages after the first run in parallel, bounded at 3; rows in sequential order", async () => {
    const flight = { now: 0, max: 0 };
    const r = await run({ dataset: WFS, type: "wfs", layer: "gemeentegebied", group: ["n"], offset: 5200, limit: 1000 }, pagedWfs(6500, flight));
    expect(flight.max).toBe(3);
    expect((r.rijen as Obj[]).map((x) => x.n)).toEqual(Array.from({ length: 1000 }, (_, i) => 5200 + i));
    expect(r.totaal).toBe(6500);
    expect(featureCalls().map((u) => u.searchParams.get("startIndex"))).toEqual(["0", "1000", "2000", "3000", "4000", "5000", "6000"]);
  });
  test("a limit-only query is one request; a scan fetches exactly the pages the matches fill", async () => {
    await run({ dataset: WFS, type: "wfs", layer: "gemeentegebied", limit: 1000 }, pagedWfs(9000, { now: 0, max: 0 }));
    expect(featureCalls()).toHaveLength(1);
    await run({ dataset: WFS, type: "wfs", layer: "gemeentegebied", order: "n", limit: 5 }, pagedWfs(2500, { now: 0, max: 0 }));
    expect(featureCalls()).toHaveLength(3);
  });
  test("without numberMatched paging stays sequential", async () => {
    let now = 0;
    let max = 0;
    const route: Route = async (u) => {
      if (u.searchParams.get("request") === "GetCapabilities") return caps();
      const start = Number(u.searchParams.get("startIndex") ?? 0);
      now++;
      max = Math.max(max, now);
      await new Promise((r) => setImmediate(r));
      now--;
      return json({ features: features(start, Math.max(0, Math.min(1000, 2400 - start))) });
    };
    const r = await run({ dataset: WFS, type: "wfs", layer: "gemeentegebied", group: ["n"], limit: 1000 }, route);
    expect(max).toBe(1);
    expect(r.totaal).toBe(2400);
  });
  test("an understated numberMatched does not cut the scan short: same rows as the sequential scan", async () => {
    const route: Route = (u) => {
      if (u.searchParams.get("request") === "GetCapabilities") return caps();
      const start = Number(u.searchParams.get("startIndex") ?? 0);
      return json({ numberMatched: 1000, features: features(start, Math.max(0, Math.min(1000, 2400 - start))) });
    };
    const r = await run({ dataset: WFS, type: "wfs", layer: "gemeentegebied", group: ["n"], limit: 1000 }, route);
    expect(r.totaal).toBe(2400);
    expect(featureCalls().map((u) => u.searchParams.get("startIndex"))).toEqual(["0", "1000", "2000"]);
  });
  test("a short page in the middle ends the scan; later pages are dropped", async () => {
    const route: Route = (u) => {
      if (u.searchParams.get("request") === "GetCapabilities") return caps();
      const start = Number(u.searchParams.get("startIndex") ?? 0);
      return json({ numberMatched: 5000, features: features(start, start === 1000 ? 400 : 1000) });
    };
    const r = await run({ dataset: WFS, type: "wfs", layer: "gemeentegebied", group: ["n"], limit: 1000 }, route);
    expect(r.totaal).toBe(1400);
  });
});

describe("OGC cold lookups", () => {
  test("collections and conformance load in parallel (concurrency 2)", async () => {
    let now = 0;
    let max = 0;
    const OGC = `${PUBLIC}/x/ogc/v1`;
    const route: Route = async (u) => {
      const meta = u.pathname.endsWith("/collections") || u.pathname.endsWith("/conformance");
      if (meta) {
        now++;
        max = Math.max(max, now);
        for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
        now--;
      }
      if (u.pathname.endsWith("/collections")) return json({ collections: [{ id: "c", title: "C" }] });
      if (u.pathname.endsWith("/conformance")) return json({ conformsTo: [] });
      if (u.pathname.endsWith("/items")) return json({ features: [{ id: 1, properties: { n: 1 } }], links: [] });
      return undefined;
    };
    const r = await run({ dataset: OGC, type: "ogc-api", layer: "c", limit: 1 }, route);
    expect(max).toBe(2);
    expect(r.rijen).toHaveLength(1);
  });
  test("a bad layer gives the layer error even when conformance fails too", async () => {
    const route: Route = (u) => {
      if (u.pathname.endsWith("/collections")) return json({ collections: [{ id: "c", title: "C" }, { id: "d", title: "D" }] });
      if (u.pathname.endsWith("/conformance")) return json({ error: "down" }, 500);
      return undefined;
    };
    const e = await runTest(Effect.flip(callE({ dataset: `${PUBLIC}/x/ogc/v1`, type: "ogc-api", layer: "zzz" })), { route });
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).message).toContain("layer");
  });
});
