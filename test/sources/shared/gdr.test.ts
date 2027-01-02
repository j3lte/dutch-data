import { describe, expect, test } from "bun:test";
import { Clock, Effect } from "effect";
import { TestClock } from "effect/testing";
import { UpstreamError } from "../../../src/core/errors.ts";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { GDR, gdrCount, gdrForm, gdrQuery, trimmed } from "../../../src/sources/shared/gdr.ts";
import { json, runDriven, runTest, world } from "../../support/effect.ts";

const C = { source: "rws", breakerKey: "rws-geo" };
const CACHE = { key: "k", ttlSeconds: 60 };

function form(): URLSearchParams {
  return new URLSearchParams(world().calls[0]?.body ?? "");
}

describe("gdrQuery", () => {
  test("POSTs a form to <service>/MapServer/<layer>/query with f=json, outSR=4326 and the query", async () => {
    await runTest(gdrQuery(C, { service: "nwb_wegen", layer: 2, where: "wegnummer='002'", outFields: ["wvk_id", "beginkm"], limit: 5, offset: 10 }, CACHE), { route: () => json({ features: [] }) });
    const call = world().calls[0];
    expect(call?.method).toBe("POST");
    expect(call?.url).toBe(`${GDR}/nwb_wegen/MapServer/2/query`);
    const f = form();
    expect(f.get("f")).toBe("json");
    expect(f.get("outSR")).toBe("4326");
    expect(f.get("where")).toBe("wegnummer='002'");
    expect(f.get("outFields")).toBe("wvk_id,beginkm");
    expect(f.get("returnGeometry")).toBe("false");
    expect(f.get("resultRecordCount")).toBe("5");
    expect(f.get("resultOffset")).toBe("10");
  });
  test("gdrCount: the count of the same query, with its envelope", async () => {
    const n = await runTest(gdrCount(C, { service: "disk_beheerobjecten", layer: 4, where: "route='A7'", outFields: [], envelope: [4.9, 52.0, 5.2, 52.2] }, CACHE), { route: () => json({ count: 12 }) });
    expect(n).toBe(12);
    const f = form();
    expect(f.get("returnCountOnly")).toBe("true");
    expect(f.get("geometry")).toBe("4.9,52,5.2,52.2");
    expect(f.get("geometryType")).toBe("esriGeometryEnvelope");
    expect(f.get("inSR")).toBe("4326");
  });
  test("an ArcGIS error inside HTTP 200 is an UpstreamError naming GDR and the code", async () => {
    const e = await runTest(Effect.flip(gdrQuery(C, { service: "vild", layer: 1, where: "x", outFields: ["loc_nr"] }, CACHE)), { route: () => json({ error: { code: 400, message: "Unable to complete operation.", details: [] } }) });
    expect(e).toBeInstanceOf(UpstreamError);
    expect(e.message).toContain("GDR");
    expect(e.message).toContain("400");
  });
  test("an ArcGIS error body with HTTP 200 is a failure inside the fetch: nothing stored, the stale row answers", async () => {
    let calls = 0;
    const q = { service: "vild", layer: 1, where: "x", outFields: ["loc_nr"] };
    const r = await runDriven(
      Effect.gen(function* () {
        const first = yield* gdrQuery(C, q, CACHE);
        yield* TestClock.adjust(120_000);
        const second = yield* gdrQuery(C, q, CACHE);
        return { first, second };
      }),
      { route: () => json(calls++ === 0 ? { features: [{ attributes: { loc_nr: 1 } }] } : { error: { code: 500, message: "boom" } }) },
    );
    expect(r.second).toEqual(r.first);
    expect(r.second.features[0]?.attributes.loc_nr).toBe(1);
  });
  for (const [name, body] of [["code 400", { error: { code: 400, message: "Unable to complete operation." } }], ["no code", { error: { message: "oops" } }]] as const) {
    test(`an ArcGIS error body with ${name}: counted failure, nothing stored, the stale row answers`, async () => {
      let calls = 0;
      const q = { service: "vild", layer: 1, where: "x", outFields: ["loc_nr"] };
      const r = await runDriven(
        Effect.gen(function* () {
          const first = yield* gdrQuery(C, q, CACHE);
          yield* TestClock.adjust(120_000);
          const second = yield* gdrQuery(C, q, CACHE);
          const row = yield* (yield* CacheStore).get("rws", "gdr2:k");
          return { first, second, row };
        }),
        { route: () => json(calls++ === 0 ? { features: [{ attributes: { loc_nr: 1 } }] } : body) },
      );
      expect(r.second).toEqual(r.first);
      expect(JSON.parse(r.row?.read() ?? "{}").features[0].attributes.loc_nr).toBe(1);
    });
  }
  test("an error body is an UpstreamError with a counted status (502) whatever ArcGIS' code", async () => {
    const e = await runTest(Effect.flip(gdrQuery(C, { service: "vild", layer: 1, where: "x", outFields: [] }, CACHE)), { route: () => json({ error: { code: 400, message: "bad" } }) });
    expect(e).toBeInstanceOf(UpstreamError);
    expect((e as UpstreamError).status).toBe(502);
    expect(e.message).toContain("400");
  });
  test("a count and the features of one query are stored apart, also under one key", async () => {
    const q = { service: "vild", layer: 1, where: "x", outFields: ["loc_nr"] };
    const r = await runTest(Effect.all([gdrCount(C, q, CACHE), gdrQuery(C, q, CACHE)]), { route: (_u, call) => json(call.body?.includes("returnCountOnly") ? { count: 1 } : { features: [{ attributes: { loc_nr: 4 } }] }) });
    expect(r).toEqual([1, { features: [{ attributes: { loc_nr: 4 }, lat: null, lon: null }], more: false }]);
  });
  test("a row an older version stored under gdr: (the raw ArcGIS body) is ignored", async () => {
    const q = { service: "vild", layer: 1, where: "x", outFields: ["loc_nr"] };
    const r = await runTest(
      Effect.gen(function* () {
        const old = JSON.stringify({ features: [{ attributes: { loc_nr: 99 }, geometry: { x: 1, y: 2 } }], exceededTransferLimit: true });
        const now = yield* Clock.currentTimeMillis;
        yield* (yield* CacheStore).put("rws", { key: `gdr:vild/1?${gdrForm(q)}`, body: old, kind: "json", fetchedAt: now, freshUntil: now + 86_400_000, staleUntil: now + 86_400_000 });
        return yield* gdrQuery(C, q, CACHE);
      }),
      { route: () => json({ features: [{ attributes: { loc_nr: 1 }, geometry: { x: 5, y: 52 } }] }) },
    );
    expect(r.features[0]?.attributes.loc_nr).toBe(1);
    expect(r.features[0]?.lat).toBe(52);
    expect(world().calls).toHaveLength(1);
  });
  test("point geometry gives lon = x, lat = y; exceededTransferLimit is more", async () => {
    const r = await runTest(gdrQuery(C, { service: "vild", layer: 1, where: "1=1", outFields: ["loc_nr"], geometry: true }, CACHE), {
      route: () => json({ features: [{ attributes: { loc_nr: 7965 }, geometry: { x: 5.26, y: 51.81 } }, { attributes: { loc_nr: 1 } }], exceededTransferLimit: true }),
    });
    expect(r.features[0]).toEqual({ attributes: { loc_nr: 7965 }, lat: 51.81, lon: 5.26 });
    expect(r.features[1]?.lat).toBeNull();
    expect(r.more).toBe(true);
    expect(form().get("returnGeometry")).toBe("true");
  });
});

describe("trimmed", () => {
  test("trims padding; empty and blank are null; non-strings null", () => {
    expect(trimmed("in RW     ")).toBe("in RW");
    expect(trimmed(" ")).toBeNull();
    expect(trimmed("")).toBeNull();
    expect(trimmed(3)).toBeNull();
  });
});
