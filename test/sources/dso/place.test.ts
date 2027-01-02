/** dso's place resolution: an address with its parcels, a point or a gemeente. Offline; fixtures are public buildings. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { ToolInputError } from "../../../src/core/errors.ts";
import { distanceToGeometry, inPoly, parseWkt, type Geometry } from "../../../src/lib/geo.ts";
import { wgs84ToRd } from "../../../src/lib/rd.ts";
import { resolvePlace, safePoint } from "../../../src/sources/dso/place.ts";
import { json, runTest, runTestExit, world, type Route } from "../../support/effect.ts";

type Doc = Record<string, unknown>;
const { adres, perceel } = JSON.parse(readFileSync(new URL("../../fixtures/dso/place-denbosch.json", import.meta.url), "utf8")) as { adres: Doc; perceel: Doc };
const OUTLINE = parseWkt(perceel.geometrie_rd as string) as Geometry;

function docs(...d: Doc[]): Response {
  return json({ response: { numFound: d.length, docs: d } });
}

/** The Locatieserver: the address, its parcels by id, or gemeenten by name. */
function server(address: Doc, parcels: Doc[] = [perceel], gemeenten: Doc[] = []): Route {
  return (u) => {
    const fq = u.searchParams.get("fq") ?? "";
    if (fq.startsWith("type:perceel")) return docs(...parcels);
    if (fq.startsWith("type:gemeente")) return docs(...gemeenten);
    return docs(address);
  };
}

/** A square parcel of `size` metres from (x, y). */
function square(x: number, y: number, size: number, width = size): string {
  return `POLYGON((${x} ${y},${x + size} ${y},${x + size} ${y + width},${x} ${y + width},${x} ${y}))`;
}

const ADDRESS = "Wolvenhoek 1, 's-Hertogenbosch";
const ONLY_POINT = "only the address point was checked: another plan or bestemming can apply elsewhere on the parcel";
const OFF_PARCEL = "the address point does not lie on its linked parcel";

function noPoint(...ids: string[]): string {
  return `no point checked on parcel ${ids.join(", ")} (no usable outline, or too narrow): another plan or bestemming can apply there`;
}

function apart(metres: number): string {
  return `the points on the parcel are up to ${metres} m apart: something smaller between them can be missed`;
}

/** An address whose parcels are these, one per id. */
function linked(...parcels: Doc[]): { address: Doc; parcels: Doc[] } {
  return { address: { ...adres, centroide_rd: "POINT(149300 410900)", gekoppeld_perceel: parcels.map((p) => p.identificatie) }, parcels };
}

function parcel(identificatie: string, geometrie_rd?: string): Doc {
  return { identificatie, kadastrale_grootte: 1, ...(geometrie_rd ? { geometrie_rd } : {}) };
}

async function inputFailure(locatie: string, route: Route): Promise<ToolInputError> {
  const exit = await runTestExit(resolvePlace(locatie), { route });
  if (exit._tag !== "Failure") throw new Error("expected a failure");
  const reason = exit.cause.reasons.find((r) => r._tag === "Fail");
  const error = reason?._tag === "Fail" ? reason.error : undefined;
  if (!(error instanceof ToolInputError)) throw new Error("expected a ToolInputError");
  return error;
}

describe("safePoint", () => {
  test.each<[[number, number], [number, number]]>([
    [[149000, 450000], [149000, 450000.001]],
    [[149000, 460000], [149000, 460000.001]],
    [[149000, 520000], [149000, 520000.001]],
    [[149000, 462500], [149000, 462500]],
    [[149000, 460000.001], [149000, 460000.001]],
    [[149000, 465000], [149000, 465000]],
    [[150000, 461234], [150000, 461234]],
    [[149173.64249, 410924.7104], [149173.642, 410924.71]],
    // rounding can land on the multiple
    [[149000, 459999.9999], [149000, 460000.001]],
  ])("%j", (input, want) => {
    expect(safePoint(input)).toEqual(want);
  });
});

