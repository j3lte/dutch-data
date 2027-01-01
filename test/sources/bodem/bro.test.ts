/** bro: the circle search and the object request against publiek.broservices.nl. */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { broObject, conductiveCpts, searchCircle } from "../../../src/sources/bodem/bro.ts";
import { runTest, testSession, world } from "../../support/effect.ts";
import { fixture, refused, searches, searchXml, xml } from "./helpers.ts";

const CENTRE = { lat: 52.0868, lon: 5.1184 };
const bodyOf = (i: number) => JSON.parse(world().calls[i]?.body ?? "{}");
const flip = <A, E, R>(e: Effect.Effect<A, E, R>) => Effect.flip(e);
const OBJ = { id: "CPT000000000001", lat: 52.0868, lon: 5.1184, depth: 20 };

describe("searchCircle", () => {
  test("POSTs only the circle, radius in km, and returns rows", async () => {
    const r = await runTest(searchCircle("bhrgt", CENTRE, 500), { route: searches({ bhrgt: fixture("search-bhrgt.xml") }) });
    expect(r).toHaveLength(5);
    const call = world().calls[0];
    expect(call?.method).toBe("POST");
    expect(call?.url).toBe("https://publiek.broservices.nl/sr/bhrgt/v2/characteristics/searches");
    expect(bodyOf(0)).toEqual({ area: { enclosingCircle: { center: { lat: 52.0868, lon: 5.1184 }, radius: 0.5 } } });
  });

  test("a minimum depth is sent for CPT only, with the end depth BRO needs", async () => {
    await runTest(searchCircle("cpt", CENTRE, 500, 20), { route: searches({ cpt: searchXml("cpt", [OBJ]) }) });
    expect(bodyOf(0).depthInterval).toEqual({ beginDepth: 20, endDepth: 200 });
    await runTest(searchCircle("bhrg", CENTRE, 500, 20), { route: searches({ bhrg: fixture("search-bhrg.xml") }) });
    expect(bodyOf(0).depthInterval).toBeUndefined();
  });

  test("rows are cached per POST body", async () => {
    const s = testSession({ route: searches({ cpt: searchXml("cpt", [OBJ]) }) });
    try {
      await s.run(searchCircle("cpt", CENTRE, 500));
      await s.run(searchCircle("cpt", CENTRE, 500));
      expect(s.world.calls).toHaveLength(1);
      await s.run(searchCircle("cpt", CENTRE, 600));
      expect(s.world.calls).toHaveLength(2);
    } finally {
      await s.dispose();
    }
  });

  test.each<["cpt" | "bhrgt", string]>([
    ["cpt", "shrink straalM, or set minDiepteM"],
    ["bhrgt", "shrink straalM"],
  ])("more than 2000 objects is an input error (%s)", async (register, hint) => {
    const e = await runTest(flip(searchCircle(register, CENTRE, 3000)), { route: searches({ [register]: refused }) });
    expect(e).toMatchObject({ _tag: "ToolInputError" });
    expect((e as { message: string }).message).toContain("more than 2000");
    expect((e as { hint?: string }).hint?.toLowerCase()).toContain(hint.toLowerCase());
  });

  test("another refusal is an upstream error", async () => {
    const other = () => xml(fixture("search-refused.xml").replace(/Het aantal[^<]*/, "Er zijn fouten geconstateerd."), 400);
    const e = await runTest(flip(searchCircle("cpt", CENTRE, 500)), { route: searches({ cpt: other }) });
    expect(e).toMatchObject({ _tag: "UpstreamError" });
    expect((e as { message: string }).message).toContain("Er zijn fouten geconstateerd.");
  });

  test.each<[string, () => Response]>([
    ["fewer rows than numberOfDocuments", () => xml(searchXml("cpt", [OBJ], 2))],
    ["an HTML page", () => xml("<html>maintenance</html>")],
    ["a 400 that is not BRO's", () => xml("<html>bad</html>", 400)],
  ])("%s is an upstream error", async (_name, answer) => {
    const e = await runTest(flip(searchCircle("cpt", CENTRE, 500)), { route: searches({ cpt: answer }) });
    expect(e).toMatchObject({ _tag: "UpstreamError" });
  });
});

describe("conductiveCpts", () => {
  test("POSTs the box of the country with the filter, and is cached", async () => {
    const s = testSession({ route: searches({ cpt: searchXml("cpt", [OBJ]) }) });
    try {
      expect(await s.run(conductiveCpts())).toHaveLength(1);
      await s.run(conductiveCpts());
      expect(s.world.calls).toHaveLength(1);
      expect(s.world.calls[0]?.url).toBe("https://publiek.broservices.nl/sr/cpt/v1/characteristics/searches");
      expect(s.world.calls[0]?.body).toBe(
        '{"area":{"boundingBox":{"lowerCorner":{"lat":50.7,"lon":3.3},"upperCorner":{"lat":53.6,"lon":7.3}}},"parameters":{"electricalConductivity":"JA"}}',
      );
    } finally {
      await s.dispose();
    }
  });

  test("more than 2000 is an upstream error: no straalM would help", async () => {
    const e = await runTest(flip(conductiveCpts()), { route: searches({ cpt: refused }) });
    expect(e).toMatchObject({ _tag: "UpstreamError" });
    expect((e as { message: string }).message).not.toContain("straalM");
  });
});

describe("broObject", () => {
  test("an object far above the size of a real one (a CPT up to 600 kB) is refused", async () => {
    const big = () => xml(`<dispatchDataResponse><brocom:responseType>dispatch</brocom:responseType>${" ".repeat(5_100_000)}</dispatchDataResponse>`);
    const e = await runTest(flip(broObject("bhrgt", "BHR000000378640")), { route: searches({ bhrgt: big }) });
    expect(e).toMatchObject({ _tag: "UpstreamError" });
    expect((e as { message: string }).message).toContain("5000000");
  });

  const ID = "BHR000000378640";

  test("GETs the object once and caches it", async () => {
    const s = testSession({ route: () => xml(fixture("object-bhrgt.xml")) });
    try {
      expect(await s.run(broObject("bhrgt", ID))).toContain("BHR_GT_O");
      await s.run(broObject("bhrgt", ID));
      expect(s.world.calls.map((c) => [c.method, c.url])).toEqual([["GET", `https://publiek.broservices.nl/sr/bhrgt/v2/objects/${ID}`]]);
    } finally {
      await s.dispose();
    }
  });

  test("an unknown id is undefined and not cached", async () => {
    const s = testSession({ route: () => xml(fixture("object-unknown.xml"), 400) });
    try {
      expect(await s.run(broObject("bhrp", ID))).toBeUndefined();
      expect(await s.run(broObject("bhrp", ID))).toBeUndefined();
      expect(s.world.calls).toHaveLength(2);
    } finally {
      await s.dispose();
    }
  });

  test("another refusal is an upstream error", async () => {
    const e = await runTest(flip(broObject("bhrg", ID)), { route: () => xml(fixture("object-unknown.xml").replace(/Registratieobject[^<]*/, "Ongeldig verzoek."), 400) });
    expect(e).toMatchObject({ _tag: "UpstreamError" });
  });
});
