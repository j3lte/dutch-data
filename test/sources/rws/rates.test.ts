/**
 * perInwoners on rws_accident_count (src/sources/rws/rates.ts): BRON hits from a fake WFS, population from the fake
 * CBS (03759ned in the fixture: 2024–2026; PV26 = 2120 and PV29 = 1060 in 2024, GM0344 = 848 in 2024, 1696 in 2025).
 */
import { describe, expect, test } from "bun:test";
import { Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { ToolInputError } from "../../../src/core/errors.ts";
import { PROVINCIES } from "../../../src/lib/provinces.ts";
import { countAccidents } from "../../../src/sources/rws/accidents.ts";
import { PROVINCIE_CODES } from "../../../src/sources/rws/rates.ts";
import { fakeCbs } from "../../fixtures/cbs/fake.ts";
import { ALL_TABLES } from "../../fixtures/cbs/tables.ts";
import { json, type Route, runDriven, runDrivenExit, runTest, type TestServices, text, world } from "../../support/effect.ts";

const cbs = fakeCbs(ALL_TABLES);

function hits(n: number): Response {
  return text(`<?xml version="1.0"?><wfs:FeatureCollection xmlns:wfs="http://www.opengis.net/wfs/2.0" numberMatched="${n}" numberReturned="0"/>`, 200, "application/xml");
}

/** BRON hits by the CQL filter (`count`), PDOK gemeenten (`gemeenten`: name → code), the rest to the fake CBS. */
function route(count: (cql: string, typeName: string) => number, gemeenten: Record<string, string> = {}, cbsRoute: Route = cbs): Route {
  return (u, call) => {
    if (u.hostname === "geo.rijkswaterstaat.nl") return hits(count(u.searchParams.get("cql_filter") ?? "", u.searchParams.get("typeNames") ?? ""));
    if (u.hostname === "api.pdok.nl") return json({ response: { docs: Object.entries(gemeenten).map(([gemeentenaam, gemeentecode]) => ({ gemeentenaam, gemeentecode })) } });
    return cbsRoute(u, call);
  };
}

const PROV_COUNT: Record<string, number> = { "provincie = 'Utrecht'": 300, "provincie = 'Zeeland'": 200 };
/** 300 + 200 + 10 × 100 = 1500 per province; 10 without one. */
const byProvince = (cql: string) => (cql === "" ? 1510 : (PROV_COUNT[cql] ?? 100));

type Groep = { groep: string; aantal: number; inwoners: number | null; per100k: number | null };
type Out = { totaal?: number; aantal?: number; inwoners?: number | null; per100k?: number | null; groepen?: Groep[]; let?: string[]; fout?: string; bronInwoners?: string };

/** The BRON throttle (2/s) and retry backoff run on the TestClock: advance it until the call is done. */
function onClock<A, E>(e: Effect.Effect<A, E, TestServices>, route: Route): Promise<A> {
  return runTest(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(e);
      for (let i = 0; i < 120; i++) yield* TestClock.adjust("1 second");
      return yield* Fiber.join(fiber);
    }),
    { route, clock: "test" },
  );
}

function popCalls(): number {
  return world().calls.filter((c) => c.url.includes("03759ned") && c.url.includes("/Observations")).length;
}

describe("PROVINCIE_CODES", () => {
  test("BRON's 12 provinces onto PV20..PV31 (Friesland is PV21, Fryslân in CBS)", () => {
    expect(PROVINCIES.map((p) => PROVINCIE_CODES[p])).toEqual(Array.from({ length: 12 }, (_, i) => `PV${20 + i}`));
    expect(PROVINCIE_CODES.Friesland).toBe("PV21");
  });
});