describe("resolvePlace: an address", () => {
  test("the address, its parcel, a grid inside it and the address point", async () => {
    // the real point of this address lies on the parcel
    const r = await runTest(resolvePlace(ADDRESS), { route: server(adres) });
    expect(r).toMatchObject({
      naam: "Wolvenhoek 1, 5211HH 's-Hertogenbosch",
      soort: "adres",
      punt: [149173.642, 410924.71],
      percelen: [{ id: "HTG00-G-8576", grootteM2: 6771 }],
      gemeente: { code: "gm0796", naam: "'s-Hertogenbosch" },
      notities: [],
    });
    expect(r.benadering).toBeUndefined();
    const vlak = r.vlak ?? [];
    expect(vlak.length).toBeGreaterThan(300);
    expect(vlak.length).toBeLessThanOrEqual(401);
    expect(vlak.at(-1)).toEqual(r.punt);
    for (const [x, y] of vlak) expect(inPoly(x, y, OUTLINE)).toBe(true);
    const ring = { type: "LineString", coordinates: (OUTLINE.coordinates as number[][][])[0] };
    for (const [x, y] of vlak.slice(0, -1)) expect(distanceToGeometry(ring, x, y)).toBeGreaterThanOrEqual(1);
    expect(world().calls).toHaveLength(2);
    expect(new URL(world().calls[1]?.url ?? "").searchParams.get("fl")).toBe("identificatie,kadastrale_grootte,geometrie_rd");
    expect(world().calls[0]?.url).toContain("centroide_rd");
  });

  test("an address point off its parcel is noted and not sampled", async () => {
    const r = await runTest(resolvePlace(ADDRESS), { route: server({ ...adres, centroide_rd: "POINT(149300 410900)" }) });
    expect(r.punt).toEqual([149300, 410900]);
    expect(r.notities).toEqual([OFF_PARCEL]);
    for (const [x, y] of r.vlak ?? []) expect(inPoly(x, y, OUTLINE)).toBe(true);
  });

  test("a narrow parcel is sampled closer to its border", async () => {
    const narrow = { ...perceel, geometrie_rd: square(149100, 410900, 100, 1.8) };
    const r = await runTest(resolvePlace(ADDRESS), { route: server({ ...adres, centroide_rd: "POINT(149300 410900)" }, [narrow]) });
    expect(r.vlak?.length).toBeGreaterThanOrEqual(5);
    for (const [, y] of r.vlak ?? []) {
      expect(y).toBeGreaterThanOrEqual(410900.3);
      expect(y).toBeLessThanOrEqual(410901.5);
    }
  });

  test("a parcel too narrow to sample: the point only, and said so", async () => {
    const sliver = { ...perceel, geometrie_rd: square(149100, 410900, 100, 0.5) };
    const r = await runTest(resolvePlace(ADDRESS), { route: server({ ...adres, centroide_rd: "POINT(149150 410900.25)" }, [sliver]) });
    expect(r.vlak).toBeUndefined();
    expect(r.notities).toEqual([ONLY_POINT, noPoint("HTG00-G-8576")]);
    expect(r.percelen).toHaveLength(1);
  });

  test("a small parcel next to a large one is sampled too", async () => {
    const two = linked(parcel("P1", square(149000, 410800, 316)), parcel("P2", square(149600, 410900, 6)), parcel("P3", square(149700, 410900, 100, 1.8)));
    const r = await runTest(resolvePlace(ADDRESS), { route: server(two.address, two.parcels) });
    const vlak = r.vlak ?? [];
    expect(vlak.filter(([x]) => x >= 149600 && x <= 149606).length).toBeGreaterThanOrEqual(5);
    // the narrow one gets its own narrower margin
    expect(vlak.filter(([x]) => x >= 149700).length).toBeGreaterThanOrEqual(5);
    expect(vlak.length).toBeLessThanOrEqual(400);
    expect(r.rasterM).toBeGreaterThan(5);
    expect(r.notities).toEqual([apart(r.rasterM as number)]);
  });

  test("names the parcels that got no point", async () => {
    const some = linked(parcel("P1", square(149000, 410800, 20)), parcel("P2"), parcel("P3", "CURVEPOLYGON((1 2))"), parcel("P4", square(149700, 410900, 100, 0.5)));
    const r = await runTest(resolvePlace(ADDRESS), { route: server(some.address, some.parcels) });
    expect(r.notities).toEqual([OFF_PARCEL, noPoint("P2", "P3", "P4")]);
  });

  test("gives the step of the grid, and warns above 5 m", async () => {
    const small = await runTest(resolvePlace(ADDRESS), { route: server(adres) });
    expect(small.rasterM).toBeGreaterThan(1);
    expect(small.rasterM).toBeLessThanOrEqual(5);
    const big = linked(parcel("P1", square(149000, 410000, 1000)));
    const r = await runTest(resolvePlace(ADDRESS), { route: server(big.address, big.parcels) });
    // 400 cells would fit at 50 m: one point is kept for the address point, so the grid widens
    expect(r.rasterM).toBe(52.1);
    expect(r.notities).toEqual([apart(52.1)]);
    expect(r.vlak?.length).toBeLessThanOrEqual(400);
  });

  test("gives the widest step of the parcels, whichever comes last", async () => {
    const two = linked(parcel("P1", square(149000, 410000, 1000)), parcel("P2", square(149700, 410900, 20)));
    const r = await runTest(resolvePlace(ADDRESS), { route: server(two.address, two.parcels) });
    expect(r.rasterM).toBeGreaterThan(50);
  });

  test("shares the points between many small polygons", async () => {
    const many = linked(...Array.from({ length: 10 }, (_, i) => parcel(`P${i}`, square(149000 + i * 30, 410900, 20))));
    const r = await runTest(resolvePlace(ADDRESS), { route: server(many.address, many.parcels) });
    for (let i = 0; i < 10; i++) expect(r.vlak?.filter(([x]) => x >= 149000 + i * 30 && x <= 149020 + i * 30).length).toBeGreaterThanOrEqual(20);
    expect(r.vlak?.length).toBeLessThanOrEqual(400);
  });

  test("never gives a step of 0 m", async () => {
    const tiny = linked(parcel("P1", square(149000, 410800, 0.8)));
    const r = await runTest(resolvePlace(ADDRESS), { route: server(tiny.address, tiny.parcels) });
    expect(r.rasterM).toBe(0.1);
  });

  function partly(id: string): string {
    return `part of parcel ${id} has no point near (a narrow arm or a small separate piece): another plan or bestemming can apply there`;
  }

  test("samples each polygon of a parcel on its own", async () => {
    const wkt = "MULTIPOLYGON(((149000 410800,149310 410800,149310 411100,149000 411100,149000 410800)),((149600 410900,149603 410900,149603 410903,149600 410903,149600 410900)))";
    const two = linked(parcel("P1", wkt));
    const r = await runTest(resolvePlace(ADDRESS), { route: server(two.address, two.parcels) });
    expect(r.vlak?.filter(([x]) => x >= 149600).length).toBeGreaterThanOrEqual(5);
    expect(r.notities).toEqual([apart(r.rasterM as number)]);
  });

  test("says when a piece of a parcel got no point", async () => {
    // a yard with a path of 1.5 m wide and 200 m long, and a parcel with a second, hopelessly narrow polygon
    const yard = "POLYGON((149000 410800,149100 410800,149100 410900,149001.5 410900,149001.5 411100,149000 411100,149000 410800))";
    const two = "MULTIPOLYGON(((149200 410800,149220 410800,149220 410820,149200 410820,149200 410800)),((149600 410900,149700 410900,149700 410900.5,149600 410900.5,149600 410900)))";
    const some = linked(parcel("P1", yard), parcel("P2", two));
    const r = await runTest(resolvePlace(ADDRESS), { route: server(some.address, some.parcels) });
    expect(r.notities).toContain(partly("P1, P2"));
  });

  test("says how many parcels above the maximum of 10 were not checked", async () => {
    const many = linked(...Array.from({ length: 12 }, (_, i) => parcel(`P${i}`, square(149000 + i * 30, 410900, 20))));
    // the Locatieserver answers with the 10 that were asked
    const r = await runTest(resolvePlace(ADDRESS), { route: server(many.address, many.parcels.slice(0, 10)) });
    expect(r.notities).toEqual([OFF_PARCEL, "2 of 12 linked parcels not checked"]);
    expect(r.vlak?.length).toBeLessThanOrEqual(400);
  });

  test("marks a fuzzy address match", async () => {
    // nothing for the exact street + number query, the same address for the fuzzy one
    const route: Route = (u) => {
      const fq = u.searchParams.getAll("fq").join(" ");
      if (fq.includes("type:perceel")) return docs(perceel);
      return fq.includes("straatnaam") ? docs() : docs(adres);
    };
    const r = await runTest(resolvePlace(ADDRESS), { route });
    expect(r.benadering).toBe(true);
  });

  test("no point handed out has a y the upstream APIs choke on", async () => {
    // 10 m square around y = 460000: the grid has a row on it
    const parcel = { ...perceel, geometrie_rd: square(149100, 459995, 10) };
    const r = await runTest(resolvePlace(ADDRESS), { route: server({ ...adres, centroide_rd: "POINT(149105 460000)" }, [parcel]) });
    expect(r.punt).toEqual([149105, 460000.001]);
    expect(r.vlak?.length).toBeGreaterThan(5);
    for (const [, y] of r.vlak ?? []) expect(y % 10000).not.toBe(0);
  });

  test.each([
    ["no linked parcel", server({ ...adres, gekoppeld_perceel: [] }), 1],
    ["parcels the Locatieserver does not have", server(adres, []), 2],
  ])("%s: the address point only", async (_name, route, calls) => {
    const r = await runTest(resolvePlace(ADDRESS), { route });
    expect(r.vlak).toBeUndefined();
    expect(r.percelen).toEqual([]);
    expect(r.punt).toEqual([149173.642, 410924.71]);
    expect(r.notities).toEqual([ONLY_POINT]);
    expect(world().calls).toHaveLength(calls);
  });

  test("some linked parcels missing: the others are sampled, and said so", async () => {
    const two = { ...adres, gekoppeld_perceel: ["HTG00-G-8576", "HTG00-G-1"] };
    const r = await runTest(resolvePlace(ADDRESS), { route: server(two) });
    expect(r.vlak?.length).toBeGreaterThan(300);
    expect(r.notities).toEqual(["1 of 2 linked parcels not checked"]);
  });

  test("an address without a coordinate is an input error", async () => {
    const { centroide_rd, ...rest } = adres;
    const e = await inputFailure(ADDRESS, server(rest));
    expect(e.message).toBe("PDOK returned no coordinate for Wolvenhoek 1, 5211HH 's-Hertogenbosch");
  });
});

