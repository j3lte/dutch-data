import { describe, expect, test } from "bun:test";
import { pandHits, type PandFacts, type PandHit } from "../../../src/sources/kadaster/model.ts";
import { builtSinceRegister, isTooWide, shares, standsOn } from "../../../src/sources/kadaster/footprint.ts";
import type { Row } from "../../../src/sources/kadaster/timeline.ts";
import type { Geometry } from "../../../src/lib/geo.ts";
import { json, runDriven, world } from "../../support/effect.ts";
import { fixture } from "./fixtures.ts";

/** A rectangle, invented, in RD metres. */
function ring(x0: number, y0: number, x1: number, y1: number): number[][] {
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]];
}

const box = (x0: number, y0: number, x1: number, y1: number): Geometry => ({ type: "Polygon", coordinates: [ring(x0, y0, x1, y1)] });
const pand = (id: string, geometrie: Geometry | null): PandHit => ({ id, status: "Pand in gebruik", bouwjaar: 2000, sinds: "2013-01-01", geometrie });
const found = (target: Geometry, ...others: PandHit[]) => shares(target, others).map((s) => [s.pand.id, s.aandeelPct]);

describe("shares", () => {
  const target = box(0, 0, 20, 10);

  test("a pand that covers all, one that covers half, a neighbour that only touches", () => {
    expect(found(target, pand("all", box(-5, -5, 25, 15)))).toEqual([["all", 100]]);
    expect(found(target, pand("next", box(20, 0, 40, 10)), pand("half", box(0, 0, 10, 10)))).toEqual([["half", 50]]);
  });

  test("a hole is not covered", () => {
    const holed: Geometry = { type: "Polygon", coordinates: [ring(-1, -1, 21, 11), ring(0, 0, 10, 10)] };
    expect(found(target, pand("holed", holed))).toEqual([["holed", 50]]);
  });

  test("the parts of a MultiPolygon count by their area", () => {
    const two: Geometry = { type: "MultiPolygon", coordinates: [[ring(0, 0, 30, 10)], [ring(100, 0, 110, 10)]] };
    const [[id, pct] = []] = found(two, pand("small", box(99, -1, 111, 11)));
    expect(id).toBe("small");
    expect(pct).toBeGreaterThanOrEqual(23);
    expect(pct).toBeLessThanOrEqual(27);
  });

  test("under 5 % is left out, the largest first, at most five", () => {
    expect(found(target, pand("sliver", box(-1, 0, 0.3, 10)))).toEqual([]);
    const strips = [1, 2, 3, 4, 5, 6].map((n) => pand(`s${n}`, box(0, 0, 2 + n, 10)));
    expect(found(target, ...strips).map(([id]) => id)).toEqual(["s6", "s5", "s4", "s3", "s2"]);
  });

  test("a pand without geometry covers nothing", () => {
    expect(found(target, pand("none", null))).toEqual([]);
  });

  test("the measured case: what stands on the footprint of a demolished house", () => {
    const [gone, now] = pandHits(fixture("panden-opvolger")).panden;
    const [share] = shares(gone!.geometrie!, [now!]);
    expect(share?.pand.id).toBe("0344100000143616");
    expect(share?.aandeelPct).toBeGreaterThanOrEqual(89);
    expect(share?.aandeelPct).toBeLessThanOrEqual(95);
  });

  test("a box over 250,000 m2 is more than the API takes", () => {
    expect(isTooWide(box(0, 0, 500, 500))).toBe(false);
    expect(isTooWide(box(0, 0, 500, 501))).toBe(true);
  });
});

describe("built since the register", () => {
  const rows = (status: string) => [{ facts: { status, bouwjaar: 2014 } } as Row<PandFacts>];

  test.each([
    ["Bouwvergunning verleend", true],
    ["Bouw gestart", true],
    ["Pand in gebruik", false],
  ])("a history that starts with %s: %p", (status, want) => {
    expect(builtSinceRegister(rows(status))).toBe(want);
  });

  test("no rows", () => {
    expect(builtSinceRegister([])).toBe(false);
  });
});

describe("the search", () => {
  const env = { KADASTER_BAG_API_KEY: "fake-key-0123456789" };
  const geometry = pandHits(fixture("panden-opvolger")).panden[0]!.geometrie!;
  const route = () => json(fixture("panden-opvolger"));

  test("the box of the footprint, the pand itself left out", async () => {
    const got = await runDriven(standsOn("0344100000131504", geometry, false), { env, route });
    expect(got.overgeslagen).toBeUndefined();
    expect(got.compleet).toBe(true);
    expect(got.rows).toEqual([expect.objectContaining({ pand: "0344100000131504", identificatie: "0344100000143616", bouwjaar: 2017, status: "Pand in gebruik" })]);
    expect(world().calls[0]?.url).toContain("huidig=true");
  });

  test("the demolished ones for what stood there before", async () => {
    await runDriven(standsOn("0344100000143616", geometry, true), { env, route });
    expect(world().calls[0]?.url).toContain("statusPand=Pand%20gesloopt");
  });

  test.each([
    ["no geometry", null, "geen geometrie"],
    ["a box too large", box(0, 0, 600, 600), "te groot"],
  ] as const)("%s: nothing is asked", async (_label, shape, why) => {
    const got = await runDriven(standsOn("p", shape, false), { env, route });
    expect(got).toEqual({ rows: [], compleet: true, overgeslagen: why });
    expect(world().calls).toHaveLength(0);
  });
});