describe("countAccidents perInwoners", () => {
  test("groepeerOp provincie: inwoners and per100k per province, sorted by per100k, one population request per level", async () => {
    const r = (await onClock(countAccidents({ jaar: 2024, groepeerOp: "provincie", perInwoners: true }), route(byProvince))) as Out;
    const g = r.groepen ?? [];
    expect(g.map((x) => x.groep).slice(0, 2)).toEqual(["Zeeland", "Utrecht"]);
    expect(g[0]).toEqual({ groep: "Zeeland", aantal: 200, inwoners: 1060, per100k: 18867.9 });
    expect(g[1]).toEqual({ groep: "Utrecht", aantal: 300, inwoners: 2120, per100k: 14150.9 });
    // no population in the fixture: null, after the known ones; "zonder waarde" has no region and comes last
    expect(g[2]?.per100k).toBeNull();
    expect(g.at(-1)).toEqual({ groep: "zonder waarde", aantal: 10, inwoners: null, per100k: null });
    expect(r.totaal).toBe(1510);
    // the national rate on the total (NL01 = 21 200 in 2024)
    expect(r.inwoners).toBe(21200);
    expect(r.per100k).toBe(7122.6);
    expect(r.bronInwoners).toContain("03759ned");
    // the PV level and NL01 (listed): one request per level, each cached for every later lookup
    expect(popCalls()).toBe(2);
    const filters = world().calls.filter((c) => c.url.includes("03759ned") && c.url.includes("/Observations")).map((c) => decodeURIComponent(new URL(c.url).searchParams.get("$filter") ?? ""));
    expect(filters.some((f) => f.includes("startswith(RegioS,'PV')"))).toBe(true);
    expect(filters.some((f) => f.includes("RegioS eq 'NL01'"))).toBe(true);
  });

  test("gemeente filter: the gemeente's CBS code from PDOK, inwoners of the accident year", async () => {
    const r = (await onClock(countAccidents({ jaar: 2024, gemeente: "Utrecht", perInwoners: true }), route(() => 424, { Utrecht: "0344" }))) as Out;
    expect(r.aantal).toBe(424);
    expect(r.inwoners).toBe(848);
    expect(r.per100k).toBe(50000);
    expect(r.let ?? []).toEqual([]);
  });

  test("a year without population (before 03759ned's years here): the nearest year, noted", async () => {
    const r = (await onClock(countAccidents({ jaar: 2022, jaarTot: 2024, gemeente: "Utrecht", groepeerOp: "jaar", perInwoners: true }), route(() => 100, { Utrecht: "0344" }))) as Out;
    expect(r.groepen?.map((g) => g.inwoners)).toEqual([848, 848, 848]);
    expect(r.groepen?.map((g) => g.groep)).toEqual(["2022", "2023", "2024"]);
    expect((r.let ?? []).join(" ")).toContain("2022→2024");
    // the rows carry the rate per year; a multi-year total over one population would read as a yearly rate
    expect(r.inwoners).toBeUndefined();
    expect(r.per100k).toBeUndefined();
  });

  test("a range without groepeerOp jaar: per100k over the whole range, by the mean of its years' populations", async () => {
    // 2023 has no population in the fixture: its nearest year (2024) stands in
    const r2 = (await onClock(countAccidents({ jaar: 2023, jaarTot: 2024, provincie: "Utrecht", perInwoners: true }), route(() => 212))) as Out;
    expect(r2.inwoners).toBe(2120);
    expect(r2.per100k).toBe(10000);
    expect((r2.let ?? []).join(" ")).toContain("whole range");
  });

  test("other groupings with a region filter: every group divided by the region's inwoners", async () => {
    const r = (await onClock(countAccidents({ jaar: 2024, provincie: "Utrecht", groepeerOp: "afloop", perInwoners: true }), route((cql) => (cql.includes("Dodelijk") ? 2 : cql.includes("Letsel") ? 40 : cql.includes("materiele") ? 170 : 212)))) as Out;
    expect(r.groepen?.map((g) => g.groep)).toEqual(["dodelijk", "letsel", "ums"]);
    expect(r.groepen?.[0]).toEqual({ groep: "dodelijk", aantal: 2, inwoners: 2120, per100k: 94.3 });
    expect(r.inwoners).toBe(2120);
    expect(r.per100k).toBe(10000);
  });

  test("no region (no gemeente or provincie filter, no groepeerOp provincie): refused before any request", async () => {
    for (const i of [{ jaar: 2024 }, { jaar: 2024, groepeerOp: "afloop" as const }, { jaar: 2024, wegbeheerder: "Rijk" }, { jaar: 2024, gemeente: "Utrecht", groepeerOp: "provincie" as const }]) {
      const exit = await runDrivenExit(countAccidents({ ...i, perInwoners: true }), { route: route(() => 1) });
      expect(Exit.isFailure(exit)).toBe(true);
      expect(world().calls).toHaveLength(0);
      const e = await runDriven(Effect.flip(countAccidents({ ...i, perInwoners: true })), { route: route(() => 1) });
      expect(e).toBeInstanceOf(ToolInputError);
      expect(world().calls).toHaveLength(0);
    }
  });

  /** 03759ned's RegioS description for one code (the herindelingen), the members of `gone` abolished; the rest to the fake CBS. */
  function withDescription(code: string, description: string, datum = "", ...gone: string[]): Route {
    const value = [{ Identifier: code, Description: description }, ...gone.map((c) => ({ Identifier: c, Description: `Opgeheven per ${datum}, overgegaan naar:\r\n` }))];
    return (u) => (u.pathname.endsWith("/RegioSCodes") && (u.searchParams.get("$filter") ?? "") === "startswith(Identifier,'GM')" ? json({ value }) : cbs(u));
  }

  test("a gemeente that absorbed another after 1 January of the accident year: the predecessors summed, noted", async () => {
    const desc = "Gemeentelijke herindeling per 24-03-2024, ontvangen van:\r\n- Amsterdam (GM0363),\r\n... x\r\n- Amersfoort (GM0307),\r\n... x\r\n";
    const r = (await onClock(countAccidents({ jaar: 2024, gemeente: "Amsterdam", perInwoners: true }), route(() => 233, { Amsterdam: "0363" }, withDescription("GM0363", desc, "24-03-2024", "GM0307")))) as Out;
    // 1696 (GM0363) + 636 (GM0307) in 2024
    expect(r.inwoners).toBe(2332);
    expect(r.per100k).toBe(9991.4);
    expect((r.let ?? []).join(" ")).toContain("GM0307");
  });

  test("a herindeling on 1 January of the accident year is already in that year's population", async () => {
    const desc = "Gemeentelijke herindeling per 01-01-2024, ontvangen van:\r\n- Amsterdam (GM0363),\r\n- Amersfoort (GM0307),\r\n";
    const r = (await onClock(countAccidents({ jaar: 2024, gemeente: "Amsterdam", perInwoners: true }), route(() => 233, { Amsterdam: "0363" }, withDescription("GM0363", desc, "01-01-2024", "GM0307")))) as Out;
    expect(r.inwoners).toBe(1696);
    expect(r.let ?? []).toEqual([]);
  });

  test("a gemeente formed after the accident year: the population of the gemeenten it was formed from", async () => {
    const desc = "Ontstaan per 01-01-2025, ontvangen van:\r\n- Amersfoort (GM0307),\r\n- 's-Gravenhage (GM0518),\r\n";
    const r = (await onClock(countAccidents({ jaar: 2024, gemeente: "Utrecht", perInwoners: true }), route(() => 100, { Utrecht: "0344" }, withDescription("GM0344", desc, "01-01-2025", "GM0307", "GM0518")))) as Out;
    // 636 + 1272 in 2024, not GM0344's own 848
    expect(r.inwoners).toBe(1908);
  });

  test("a slow CBS can't take the counts down: the population lookup gives up after 20 s with a fout", async () => {
    const hang: Route = () => new Promise<Response>(() => {});
    const r = (await onClock(countAccidents({ jaar: 2024, groepeerOp: "provincie", perInwoners: true }), route(byProvince, {}, hang))) as Out;
    expect(r.totaal).toBe(1510);
    expect(r.inwoners).toBeNull();
    expect(r.fout).toContain("20 s");
  });

  test("population unavailable: the counts still come back, inwoners null and a fout", async () => {
    const down: Route = () => text("down", 503);
    const r = (await onClock(countAccidents({ jaar: 2024, groepeerOp: "provincie", perInwoners: true }), route(byProvince, {}, down))) as Out;
    expect(r.totaal).toBe(1510);
    expect(r.groepen?.find((g) => g.groep === "Utrecht")).toEqual({ groep: "Utrecht", aantal: 300, inwoners: null, per100k: null });
    expect(r.fout).toContain("inwoners");
  });

  test("a gemeente PDOK doesn't know: no code, inwoners null with a note", async () => {
    const r = (await onClock(countAccidents({ jaar: 2024, gemeente: "Atlantis", perInwoners: true }), route(() => 0))) as Out;
    expect(r.inwoners).toBeNull();
    expect(r.per100k).toBeNull();
    expect((r.let ?? []).join(" ")).toContain("Atlantis");
  });
});

describe("countAccidents perInwoners: url", () => {
  test("the rate result carries the accidents dataset url", async () => {
    const r = (await onClock(countAccidents({ jaar: 2024, gemeente: "Utrecht", perInwoners: true }), route(() => 424, { Utrecht: "0344" }))) as { url?: string };
    expect(r.url).toBe("https://data.overheid.nl/dataset/53580-verkeersongevallen-nederland----ongevallen--rws-");
  });
});
