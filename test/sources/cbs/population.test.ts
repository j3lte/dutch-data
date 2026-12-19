/**
 * Request planning of the population lookup (src/sources/cbs/population.ts) against the fake CBS: which years and
 * regions go into the 03759ned request, the gap fill, the level prefix, years outside the table (03759ned in the
 * fixture: 2024–2026), and the Kerncijfers year for wijken/buurten.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { populationOf, tableYears } from "../../../src/sources/cbs/population.ts";
import { fakeCbs } from "../../fixtures/cbs/fake.ts";
import { ALL_TABLES } from "../../fixtures/cbs/tables.ts";
import { testSession, type FetchCall, type TestSession } from "../../support/effect.ts";

let session: TestSession;

beforeEach(() => {
  session = testSession({ route: fakeCbs(ALL_TABLES) });
});
afterEach(() => session.dispose());

function popCalls(): FetchCall[] {
  return session.world.calls.filter((c) => c.url.includes("03759ned") && c.url.includes("/Observations"));
}

function filterOf(c: FetchCall | undefined): string {
  return decodeURIComponent(new URL(c?.url ?? "http://x").searchParams.get("$filter") ?? "");
}

describe("tableYears", () => {
  const avail = ["2012JJ00", "2020JJ00", "2024JJ00", "2026JJ00"];
  test.each<[string, number[], string[]]>([
    ["years in the table", [2020, 2024], ["2020JJ00", "2024JJ00"]],
    ["a year beyond the table: the newest", [2027], ["2026JJ00"]],
    ["a new year next to an old one: each its nearest", [2020, 2027], ["2020JJ00", "2026JJ00"]],
    ["a year between two: the nearest, ties to the earlier", [2022, 2025], ["2020JJ00", "2024JJ00"]],
    ["no time dimension (9999): the newest", [9999], ["2026JJ00"]],
    ["before the table: the oldest", [1990], ["2012JJ00"]],
    ["duplicates once", [2027, 2026], ["2026JJ00"]],
  ])("%s", (_n, years, want) => {
    expect(tableYears(years, avail)).toEqual(want);
  });
  test("an empty table gives nothing", () => {
    expect(tableYears([2025], [])).toEqual([]);
  });
});

describe("populationOf request planning", () => {
  test("a year beyond 03759ned next to an old one fetches both nearest years, one request each", async () => {
    const pop = await session.run(populationOf(["GM0363", "GM0344"], [2024, 2027]));
    expect(popCalls()).toHaveLength(2);
    expect(popCalls().map((c) => filterOf(c).match(/Perioden eq '(\w+)'/)?.[1]).sort()).toEqual(["2024JJ00", "2026JJ00"]);
    // 2026: weight 8 × 2 × 106 × 3
    expect(pop.get("GM0363", 2027)).toBe(5088);
    expect(pop.year("GM0363", 2027)).toBe(2026);
    expect(pop.get("GM0363", 2024)).toBe(1696);
  });
  test("a whole level by prefix: a year beyond the table still gets its nearest year", async () => {
    const pop = await session.run(populationOf(["GM0363"], [2020, 2027], "GM"));
    expect(popCalls()).toHaveLength(2);
    expect(popCalls().every((c) => filterOf(c).includes("startswith(RegioS,'GM')"))).toBe(true);
    expect(popCalls().map((c) => filterOf(c).match(/Perioden eq '(\w+)'/)?.[1]).sort()).toEqual(["2024JJ00", "2026JJ00"]);
    expect(pop.year("GM0363", 2027)).toBe(2026);
    expect(pop.year("GM0363", 2020)).toBe(2024);
  });
  test("no time dimension (9999): the newest year only, no gap fill", async () => {
    const pop = await session.run(populationOf(["GM0363"], [9999]));
    expect(popCalls()).toHaveLength(1);
    expect(filterOf(popCalls()[0])).toContain("Perioden eq '2026JJ00'");
    expect(pop.get("GM0363", 9999)).toBe(5088);
  });
  test("a code without a value in its year is filled from every year since 2012 (a second request)", async () => {
    const pop = await session.run(populationOf(["GM0344", "GM0001"], [2025]));
    // the asked year, then each other year since 2012 under the same level keys (the asked year is reused)
    const years = popCalls().map((c) => filterOf(c).match(/Perioden eq '(\w+)'/)?.[1]);
    expect(years.sort()).toEqual(["2024JJ00", "2025JJ00", "2026JJ00"]);
    expect(popCalls().every((c) => filterOf(c).includes("startswith(RegioS,'GM')"))).toBe(true);
    expect(pop.get("GM0001", 2025)).toBeNull();
  });
  test("a second lookup of the same regions and years comes from the cache", async () => {
    await session.run(populationOf(["GM0363"], [2025]));
    await session.run(populationOf(["GM0363"], [2025]));
    expect(popCalls()).toHaveLength(1);
  });
  test("wijken/buurten: the newest Kerncijfers, its year as the population year", async () => {
    const pop = await session.run(populationOf(["BU0363AB01"], [2023], "BU0363"));
    expect(pop.get("BU0363AB01", 2023)).toBe(9_000);
    expect(pop.year("BU0363AB01", 2023)).toBe(2026);
    const kwb = session.world.calls.filter((c) => c.url.includes("86358NED") && c.url.includes("/Observations"));
    expect(filterOf(kwb[0])).toContain("startswith(WijkenEnBuurten,'BU0363')");
  });
  test("the same gemeenten in another order make one upstream request", async () => {
    await session.run(populationOf(["GM0363", "GM0344"], [2025]));
    await session.run(populationOf(["GM0344", "GM0363"], [2025]));
    expect(popCalls()).toHaveLength(1);
  });
  test("a call for some gemeenten and one for others share the level fetch", async () => {
    const a = await session.run(populationOf(["GM0363", "GM0344"], [2025]));
    const b = await session.run(populationOf(["GM0307", "GM0518"], [2025]));
    expect(popCalls()).toHaveLength(1);
    expect(filterOf(popCalls()[0])).toContain("startswith(RegioS,'GM')");
    expect(a.get("GM0344", 2025)).toBe(1696);
    expect(b.get("GM0307", 2025)).not.toBeNull();
  });
  test("a call for listed gemeenten after the whole level reuses it, in any year order", async () => {
    await session.run(populationOf(["GM0363"], [2026, 2024], "GM"));
    await session.run(populationOf(["GM0344"], [2024, 2026]));
    expect(popCalls()).toHaveLength(2);
  });
  test("a 2024 call and a 2024+2026 call share the cached 2024", async () => {
    await session.run(populationOf(["GM0363"], [2024]));
    expect(popCalls()).toHaveLength(1);
    await session.run(populationOf(["GM0363"], [2024, 2026]));
    const years = popCalls().map((c) => filterOf(c).match(/Perioden eq '(\w+)'/)?.[1]);
    expect(years).toEqual(["2024JJ00", "2026JJ00"]);
  });
  test("gemeenten and a province: one fetch per level present", async () => {
    await session.run(populationOf(["GM0363", "PV26", "PV29"], [2025]));
    await session.run(populationOf(["PV29", "GM0344"], [2025]));
    const levels = popCalls().map((c) => /startswith\(RegioS,'(\w+)'\)/.exec(filterOf(c))?.[1]);
    expect(levels.sort()).toEqual(["GM", "PV"]);
  });
  test("wijken/buurten codes are sorted in the cache key: another order is one request", async () => {
    await session.run(populationOf(["BU0363AB01", "BU03440532"], [2023]));
    await session.run(populationOf(["BU03440532", "BU0363AB01"], [2023]));
    const kwb = session.world.calls.filter((c) => c.url.includes("86358NED") && c.url.includes("/Observations"));
    expect(kwb).toHaveLength(1);
  });
  test("the requests of different levels run concurrently", async () => {
    let inFlight = 0;
    let peak = 0;
    const cbs = fakeCbs(ALL_TABLES);
    const s = testSession({
      route: async (u) => {
        if (!u.pathname.includes("/03759ned/Observations")) return cbs(u);
        peak = Math.max(peak, ++inFlight);
        // a few turns of the event loop (no timer): a sequential caller never has a second request in flight
        for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
        inFlight--;
        return cbs(u);
      },
    });
    try {
      await s.run(populationOf(["GM0363", "PV26", "NL01"], [2025]));
      expect(peak).toBe(3);
    } finally {
      await s.dispose();
    }
  });
});
