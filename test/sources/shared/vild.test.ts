import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { gdrForm } from "../../../src/sources/shared/gdr.ts";
import { vildPoints } from "../../../src/sources/shared/vild.ts";
import { holds, latch, until } from "../../support/latch.ts";
import { json, runDriven, world } from "../../support/effect.ts";
import type { Route } from "../../support/effect.ts";

const C = { source: "ndw", breakerKey: "ndw-gdr" };
const TOTAL = 2300;

/** A fake VILD layer of TOTAL points from loc_nr 1500, paged by resultOffset / resultRecordCount like ArcGIS. */
const vild: Route = (u, call) => {
  if (!u.pathname.endsWith("/vild/MapServer/1/query")) return undefined;
  const f = new URLSearchParams(call.body ?? "");
  const off = Number(f.get("resultOffset") ?? 0);
  const n = Math.min(Number(f.get("resultRecordCount") ?? 1000), 1000);
  const codes = Array.from({ length: Math.max(0, Math.min(n, TOTAL - off)) }, (_, i) => 1500 + off + i);
  return json({
    features: codes.map((c) => ({ attributes: { loc_nr: c, roadnumber: "A2", roadname: " ", first_name: c === 1600 ? "Martinus Nijhoffbrug" : "x", secnd_name: "Waal  " }, geometry: { x: 5.26, y: 51.81 } })),
    exceededTransferLimit: off + codes.length < TOTAL,
  });
};

function offsets(): string[] {
  return world().calls.map((c) => new URLSearchParams(c.body ?? "").get("resultOffset") ?? "");
}

describe("vildPoints", () => {
  test("pages the whole point table (1 000 a page, ordered by loc_nr) and answers the codes asked; fields trimmed", async () => {
    const m = await runDriven(vildPoints(C, [1600, 1501, 1600, 99999]), { route: vild });
    expect(offsets()).toEqual(["0", "1000", "2000"]);
    expect(new URLSearchParams(world().calls[0]?.body ?? "").get("orderByFields")).toBe("loc_nr");
    expect([...m.keys()].sort()).toEqual([1501, 1600]);
    expect(m.get(1600)).toEqual({ code: 1600, weg: "A2", naam: null, eerste: "Martinus Nijhoffbrug", tweede: "Waal", lat: 51.81, lon: 5.26 });
  });
  test("pages after the first load in pairs: the next pair starts only when both pages of this one are done", async () => {
    const offsets: string[] = [];
    const big: Route = (u, call) => {
      const off = Number(new URLSearchParams(call.body ?? "").get("resultOffset") ?? 0);
      return json({ features: Array.from({ length: 1000 }, (_, i) => ({ attributes: { loc_nr: off + i }, geometry: { x: 5, y: 52 } })), exceededTransferLimit: off < 5000 });
    };
    const l = latch(
      (u, call) => {
        offsets.push(new URLSearchParams(call.body ?? "").get("resultOffset") ?? "");
        return big(u, call);
      },
      (_u, call) => new URLSearchParams(call.body ?? "").get("resultOffset") !== "0",
    );
    // each wait stays far short of the 30 s GDR timeout (300 turns of 100 ms): no held page is ever retried
    const control = Effect.gen(function* () {
      yield* until(() => l.started() === 2, "the first pair in flight");
      yield* holds(() => l.started() === 2 && l.live() === 2, "no third request while both pages of the pair are held");
      l.release();
      yield* until(() => l.live() === 1, "the released page done");
      yield* holds(() => l.started() === 2 && l.live() === 1, "no next request while one page of the pair is still held");
      l.release();
      yield* until(() => l.started() === 4, "the next pair after both are done");
      yield* holds(() => l.started() === 4 && l.live() === 2, "the next pair is exactly two");
      l.open();
    });
    const [m] = await runDriven(Effect.all([vildPoints(C, [1, 5999]), control], { concurrency: 2 }), { route: l.route });
    expect(m.size).toBe(2);
    expect(l.peak()).toBe(2);
    expect(new Set(offsets).size).toBe(offsets.length);
    expect(offsets).toEqual(["0", "1000", "2000", "3000", "4000", "5000", "6000"].slice(0, offsets.length));
  });
  test("a second lookup in the same process makes no request", async () => {
    const m = await runDriven(Effect.flatMap(vildPoints(C, [1501]), () => vildPoints(C, [1502, 3000])), { route: vild });
    expect(world().calls).toHaveLength(3);
    expect(m.size).toBe(2);
  });
  test("no codes, no request", async () => {
    const m = await runDriven(vildPoints(C, []), { route: vild });
    expect(m.size).toBe(0);
    expect(world().calls).toHaveLength(0);
  });
  test("a page's cache key holds the whole query (fields included), so a new field is a new key", async () => {
    const row = await runDriven(
      Effect.gen(function* () {
        yield* vildPoints(C, [1501]);
        const form = new URLSearchParams(world().calls[0]?.body ?? "");
        const q = { service: "vild", layer: 1, where: form.get("where") ?? "", outFields: (form.get("outFields") ?? "").split(","), geometry: true, orderBy: "loc_nr", limit: 1000, offset: 0 };
        return yield* (yield* CacheStore).get("ndw", `gdr2:vild/1?${gdrForm(q)}`);
      }),
      { route: vild },
    );
    expect(row).toBeDefined();
  });
});
