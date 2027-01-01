/** The index of the FRD dossiers: how it is built by scripts/bodem-frd.ts and how it is searched. */
import { describe, expect, test } from "bun:test";
import { buildSeed, frdId, isStale, missingIds, readDossier } from "../../../scripts/bodem-frd.ts";
import { dossiersFrom, type FrdSeed, type SeedRow } from "../../../src/sources/bodem/frd-index.ts";
import { wellFacts } from "../../../src/sources/bodem/wells.ts";
import seedJson from "../../../src/sources/bodem/frd-seed.json" with { type: "json" };
import { fixture } from "./helpers.ts";

const DAY_MS = 86_400_000;
const empty = readDossier(fixture("frd-empty.xml"));
const filled = readDossier(fixture("frd.xml"));

function well(referentie: string | null, maaiveld: number | null) {
  return { lat: 53.29, lon: 5.04, referentie, maaiveld, verwijderd: false };
}

/** What PDOK gave for the wells of four dossiers: a record with nothing but its id and the day it was deregistered. */
const DEREGISTERED = { lat: null, lon: null, referentie: null, maaiveld: null, verwijderd: true };

describe("wellFacts", () => {
  const feature = (properties: Record<string, unknown>) => ({ properties, geometry: { coordinates: [5.04, 53.29] } });

  test("the position, ground level and reference point of a well", () => {
    expect(wellFacts(feature({ local_vertical_reference_point: "NAP", ground_level_position: 3.6 }))).toEqual(well("NAP", 3.6));
    expect(wellFacts(feature({ local_vertical_reference_point: "LAT", ground_level_position: null }))).toEqual(well("LAT", null));
    expect(wellFacts(feature({}))).toEqual(well(null, null));
  });

  test("a record without a position, deregistered or not", () => {
    expect(wellFacts({ properties: { deregistration_time: "2025-09-30T16:54:29+02:00" }, geometry: null })).toEqual(DEREGISTERED);
    expect(wellFacts({ properties: {}, geometry: null })).toEqual({ ...DEREGISTERED, verwijderd: false });
  });
});

describe("readDossier", () => {
  test("a dossier with its owner, nothing for an unknown id, an error for anything else", () => {
    expect(filled?.owner).toBe("05069581");
    expect(filled?.frd.frd).toBe("FRD000000000002");
    expect(readDossier(fixture("frd-unknown.xml"))).toBeUndefined();
    expect(() => readDossier("<html>down</html>")).toThrow("no FRD");
  });
});

describe("the generator", () => {
  test("ids have twelve digits", () => expect(frdId(122)).toBe("FRD000000000122"));

  // ids are not handed out in order, so a refresh asks every id again
  test.each([
    [6 * DAY_MS, false],
    [7 * DAY_MS, true],
  ])("an answer of %p ms old is asked again: %p", (age, stale) => expect(isStale(age)).toBe(stale));

  test("a row holds the period, the measured heights and what the well gives", () => {
    const seed = buildSeed({ today: "2027-01-01", dossiers: [empty!, filled!], wells: new Map([["GMW000000106285", well("NAP", 3.6)], ["GMW000000064447", well(null, null)]]) });
    expect(seed).toEqual({
      gecontroleerd: "2027-01-01",
      bronhouders: ["05069581"],
      zonderPlaats: [],
      uitRegistratie: [],
      dossiers: [
        ["FRD000000000002", "GMW000000106285", 5, 53.29, 5.04, "2000-06-15", "2026-01-26", 5, -16.81, -64.81, 3.6, "NAP"],
        ["FRD000000000059", "GMW000000064447", 8, 53.29, 5.04, null, null, 0, null, null, null, null],
      ],
    });
  });

  test("a dossier without a place and a deregistered one get no row", () => {
    const gone = { ...filled!, frd: { ...filled!.frd, frd: "FRD000000000003", uitRegistratie: true } };
    const seed = buildSeed({ today: "2027-01-01", dossiers: [gone, filled!], wells: new Map() });
    expect(seed).toMatchObject({ zonderPlaats: [["FRD000000000002", 5, "geenGegevens"]], uitRegistratie: ["FRD000000000003"], dossiers: [] });
  });

  test.each([
    [DEREGISTERED, "verwijderd"],
    [{ ...DEREGISTERED, verwijderd: false }, "zonderPositie"],
  ])("why a dossier has no place: %o", (facts, reden) => {
    const seed = buildSeed({ today: "2027-01-01", dossiers: [filled!], wells: new Map([["GMW000000106285", facts]]) });
    expect(seed).toMatchObject({ zonderPlaats: [["FRD000000000002", 5, reden]], dossiers: [] });
  });

  test("the ids that only one side holds, per owner", () => {
    const owners = (ids: string[]) => new Map([["05069581", ids]]);
    expect(missingIds([filled!], owners(["FRD000000000002"]))).toEqual([]);
    expect(missingIds([filled!], owners(["FRD000000000009"]))).toEqual(["05069581: FRD000000000009 listed by BRO, not scanned", "05069581: FRD000000000002 scanned, not listed by BRO"]);
  });
});

describe("the committed index", () => {
  const seed = seedJson as unknown as FrdSeed;

  test("106 dossiers of 2 owners, 37 with measurements, every one with a place", () => {
    expect(seed.bronhouders).toHaveLength(2);
    expect(seed.dossiers.length + seed.zonderPlaats.length).toBe(106);
    expect(seed.dossiers.filter((d) => d[7] > 0)).toHaveLength(37);
    expect(seed.zonderPlaats.map(([, metingen, reden]) => [metingen, reden])).toEqual(Array.from({ length: 4 }, () => [0, "verwijderd"]));
  });
});

describe("dossiersFrom", () => {
  const row = (frd: string, north: number, metingen: number): SeedRow => [frd, "GMW000000000001", 1, 52 + north / 111_195, 5, null, null, metingen, null, null, null, null];
  const seed: FrdSeed = { gecontroleerd: "2027-01-01", bronhouders: [], zonderPlaats: [], uitRegistratie: [], dossiers: [row("FRD-leeg", 10, 0), row("FRD-ver", 900, 2), row("FRD-dicht", 100, 1)] };

  test("those with measurements first, then nearest", () => {
    expect(dossiersFrom(seed, { lat: 52, lon: 5 }).map((d) => [d.frd, d.afstandM])).toEqual([
      ["FRD-dicht", 100],
      ["FRD-ver", 900],
      ["FRD-leeg", 10],
    ]);
  });
});
