import { describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { TestClock } from "effect/testing";
import { groundwaterSeries } from "../../../src/sources/bodem/groundwater.ts";
import { runTest, runTestExit, testSession, text, world, type Route } from "../../support/effect.ts";
import { collections, csvOf, fixtureText, lookupRoute, NOW, recorded13726, type Reading, type WellSpec } from "./wells-helpers.ts";

type Query = Parameters<typeof groundwaterSeries>[0];

const ID = "GLD000000000001";
const SERIES: [string, string, string][] = [[ID, "2024-01-01", "2025-12-31"]];
const WELL: WellSpec = { pk: 1, northM: 10, maaiveld: 2, tubes: [{ n: 1, top: 0, bottom: -1, series: SERIES }] };

function routeFor(readings: readonly Reading[], wells: readonly WellSpec[] = [WELL]): Route {
  return lookupRoute(collections(wells), csvOf(readings));
}

function ask(route: Route, q: Partial<Query> = {}) {
  return runTest(groundwaterSeries({ gld: ID, per: "jaar", ...q }), { route });
}

/** `ask` on a fixed day: 2026-12-25. */
function askToday(route: Route, q: Partial<Query> = {}) {
  return runTest(Effect.andThen(TestClock.setTime(NOW), groundwaterSeries({ gld: ID, per: "jaar", ...q })), { route, clock: "test" });
}

function failure(route: Route, q: Partial<Query> = {}) {
  return runTestExit(groundwaterSeries({ gld: ID, per: "jaar", ...q }), { route }).then((exit) => {
    expect(Exit.isFailure(exit)).toBe(true);
    return JSON.stringify(exit);
  });
}

const at = (dag: string, v: number, more: Partial<Reading> = {}): Reading => ({ t: `${dag}T12:00:00+01:00`, b: v, ...more });
const TWO_YEARS = [at("2024-06-01", 0.5), at("2025-06-01", 1)];

describe("groundwaterSeries", () => {
  test("a series without values says whether BRO has measurement dates for it", async () => {
    const undated: WellSpec = { ...WELL, tubes: [{ n: 1, top: 0, bottom: -1, series: [[ID, null, null]] }] };
    const empty = await ask(lookupRoute(collections([undated]), "", ""));
    expect(empty.rijen).toEqual([]);
    expect(empty.opmerkingen[0]).toBe("BRO has no measurement dates and no usable values for this series, which usually means that it holds no measurements of it (yet).");
    expect(empty.opmerkingen.join(" ")).not.toContain("any it holds are");
    const dated = await ask(lookupRoute(collections([WELL]), "", ""));
    expect(dated.opmerkingen[0]).toBe("BRO gives no usable values for this series: any it holds are rejected, undecided or control measurements.");
    expect(dated.opmerkingen.join(" ")).not.toContain("no measurement dates");
  });

  test("gives metadata, the data's own period and rows per year with depth below ground", async () => {
    const out = await ask(routeFor(TWO_YEARS), { per: undefined });
    expect(out).toMatchObject({
      gld: ID,
      gmw: "GMW1",
      buis: 1,
      soortGegeven: "meting",
      filterVanMNAP: 0,
      filterTotMNAP: -1,
      filterVanMOnderMaaiveld: 2,
      filterTotMOnderMaaiveld: 3,
      maaiveldMNAP: 2,
      ondiepste: true,
      functie: "stand",
      kwaliteitsregime: "IMBRO",
      reeksVan: "2024-06-01",
      reeksTot: "2025-06-01",
      per: "jaar",
    });
    expect(out.rijen).toEqual([
      { periode: "2024", gemMNAP: 0.5, laagsteDagMNAP: 0.5, hoogsteDagMNAP: 0.5, dagen: 1, dagenVoorlopig: 0, maanden: 1, onvolledig: true, grenswaarde: null, gemCmOnderMaaiveld: 150 },
      { periode: "2025", gemMNAP: 1, laagsteDagMNAP: 1, hoogsteDagMNAP: 1, dagen: 1, dagenVoorlopig: 0, maanden: 1, onvolledig: true, grenswaarde: null, gemCmOnderMaaiveld: 100 },
    ]);
    const notes = out.opmerkingen.join(" ");
    expect(notes).toContain("control measurements are left out");
    expect(notes).toContain("complete periods");
    expect(notes).not.toContain("not checked");
    expect(notes).not.toContain("bound");
    expect(notes).not.toContain("stijghoogte");
    expect(notes).not.toContain("under review");
  });

  test("asks the CSV without rejected or undecided values, and then those values themselves", async () => {
    await ask(routeFor(TWO_YEARS));
    const csv = world().calls.map((c) => new URL(c.url)).filter((u) => u.hostname === "publiek.broservices.nl");
    expect(csv.map((u) => u.pathname)).toEqual(Array(2).fill(`/gm/gld/v1/seriesAsCsv/${ID}`));
    expect(csv.map((u) => u.search)).toEqual(["?asISO8601=JA&filterOnStatusQualityControl=goedgekeurd,nogNietBeoordeeld,onbekend", "?asISO8601=JA&filterOnStatusQualityControl=onbeslist,afgekeurd"]);
  });

  test.each([
    ["1967", { dagen: 2, gemMNAP: -0.03 }],
    ["1980", { dagen: 14, gemMNAP: 0.205, laagsteDagMNAP: 0.1 }],
  ])("an undecided value does not come back as provisional (GLD000000002796, %s)", async (year, row) => {
    const route = lookupRoute(collections([WELL]), fixtureText("series-onbeslist.csv"), fixtureText("series-onbeslist-uit.csv"));
    const out = await ask(route, { van: year, tot: year });
    expect(out.rijen).toHaveLength(1);
    expect(out.rijen[0]).toMatchObject(row);
  });

  test("a year with only undecided values has none", async () => {
    const route = lookupRoute(collections([WELL]), fixtureText("series-onbeslist.csv"), fixtureText("series-onbeslist-uit.csv"));
    expect((await ask(route, { van: "1972", tot: "1972" })).rijen).toEqual([]);
  });

  test.each([
    ["is missing", () => new Response("no", { status: 404 })],
    ["is something else", () => new Response("<html></html>", { status: 200 })],
  ])("fails when the list of rejected values %s", async (_, answer) => {
    const base = routeFor(TWO_YEARS);
    const error = await failure((u, c) => (u.searchParams.get("filterOnStatusQualityControl") === "onbeslist,afgekeurd" ? answer() : base(u, c)));
    expect(error).toContain("UpstreamError");
  });

  // BRO answers 200 with no bytes at all, not even the header, when a filter keeps no row
  test("a series with nothing rejected or undecided", async () => {
    const out = await ask(lookupRoute(collections([WELL]), csvOf(TWO_YEARS), ""));
    expect(out.rijen).toHaveLength(2);
  });

  test("a series with nothing but rejected and undecided values", async () => {
    const out = await ask(lookupRoute(collections([WELL]), "", csvOf([at("2024-06-01", 1)])));
    expect(out).toMatchObject({ reeksVan: null, rijen: [] });
    expect(out.opmerkingen.join(" ")).toContain("no usable values");
  });

  test("refuses a CSV whose later columns changed", async () => {
    const changed = csvOf(TWO_YEARS).replace("Onbekend Opmerking", "Iets anders");
    expect(await failure(lookupRoute(collections([WELL]), changed))).toContain("UpstreamError");
  });

  test("says that the quality status of onbekend values is unknown", async () => {
    const out = await ask(routeFor([at("2024-06-01", 0.5), { t: "2025-06-01T12:00:00+01:00", o: 1 }]));
    expect(out.rijen.map((r) => r.dagenOnbekend)).toEqual([0, 1]);
    expect(out.opmerkingen.join(" ")).toContain("quality status");
    const known = await ask(routeFor(TWO_YEARS));
    expect(known.rijen[0]).not.toHaveProperty("dagenOnbekend");
    expect(known.opmerkingen.join(" ")).not.toContain("quality status");
  });

  /** A second well `northM - 10` metres north of WELL, with a tube 1 m higher. */
  const neighbour = (more: Partial<WellSpec> = {}): WellSpec => ({ pk: 2, northM: 14, tubes: [{ n: 1, top: 1 }], ...more });

  test.each([
    ["a shallower tube of another well within 5 m", neighbour(), false],
    ["another well further than 5 m", neighbour({ northM: 16 }), true],
    ["a deregistered well", neighbour({ removed: true }), true],
    ["a deeper tube of another well", neighbour({ tubes: [{ n: 1, top: -5 }] }), true],
    ["a nearby tube of unknown depth", neighbour({ tubes: [{ n: 1, top: null }] }), null],
    ["a nearby well that is not in NAP", neighbour({ reference: "MSL" }), null],
  ])("ondiepste looks at the whole spot: %s", async (_, other, expected) => {
    const out = await ask(routeFor(TWO_YEARS, [WELL, other]));
    expect(out.ondiepste).toBe(expected);
    if (expected === false) expect(out.opmerkingen.join(" ")).toContain("shallower tube at this spot");
  });

  test("finds the spot with a small box, in as many requests", async () => {
    await ask(routeFor(TWO_YEARS));
    const gm = world().calls.map((c) => new URL(c.url)).filter((u) => u.hostname === "api.pdok.nl");
    expect(gm).toHaveLength(4);
    expect(gm.filter((u) => u.searchParams.has("bbox")).map((u) => u.pathname.split("/").at(-2))).toEqual(["gm_gmw_monitoringtube", "gm_gmw"]);
  });

  test("the depth decision rests on the whole series, not on the chosen period", async () => {
    const route = routeFor([at("2024-06-01", 0), at("2025-06-01", 8)]);
    for (const year of ["2024", "2025"]) {
      const out = await ask(route, { van: year, tot: year });
      expect(out.rijen[0]).not.toHaveProperty("gemCmOnderMaaiveld");
      expect(out.opmerkingen.join(" ")).toContain("3 m above");
    }
  });

  test("a mean below the screen gives no depth", async () => {
    const out = await ask(routeFor([at("2024-06-01", -1.01)]));
    expect(out.rijen[0]).not.toHaveProperty("gemCmOnderMaaiveld");
    expect(out.opmerkingen.join(" ")).toContain("below the screen, so the tube may be dry or its registration wrong");
    expect((await ask(routeFor([at("2024-06-01", -1)]))).rijen[0]).toHaveProperty("gemCmOnderMaaiveld", 300);
  });

  const MONTHLY = Array.from({ length: 12 }, (_, i) => at(`2025-${String(i + 1).padStart(2, "0")}-15`, 0.5));
  const MONTH_ENDS = [at("2025-01-17", 0.5), ...MONTHLY.slice(1, 11), at("2025-12-15", 0.5)];

  test("a year is complete with all months, inside van and tot, over and covered by the series", async () => {
    const out = await askToday(routeFor(MONTH_ENDS));
    expect(out.rijen[0]).toMatchObject({ maanden: 12, onvolledig: false });
    expect(out.opmerkingen.join(" ")).not.toContain("onvolledig");
    const cut = await askToday(routeFor(MONTH_ENDS), { van: "2025-01-02" });
    expect(cut.rijen[0]).toMatchObject({ onvolledig: true });
    expect(cut.opmerkingen.join(" ")).toContain("cut by van or tot");
  });

  test("the running month and year are not complete", async () => {
    const readings = Array.from({ length: 12 }, (_, i) => at(`2026-${String(i + 1).padStart(2, "0")}-01`, 0.5));
    const route = routeFor([at("2025-01-01", 0.5), ...readings]);
    expect((await askToday(route)).rijen[1]).toMatchObject({ periode: "2026", maanden: 12, onvolledig: true });
    const months = await askToday(route, { per: "maand", van: "2026-11" });
    expect(months.rijen.map((r) => r.onvolledig)).toEqual([false, true]);
  });

  test.each([
    ["well", { removed: true }, "well of series"],
  ])("says when the %s is deregistered", async (_, more, says) => {
    const out = await ask(routeFor(TWO_YEARS, [{ ...WELL, ...more }]));
    expect(out.opmerkingen.find((n) => n.includes("deregistered"))).toContain(says);
    expect((await ask(routeFor(TWO_YEARS))).opmerkingen.join(" ")).not.toContain("deregistered");
  });

  test("says when the series itself is deregistered", async () => {
    const c = collections([WELL]);
    (c.gld[0] as { properties: Record<string, unknown> }).properties.deregistration_time = "2025-01-01T00:00:00+01:00";
    const out = await ask(lookupRoute(c, csvOf(TWO_YEARS)));
    expect(out.opmerkingen.find((n) => n.includes("deregistered"))).toContain(`series ${ID}`);
  });

  test("reads the recorded series: a spike stays out of the day value, a lower tube gives no depth", async () => {
    const route = lookupRoute(recorded13726(), fixtureText("series-piek.csv"));
    const out = await ask(route, { gld: "gld000000013726", per: "dag", van: "2023-11-04", tot: "2023-11-04" });
    expect(out).toMatchObject({ gld: "GLD000000013726", gmw: "GMW000000005035", buis: 2, filterVanMNAP: 0.53, maaiveldMNAP: 5.57, filterVanMOnderMaaiveld: 5.04, ondiepste: false });
    expect(out.rijen).toEqual([{ periode: "2023-11-04", gemMNAP: 0.8, laagsteDagMNAP: 0.8, hoogsteDagMNAP: 0.8, dagen: 1, dagenVoorlopig: 1, grenswaarde: null }]);
    const notes = out.opmerkingen.join(" ");
    expect(notes).toContain("not checked");
    expect(notes).toContain("stijghoogte");
    expect(notes).toContain("shallower");
  });

  const HEAD = "The level is the head (stijghoogte) at the screen, not the water table";

  test.each([
    ["not the shallowest", [{ ...WELL, tubes: [...WELL.tubes, { n: 2, top: 1 }] }], 0.5, "shallower", HEAD],
    ["head far above the screen", [WELL], 3.01, "3 m above", HEAD],
    ["unknown whether shallowest", [{ ...WELL, tubes: [...WELL.tubes, { n: 2, top: null }] }], 0.5, "unknown whether", "may be a head (stijghoogte)"],
    ["no screen depth", [{ ...WELL, tubes: [{ n: 1, top: null, series: SERIES }] }], 0.5, "depth of the screen", "may be a head (stijghoogte)"],
    ["no ground level", [{ ...WELL, maaiveld: null }], 0.5, "no ground level", "No depth below ground is given because"],
  ] as const)("no depth below ground: %s", async (_, wells, level, reason, says) => {
    const out = await ask(routeFor([at("2024-06-01", level)], wells));
    expect(out.rijen[0]).not.toHaveProperty("gemCmOnderMaaiveld");
    const note = out.opmerkingen.find((n) => n.includes("No depth below ground") || n.includes("no depth below ground"));
    expect(note).toContain(reason);
    expect(note).toContain(says);
    // only a shallower tube or a high head show that this is not the water table
    if (says !== HEAD) expect(note).not.toContain("not the water table");
    if (reason === "no ground level") expect(note).not.toContain("stijghoogte");
  });

  test.each([
    ["series", { seriesReview: [ID] }, `series ${ID}`],
    ["well", { wellReview: true }, `well of series ${ID}`],
  ])("says when the %s is under review", async (_, review, says) => {
    const out = await ask(routeFor(TWO_YEARS, [{ ...WELL, ...review }]));
    expect(out.opmerkingen.find((n) => n.includes("under review"))).toContain(says);
  });

  test("a level exactly 3 m above the screen still gets a depth, above ground as a negative number", async () => {
    const out = await ask(routeFor([at("2024-06-01", 3)]));
    expect(out.rijen[0]).toMatchObject({ gemCmOnderMaaiveld: -100 });
  });

  test("answers levels without metadata when PDOK has no record of the series", async () => {
    const out = await ask(routeFor(TWO_YEARS, []));
    expect(out).toMatchObject({ gmw: null, buis: null, filterVanMNAP: null, maaiveldMNAP: null, ondiepste: null });
    expect(out.rijen).toHaveLength(2);
    expect(out.opmerkingen.join(" ")).toContain("PDOK");
  });

  test("cuts the period and says the series starts later", async () => {
    const out = await ask(routeFor(TWO_YEARS), { van: "2020", tot: "2024-12-31" });
    expect(out).toMatchObject({ van: "2020-01-01", tot: "2024-12-31", reeksVan: "2024-06-01" });
    expect(out.rijen.map((r) => r.periode)).toEqual(["2024"]);
    expect(out.opmerkingen.join(" ")).toContain("starts on 2024-06-01");
  });

  test("an empty period says what the series covers", async () => {
    const out = await ask(routeFor(TWO_YEARS), { van: "2030-01-01" });
    expect(out.rijen).toEqual([]);
    expect(out.opmerkingen.join(" ")).toMatch(/2024-06-01.*2025-06-01/);
    expect(out.opmerkingen.join(" ")).not.toContain("stijghoogte");
  });

  test("a series without a single value has no period", async () => {
    const out = await ask(routeFor([{ t: "2024-01-01T12:00:00+01:00", c: 1 }]));
    expect(out).toMatchObject({ reeksVan: null, reeksTot: null, rijen: [] });
    expect(out.opmerkingen.join(" ")).toContain("no usable values");
  });

  test("notes a bound", async () => {
    const out = await ask(routeFor([at("2024-06-01", 0.5, { bNote: "kleinerDanLimietwaarde" })]));
    expect(out.rijen[0]).toMatchObject({ grenswaarde: "beide" });
    expect(out.opmerkingen.join(" ")).toContain("bound");
  });

  test.each([
    ["dag", 366, "maand", (i: number) => new Date(Date.UTC(2000, 0, 1 + i)).toISOString().slice(0, 10)],
    ["maand", 600, "jaar", (i: number) => new Date(Date.UTC(1900, i, 1)).toISOString().slice(0, 10)],
  ] as const)("per %s gives at most %i rows", async (per, max, coarser, dayOf) => {
    const readings = Array.from({ length: max + 1 }, (_, i) => at(dayOf(i), 0.5));
    const ok = await ask(routeFor(readings.slice(0, max)), { per });
    expect(ok.rijen).toHaveLength(max);
    const error = await failure(routeFor(readings), { per });
    expect(error).toContain("ToolInputError");
    expect(error).toContain(`Use per=${coarser}`);
  });

  test.each([
    ["a bad id", { gld: "GMW000000000001" }],
    ["a bad date", { van: "2024-02-30" }],
    ["van after tot", { van: "2025", tot: "2024" }],
  ])("%s is an input error before any request", async (_, q) => {
    expect(await failure(routeFor(TWO_YEARS), q)).toContain("ToolInputError");
    expect(world().calls).toHaveLength(0);
  });

  test("an unknown series is an input error", async () => {
    const error = await failure(lookupRoute(collections([]), undefined));
    expect(error).toContain("ToolInputError");
    expect(error).toContain("no groundwater series GLD000000000001");
  });

  test("a page that is not the CSV is an upstream error", async () => {
    const route = lookupRoute(collections([WELL]), "<html>maintenance</html>");
    expect(await failure(route)).toContain("UpstreamError");
  });

  test("keeps the parsed days and the metadata for a day", async () => {
    const session = testSession({ route: routeFor(TWO_YEARS) });
    await session.run(groundwaterSeries({ gld: ID, per: "jaar" }));
    const after = session.world.calls.length;
    const out = await session.run(Effect.map(groundwaterSeries({ gld: ID, per: "maand" }), (r) => r.rijen.length));
    expect(out).toBe(2);
    expect(session.world.calls).toHaveLength(after);
    await session.dispose();
  });
});

describe("groundwaterSeries when a request fails", () => {
  const isPdok = (u: URL) => u.hostname === "api.pdok.nl";

  test("gives the levels without metadata when PDOK fails, and asks PDOK again next time", async () => {
    let down = true;
    const up = routeFor(TWO_YEARS);
    const session = testSession({ route: (u, call) => (down && isPdok(u) ? text("bad", 400) : up(u, call)) });
    try {
      const out = await session.run(groundwaterSeries({ gld: ID, per: "jaar" }));
      expect(out).toMatchObject({ gmw: null, buis: null, ondiepste: null, maaiveldMNAP: null });
      expect(out.rijen).toHaveLength(2);
      expect(out.rijen[0]).not.toHaveProperty("gemCmOnderMaaiveld");
      // a source that was not read is not named
      expect(out.bron.join(" ")).not.toContain("api.pdok.nl");
      const notes = out.opmerkingen.join(" ");
      expect(notes).toContain("could not be read");
      expect(notes).toContain("not known whether this level is the water table");
      expect(notes).not.toContain("no record");
      expect(notes).not.toContain("ground level");
      down = false;
      expect((await session.run(groundwaterSeries({ gld: ID, per: "jaar" }))).gmw).toBe("GMW1");
    } finally {
      await session.dispose();
    }
  });

  test("fails when the inverse filter is not found while the series is", async () => {
    const up = routeFor(TWO_YEARS);
    const exit = await failure((u, call) => (u.search.includes("onbeslist,afgekeurd") ? text("{}", 404) : up(u, call)));
    expect(exit).toContain("UpstreamError");
  });

  test("asks both CSVs at once", async () => {
    const up = routeFor(TWO_YEARS);
    let arrived = () => {};
    const second = new Promise<boolean>((r) => (arrived = () => r(true)));
    let together: boolean | undefined;
    await ask(async (u, call) => {
      if (u.search.includes("onbeslist,afgekeurd")) arrived();
      // one after the other never gets here with the second one asked: give up instead of hanging
      else if (u.hostname === "publiek.broservices.nl") together = await Promise.race([second, new Promise<boolean>((r) => setTimeout(r, 1000, false))]);
      return up(u, call);
    });
    expect(together).toBe(true);
  });
});
