import { describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { TestClock } from "effect/testing";
import { wellsNear, gmItems } from "../../../src/sources/bodem/wells.ts";
import { runTest, runTestExit, testSession, world, type Route, json } from "../../support/effect.ts";
import { areaRoute, collections, fixture, NOW, PUNT, type Feature, type TubeSpec, type WellSpec } from "./wells-helpers.ts";

type Query = Parameters<typeof wellsNear>[0];

function ask(route: Route, q: Partial<Query> = {}) {
  return runTest(Effect.andThen(TestClock.setTime(NOW), wellsNear({ punt: PUNT, straalM: 1000, limit: 20, ...q })), { route, clock: "test" });
}

function askWells(wells: readonly WellSpec[], q: Partial<Query> = {}) {
  return ask(areaRoute(collections(wells)), q);
}

const OLD: [string, string, string] = ["GLD-oud", "1960-01-01", "1970-01-01"];
const NEW: [string, string, string] = ["GLD-nu", "2020-01-01", "2026-12-01"];

test("an answer without a features list is an upstream error", async () => {
  const exit = await runTestExit(gmItems("gm_gld", "bro_id=GLD000000000001"), { route: () => json({}) });
  expect(JSON.stringify(exit)).toContain("UpstreamError");
});

describe("wellsNear", () => {
  test("joins the three collections and gives screen depths in NAP and below ground", async () => {
    const out = await askWells([{ pk: 1, northM: 100, maaiveld: 5.57, tubes: [{ n: 2, top: 0.53, bottom: -0.47, series: [NEW] }, { n: 1, top: 4.33 }] }]);
    expect(out.reeksen).toEqual([
      {
        gld: "GLD-nu",
        gmw: "GMW1",
        buis: 2,
        afstandM: 100,
        filterVanMNAP: 0.53,
        filterTotMNAP: -0.47,
        filterVanMOnderMaaiveld: 5.04,
        filterTotMOnderMaaiveld: 6.04,
        maaiveldMNAP: 5.57,
        // the shallower tube has no series and still counts
        ondiepste: false,
        functie: "stand",
        eersteMeting: "2020-01-01",
        laatsteMeting: "2026-12-01",
        loopt: true,
        kwaliteitsregime: "IMBRO",
        // 100 m north of the point, at 111 195 m per degree of latitude
        lat: expect.closeTo(PUNT.lat + 100 / 111_195, 9),
        lon: PUNT.lon,
      },
    ]);
    expect(out).toMatchObject({ soortGegeven: "meting", gevonden: 1, getoond: 1, nietMeerLopend: 0, straalM: 1000 });
  });

  test("never counts observation blocks or names an owner", async () => {
    const out = await askWells([{ pk: 1, northM: 10, tubes: [{ n: 1, top: 0, series: [NEW] }] }]);
    expect(JSON.stringify(out)).not.toMatch(/number_of_observations|aantal|00000000/);
  });

  test("asks one lon,lat box around the circle of all three collections", async () => {
    await askWells([], { straalM: 500 });
    const urls = world().calls.map((c) => new URL(c.url));
    expect(urls.map((u) => u.pathname.split("/").at(-2)).sort()).toEqual(["gm_gld", "gm_gmw", "gm_gmw_monitoringtube"]);
    expect(new Set(urls.map((u) => u.searchParams.get("bbox"))).size).toBe(1);
    expect(urls[0]?.searchParams.get("limit")).toBe("1000");
    const [minLon = 0, minLat = 0] = (urls[0]?.searchParams.get("bbox") ?? "").split(",").map(Number);
    expect(minLon).toBeGreaterThan(5.1);
    expect(minLat).toBeGreaterThan(52);
  });

  test("drops what lies in the box corner but outside the circle", async () => {
    const out = await askWells([
      { pk: 1, northM: 800, eastM: 800, tubes: [{ n: 1, top: 0, series: [NEW] }] },
      { pk: 2, northM: 700, eastM: 700, tubes: [{ n: 1, top: 0, series: [["GLD-in", "2020-01-01", "2026-12-01"]] }] },
    ]);
    expect(out.reeksen.map((r) => r.gld)).toEqual(["GLD-in"]);
    expect(out.gevonden).toBe(1);
  });

  test("orders running first, then distance, then per well the shallowest screen", async () => {
    const out = await askWells([
      { pk: 1, northM: 10, tubes: [{ n: 1, top: 0, series: [OLD] }] },
      {
        pk: 2,
        northM: 200,
        tubes: [
          { n: 1, top: -10, series: [["GLD-diep", "2020-01-01", "2026-12-01"]] },
          { n: 2, top: 1, series: [["GLD-ondiep-b", "2020-01-01", "2026-12-01"], ["GLD-ondiep-a", "2020-01-01", "2026-12-01"]] },
        ],
      },
      { pk: 3, northM: 100, tubes: [{ n: 1, top: -30, series: [["GLD-dichtbij", "2020-01-01", "2026-12-01"]] }] },
    ]);
    expect(out.reeksen.map((r) => r.gld)).toEqual(["GLD-dichtbij", "GLD-ondiep-a", "GLD-ondiep-b", "GLD-diep", "GLD-oud"]);
    expect(out.reeksen.map((r) => r.ondiepste)).toEqual([true, true, true, false, true]);
    expect(out.nietMeerLopend).toBe(1);
  });

  test("a series runs when its last registered date is at most 365 days old", async () => {
    const out = await askWells([
      {
        pk: 1,
        northM: 10,
        tubes: [{ n: 1, top: 0, series: [["GLD-365", "2000-01-01", "2025-12-25"], ["GLD-366", "2000-01-01", "2025-12-24"], ["GLD-leeg", null, null]] }],
      },
    ]);
    expect(out.reeksen.map((r) => [r.gld, r.loopt])).toEqual([
      ["GLD-365", true],
      ["GLD-366", false],
      ["GLD-leeg", false],
    ]);
  });

  describe("series without measurement dates", () => {
    const empty = (gld: string): [string, null, null] => [gld, null, null];
    const at = (pk: number, northM: number, series: [string, string | null, string | null]): WellSpec => ({ pk, northM, tubes: [{ n: 1, top: 0, series: [series] }] });
    const UNDATED_NOTE = "no measurement dates";

    test("are listed after the running and the ended series, nearest first among themselves", async () => {
      const out = await askWells([at(1, 10, empty("GLD-leeg-dichtbij")), at(2, 200, OLD), at(3, 500, NEW), at(4, 300, empty("GLD-leeg-ver"))]);
      expect(out.reeksen.map((r) => r.gld)).toEqual(["GLD-nu", "GLD-oud", "GLD-leeg-dichtbij", "GLD-leeg-ver"]);
    });

    test("are named in a note, only the shown ones", async () => {
      const wells = [at(1, 10, empty("GLD-leeg-dichtbij")), at(2, 20, empty("GLD-leeg-ver")), at(3, 500, NEW)];
      const all = await askWells(wells);
      expect(all.opmerkingen?.find((n) => n.includes(UNDATED_NOTE))).toBe(
        "BRO has no measurement dates for these series, which usually means that it holds no measurements of them (yet): GLD-leeg-dichtbij, GLD-leeg-ver.",
      );
      const two = await askWells(wells, { limit: 2 });
      expect(two.opmerkingen?.find((n) => n.includes(UNDATED_NOTE))).toEndWith(": GLD-leeg-dichtbij.");
      const one = await askWells(wells, { limit: 1 });
      expect(one.opmerkingen?.join(" ")).not.toContain(UNDATED_NOTE);
      expect(one).toMatchObject({ gevonden: 3, zonderMeetdatum: 2 });
    });

    test("are counted apart from the series that no longer run", async () => {
      const out = await askWells([at(1, 10, empty("GLD-leeg")), at(2, 200, OLD), at(3, 500, NEW)]);
      expect(out).toMatchObject({ gevonden: 3, nietMeerLopend: 1, zonderMeetdatum: 1 });
      expect(Object.keys(out).indexOf("zonderMeetdatum")).toBe(Object.keys(out).indexOf("nietMeerLopend") + 1);
    });

    test("leave no count and no note when there are none", async () => {
      const out = await askWells([at(1, 200, OLD), at(2, 500, NEW)]);
      expect(out).not.toHaveProperty("zonderMeetdatum");
      expect(out.opmerkingen?.join(" ")).not.toContain(UNDATED_NOTE);
    });

    test("are left out by reeksVanaf, also when no series covers it", async () => {
      const out = await askWells([at(1, 10, empty("GLD-leeg")), at(2, 500, NEW)], { reeksVanaf: "1950-01-01" });
      expect(out.reeksen.map((r) => r.gld)).toEqual(["GLD-nu"]);
      expect(out).toMatchObject({ gevonden: 2, metReeksVanaf: 0, zonderMeetdatum: 1 });
      expect(out.opmerkingen?.join(" ")).not.toContain(UNDATED_NOTE);
    });
  });

  describe("the registered period", () => {
    const NOTE =
      "eersteMeting, laatsteMeting, loopt and reeksVanaf follow the dates that BRO registers. Those also count control measurements and rejected or undecided values, which bodem_groundwater leaves out: its levels can start years later, end years earlier or be absent. Its reeksVan and reeksTot give the first and last day with a level; there can be gaps in between.";

    test.each<[string, NonNullable<TubeSpec["series"]>]>([
      ["running", [NEW]],
      ["ended", [OLD]],
      ["running and ended", [NEW, OLD]],
      ["ended and undated", [OLD, ["GLD-leeg", null, null]]],
    ])("is explained once with %s series shown", async (_, series) => {
      const out = await askWells([{ pk: 1, northM: 10, tubes: [{ n: 1, top: 0, series }] }]);
      expect(out.opmerkingen?.filter((n) => n === NOTE)).toHaveLength(1);
    });

    test("is not mentioned when only series without dates are shown", async () => {
      const out = await askWells([{ pk: 1, northM: 10, tubes: [{ n: 1, top: 0, series: [["GLD-leeg", null, null]] }] }]);
      expect(out.getoond).toBe(1);
      expect(out.opmerkingen).not.toContain(NOTE);
    });

    test("is given with a reeksVanaf that no series covers, after the note that names the registered start", async () => {
      const out = await askWells([{ pk: 1, northM: 10, tubes: [{ n: 1, top: 0, series: [NEW] }] }], { reeksVanaf: "1950-01-01" });
      expect(out.opmerkingen?.[0]).toContain("eersteMeting gives the registered start of each one");
      expect(out.opmerkingen?.[1]).toBe(NOTE);
    });
  });

  test("limit cuts the rows, gevonden keeps the count", async () => {
    const out = await askWells([{ pk: 1, northM: 10, tubes: [{ n: 1, top: 0, series: [NEW, OLD] }] }], { limit: 1 });
    expect(out).toMatchObject({ gevonden: 2, getoond: 1 });
    expect(out.reeksen).toHaveLength(1);
  });

  test("reeksVanaf keeps the running series that start in time", async () => {
    const out = await askWells(
      [
        { pk: 1, northM: 10, tubes: [{ n: 1, top: 0, series: [NEW, OLD] }] },
        { pk: 2, northM: 500, tubes: [{ n: 1, top: 0, series: [["GLD-lang", "2015-01-01", "2026-12-01"]] }] },
      ],
      { reeksVanaf: "2015-01-01" },
    );
    expect(out.reeksen.map((r) => r.gld)).toEqual(["GLD-lang"]);
    expect(out).toMatchObject({ gevonden: 3, metReeksVanaf: 1, getoond: 1 });
  });

  test("reeksVanaf without a covering series gives the nearest running ones and says so", async () => {
    const out = await askWells([{ pk: 1, northM: 10, tubes: [{ n: 1, top: 0, series: [NEW, OLD] }] }], { reeksVanaf: "1950-01-01" });
    expect(out.reeksen.map((r) => [r.gld, r.eersteMeting])).toEqual([["GLD-nu", "2020-01-01"]]);
    expect(out.metReeksVanaf).toBe(0);
    expect(out.opmerkingen?.join(" ")).toContain("1950-01-01");
  });

  test("a bad reeksVanaf is an input error", async () => {
    const exit = await runTestExit(wellsNear({ punt: PUNT, straalM: 100, limit: 5, reeksVanaf: "2020-02-30" }));
    expect(JSON.stringify(exit)).toContain("ToolInputError");
    expect(world().calls).toHaveLength(0);
  });

  test("no screen depth below ground without a ground level in NAP", async () => {
    const out = await askWells([
      { pk: 1, northM: 10, maaiveld: null, tubes: [{ n: 1, top: 0, series: [NEW] }] },
      { pk: 2, northM: 20, reference: "MSL", tubes: [{ n: 1, top: 0, series: [NEW] }] },
    ]);
    expect(out.reeksen[0]).toMatchObject({ filterVanMNAP: 0, filterVanMOnderMaaiveld: null, filterTotMOnderMaaiveld: null, maaiveldMNAP: null });
    // another reference level: the positions are not metres NAP
    expect(out.reeksen[1]).toMatchObject({ filterVanMNAP: null, filterTotMNAP: null, filterVanMOnderMaaiveld: null, maaiveldMNAP: null });
    expect(out.opmerkingen?.join(" ")).toContain("ground level");
  });

  test("ondiepste is unknown when a tube of the well has no screen depth", async () => {
    const out = await askWells([
      { pk: 1, northM: 10, tubes: [{ n: 1, top: 0, series: [NEW] }, { n: 2, top: null }] },
      { pk: 2, northM: 20, tubes: [{ n: 1, top: null, series: [NEW] }] },
    ]);
    expect(out.reeksen.map((r) => r.ondiepste)).toEqual([null, true]);
  });

  test("ondiepste looks at every tube within 5 m, of another well too", async () => {
    const at = (pk: number, northM: number, top: number | null, more: Partial<WellSpec> = {}): WellSpec => ({ pk, northM, tubes: [{ n: 1, top, series: [[`GLD-${pk}`, "2020-01-01", "2026-12-01"]] }], ...more });
    const out = await askWells([
      // a shallower tube registered as its own well 4 m away
      at(1, 10, -1.45),
      at(2, 14, 2.7),
      // 6 m away: another spot
      at(3, 100, -1),
      at(4, 106, 3),
      // a deregistered neighbour does not count
      at(5, 200, -1),
      at(6, 200, 3, { removed: true }),
      // a neighbour of unknown depth, and one that is not in NAP
      at(7, 300, -1),
      at(8, 300, null),
      at(9, 400, -1),
      at(10, 400, 3, { reference: "MSL" }),
    ]);
    expect(Object.fromEntries(out.reeksen.map((r) => [r.gld, r.ondiepste]))).toEqual({ "GLD-1": false, "GLD-2": true, "GLD-3": true, "GLD-4": true, "GLD-5": true, "GLD-7": null, "GLD-8": null, "GLD-9": null, "GLD-10": null });
  });

  test("refuses a collection over 8 MB", async () => {
    const big = "x".repeat(8 * 1024 * 1024);
    const exit = await runTestExit(wellsNear({ punt: PUNT, straalM: 100, limit: 5 }), { route: areaRoute(collections([{ pk: 1, northM: 1, functie: big, tubes: [] }])) });
    expect(JSON.stringify(exit)).toContain("UpstreamError");
  });

  test("leaves out a deregistered well", async () => {
    const out = await askWells([{ pk: 1, northM: 10, removed: true, tubes: [{ n: 1, top: 0, series: [NEW] }] }]);
    expect(out).toMatchObject({ gevonden: 0, getoond: 0, reeksen: [] });
  });

  test.each(["gld", "tube", "gmw"] as const)("a next page of %s is an input error that says to shrink straalM", async (name) => {
    const exit = await runTestExit(wellsNear({ punt: PUNT, straalM: 3000, limit: 5 }), { route: areaRoute(collections([]), name) });
    expect(Exit.isFailure(exit)).toBe(true);
    expect(JSON.stringify(exit)).toContain("Make straalM smaller");
    expect(JSON.stringify(exit)).toContain("ToolInputError");
  });

  test("reads the recorded collections", async () => {
    const of = (name: string) => fixture<{ features: Feature[] }>(`${name}.json`).features;
    const gld = of("gld");
    const out = await ask(areaRoute({ gld, tube: of("tube"), gmw: of("gmw") }), { punt: { lat: 52.09, lon: 5.12 }, straalM: 3000 });
    expect(out.gevonden).toBe(gld.length);
    expect(out.reeksen.every((r) => r.gmw !== null && r.buis !== null && r.filterVanMNAP !== null)).toBe(true);
    expect(JSON.stringify(out)).not.toMatch(/00000001|00000002/);
  });

  test("names the shown series and wells that are under review", async () => {
    const out = await askWells([
      { pk: 1, northM: 10, seriesReview: ["GLD-nu"], tubes: [{ n: 1, top: 0, series: [NEW] }] },
      { pk: 2, northM: 20, wellReview: true, tubes: [{ n: 1, top: 0, series: [["GLD-put", "2020-01-01", "2026-12-01"]] }] },
      { pk: 3, northM: 30, tubes: [{ n: 1, top: 0, series: [["GLD-vrij", "2020-01-01", "2026-12-01"]] }] },
    ]);
    const note = out.opmerkingen?.find((n) => n.includes("under review"));
    expect(note).toContain("GLD-nu, GLD-put");
    expect(note).not.toContain("GLD-vrij");
  });

  test("says nothing about review without one", async () => {
    const out = await askWells([{ pk: 1, northM: 10, tubes: [{ n: 1, top: 0, series: [NEW] }] }]);
    expect(out.opmerkingen?.join(" ")).not.toContain("under review");
  });

  test("leaves opmerkingen out when there are none", async () => {
    const out = await askWells([]);
    expect(out).not.toHaveProperty("opmerkingen");
  });

  test("keeps the joined area for a day", async () => {
    const session = testSession({ route: areaRoute(collections([])) });
    await session.run(wellsNear({ punt: PUNT, straalM: 100, limit: 5 }));
    await session.run(wellsNear({ punt: PUNT, straalM: 100, limit: 5 }));
    expect(session.world.calls).toHaveLength(3);
    await session.dispose();
  });
});