describe("resolvePlace: a point", () => {
  test("RD x,y: no request, no parcel", async () => {
    const r = await runTest(resolvePlace(" 149173.6424,460000 "), {});
    expect(r).toEqual({ naam: "149173.6424,460000", soort: "punt", punt: [149173.642, 460000.001], percelen: [], notities: [] });
    expect(world().calls).toHaveLength(0);
  });

  test("lat,lon becomes RD, and lon,lat is swapped with a note", async () => {
    const want = safePoint([wgs84ToRd(51.6889, 5.3037).x, wgs84ToRd(51.6889, 5.3037).y]);
    const r = await runTest(resolvePlace("51.6889,5.3037"), {});
    expect(r.punt).toEqual(want);
    const swapped = await runTest(resolvePlace("5.3037,51.6889"), {});
    expect(swapped.punt).toEqual(want);
    expect(swapped.notities).toEqual(["read as lon,lat and swapped to lat,lon"]);
  });

  test.each(["48.8566,2.3522", "400000,400000"])("%s lies outside the Netherlands", async (locatie) => {
    const e = await inputFailure(locatie, () => undefined);
    expect(e.message).toContain("outside the Netherlands");
    expect(e.hint).toContain("RD");
    expect(world().calls).toHaveLength(0);
  });
});

describe("resolvePlace: a gemeente", () => {
  const utrecht = { weergavenaam: "Gemeente Utrecht", gemeentenaam: "Utrecht", gemeentecode: "0344", centroide_rd: "POINT(133587 455921)" };

  test.each(["Utrecht", "gemeente Utrecht", " Gemeente utrecht "])("%s", async (locatie) => {
    const r = await runTest(resolvePlace(locatie), { route: server(adres, [], [utrecht]) });
    expect(r).toEqual({ naam: "Gemeente Utrecht", soort: "gemeente", punt: [133587, 455921], percelen: [], gemeente: { code: "gm0344", naam: "Utrecht" }, notities: [] });
    expect(world().calls).toHaveLength(1);
    expect(new URL(world().calls[0]?.url ?? "").searchParams.get("fq")?.toLowerCase()).toBe('type:gemeente and gemeentenaam:"utrecht"');
  });

  test("an alias is asked under its official name", async () => {
    const denHaag = { weergavenaam: "Gemeente 's-Gravenhage", gemeentenaam: "'s-Gravenhage", gemeentecode: "0518", centroide_rd: "POINT(80000 454000)" };
    const r = await runTest(resolvePlace("Den Haag"), { route: server(adres, [], [denHaag]) });
    expect(r.gemeente?.code).toBe("gm0518");
  });

  test.each([
    ["Sudwest-Fryslan", "Súdwest-Fryslân"],
    ["Bergen (NH.)", "Bergen (NH)"],
    ["Bergen (LI)", "Bergen (L)"],
    ["Bergen (L.)", "Bergen (LI)"],
  ])("%s is the official %s", async (typed, official) => {
    const doc = { ...utrecht, weergavenaam: `Gemeente ${official}`, gemeentenaam: official };
    const r = await runTest(resolvePlace(`gemeente ${typed}`), { route: server(adres, [], [doc]) });
    expect(r.naam).toBe(`Gemeente ${official}`);
  });

  test("a gemeente in Limburg is asked in both spellings", async () => {
    const doc = { ...utrecht, weergavenaam: "Gemeente Bergen (L)", gemeentenaam: "Bergen (L)" };
    await runTest(resolvePlace("gemeente Bergen (LI)"), { route: server(adres, [], [doc]) });
    expect(new URL(world().calls[0]?.url ?? "").searchParams.get("fq")).toBe('type:gemeente AND (gemeentenaam:"Bergen (LI)" OR gemeentenaam:"Bergen (L)")');
  });

  test("one gemeente under another name is not taken", async () => {
    const e = await inputFailure("Utrech", server(adres, [], [utrecht]));
    expect(e.hint).toContain("Utrecht");
  });

  test("two gemeenten with exactly that name are asked back", async () => {
    const two = ["0001", "0002"].map((gemeentecode) => ({ ...utrecht, gemeentenaam: "Bergen", weergavenaam: `Gemeente Bergen ${gemeentecode}`, gemeentecode }));
    const e = await inputFailure("gemeente Bergen", server(adres, [], two));
    expect(e.hint).toContain("Bergen, Bergen");
  });

  test("two gemeenten of the same name: an error that lists them", async () => {
    const bergen = ["(L.)", "(NH.)"].map((p) => ({ weergavenaam: `Gemeente Bergen ${p}`, gemeentenaam: `Bergen (${p.slice(1)}`, gemeentecode: "0001", centroide_rd: "POINT(1 2)" }));
    const e = await inputFailure("Bergen", server(adres, [], bergen));
    expect(e.hint).toContain("Bergen (L.)");
    expect(e.hint).toContain("Bergen (NH.)");
  });

  test.each([
    ["Lange Voorhout", 1],
    ["Lombok Utrecht", 1],
    ["3511AB", 0],
    ["Binnenstad", 1],
  ])("%s asks for an address with number or a coordinate", async (locatie, calls) => {
    const e = await inputFailure(locatie, server(adres));
    expect(e.hint).toContain("street + number");
    expect(e.hint).toContain("coordinate");
    expect(world().calls.length).toBeLessThanOrEqual(calls);
  });
});
