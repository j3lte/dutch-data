/** bodem_resistivity: one dossier, the dossiers near a place, and their mark in bodem_nearby soort=put. */
import { describe, expect, test } from "bun:test";
import { Clock, Effect } from "effect";
import { TestClock } from "effect/testing";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { FrdIndex, type FrdSeed, type SeedRow } from "../../../src/sources/bodem/frd-index.ts";
import { nearbyInvestigations, type PutResult } from "../../../src/sources/bodem/nearby.ts";
import { resistivity, type DossierAnswer, type NearAnswer, type ResistivityInput } from "../../../src/sources/bodem/resistivity.ts";
import type { Bodem } from "../../../src/sources/bodem/types.ts";
import type { Cache } from "../../../src/core/cache/cache.ts";
import type { Upstream } from "../../../src/core/http/upstream.ts";
import { drive, json, runTest, world, type Route } from "../../support/effect.ts";
import { calculated, dossier, geo } from "./frd-helpers.ts";
import { fixture, xml } from "./helpers.ts";

const PUNT = { lat: 52, lon: 5 };
const HERE = "52,5";

interface Spec {
  /** XML per FRD id; other ids do not exist. */
  objects?: Record<string, string>;
  /** PDOK properties of the well; null for a well PDOK lacks; "down" for an outage; "hangs" for no answer at all. */
  well?: Record<string, unknown> | null | "down" | "hangs";
  /** A record of the well without a position. */
  unplaced?: boolean;
  ids?: Record<string, string[]> | "down" | "hangs";
}

const NAP = { local_vertical_reference_point: "NAP", ground_level_position: 2 };

function objectAnswer(objects: Record<string, string>, id: string): Response {
  const found = objects[id];
  return found === undefined ? xml(fixture("frd-unknown.xml"), 400) : xml(found);
}

const NO_ANSWER = new Promise<Response>(() => {});

function wellAnswer(well: Spec["well"], unplaced = false): Response | Promise<Response> {
  if (well === "down") return json({}, 500);
  if (well === "hangs") return NO_ANSWER;
  const features = well === null ? [] : [{ properties: well, geometry: unplaced ? null : { type: "Point", coordinates: [PUNT.lon, PUNT.lat] } }];
  return json({ type: "FeatureCollection", features, links: [] });
}

function route({ objects = {}, well = NAP, unplaced = false, ids = {} }: Spec = {}): Route {
  return (u) => {
    if (u.hostname === "api.pdok.nl") return u.pathname.endsWith("/gm_gmw/items") && u.searchParams.has("bro_id") ? wellAnswer(well, unplaced) : wellAnswer(null);
    if (u.pathname.endsWith("/bro-ids") && ids === "hangs") return NO_ANSWER;
    if (u.pathname.endsWith("/bro-ids")) return ids === "down" ? json({}, 500) : json({ broIds: (ids as Record<string, string[]>)[u.searchParams.get("bronhouder") ?? ""] ?? [] });
    return objectAnswer(objects, u.pathname.split("/").at(-1) ?? "");
  };
}

const EMPTY_SEED: FrdSeed = { gecontroleerd: "2027-01-01", bronhouders: [], zonderPlaats: [], uitRegistratie: [], dossiers: [] };

function run<A, E>(effect: Effect.Effect<A, E, Cache | Upstream>, spec: Spec = {}, seed: FrdSeed = EMPTY_SEED) {
  // no real backoff between the retries of a source that is down
  const fast = Effect.provideService(effect, UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 });
  return runTest(Effect.provideService(fast, FrdIndex, seed), { route: route(spec) });
}

/** The answer and the virtual milliseconds it took. */
function timed<A, E>(effect: Effect.Effect<A, E, Cache | Upstream>, spec: Spec, seed: FrdSeed = EMPTY_SEED) {
  const measured = Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis;
    const value = yield* effect;
    return { value, ms: (yield* Clock.currentTimeMillis) - start };
  });
  return runTest(drive(Effect.provideService(measured, FrdIndex, seed)), { route: route(spec), clock: "test" });
}

const call = (input: ResistivityInput) => resistivity(input) as Bodem<DossierAnswer>;
const nearCall = (input: ResistivityInput) => resistivity(input) as Bodem<NearAnswer>;
const flip = <A, E, R>(e: Effect.Effect<A, E, R>) => Effect.flip(e);
const notes = (r: { opmerkingen?: string[] }) => (r.opmerkingen ?? []).join("\n");

const FRD2 = "FRD000000000002";
const ID = "FRD000000000900";
const two = { objects: { [FRD2]: fixture("frd.xml") } };
const one = (...measurements: string[]) => ({ objects: { [ID]: dossier(measurements.join("")) } });
const values = (date: string, ...records: string[]) => geo(date, calculated(records.join(" ")));

describe("the two modes", () => {
  test.each([
    [{ frd: FRD2, locatie: HERE }, "not both"],
    [{}, "frd or locatie"],
    [{ frd: FRD2, straalM: 100 }, "straalM does not apply"],
    [{ frd: FRD2, limit: 5 }, "limit does not apply"],
    [{ locatie: HERE, van: "2020" }, "van does not apply"],
    [{ locatie: HERE, tot: "2020" }, "tot does not apply"],
    [{ locatie: HERE, metingen: "alle" as const }, "metingen does not apply"],
    [{ frd: "GMW000000106285" }, "not an FRD id"],
    [{ frd: FRD2, van: "2022", tot: "2020" }, "after"],
  ])("%o is refused before any request", async (input, message) => {
    const e = await run(flip(resistivity(input)), two);
    expect([e._tag, e.message]).toEqual(["ToolInputError", expect.stringContaining(message)]);
    expect(world().calls).toHaveLength(0);
  });

  test("frd alone and locatie alone answer", async () => {
    expect((await run(call({ frd: ` ${FRD2.toLowerCase()} ` }), two)).frd).toBe(FRD2);
    expect((await run(nearCall({ locatie: HERE }))).straalM).toBe(5000);
  });
});

describe("one dossier", () => {
  test("the profile of the dossier of the issue, with the well and the ground level", async () => {
    const r = await run(call({ frd: FRD2 }), two);
    expect(r).toMatchObject({
      soortGegeven: "meting",
      frd: FRD2,
      gmw: "GMW000000106285",
      buis: 5,
      lat: 52,
      lon: 5,
      maaiveldHoogteM: 2,
      referentie: "NAP",
      methode: "geoohmkabelBepaling",
      kwaliteitsregime: "IMBRO",
      eersteMeting: "2000-06-15",
      laatsteMeting: "2026-01-26",
      aantalMetingen: 5,
      datum: "2026-01-26",
      bron: `https://publiek.broservices.nl/gm/frd/v1/objects/${FRD2}`,
    });
    const top = r.diepten[0];
    expect(top).toMatchObject({ hoogteM: -16.81, mOnderMaaiveld: 18.81 });
    expect(Object.keys(top as object)).toEqual(["hoogteM", "mOnderMaaiveld", "ohmm", "mSm", "datum", "status", "markering", "bruikbaar", "mediaanEerste5Ohmm", "jarenEerste5", "mediaanLaatste5Ohmm", "jarenLaatste5"]);
    expect(r).not.toHaveProperty("reeks");
    expect(notes(r)).toContain("resistance, not conductivity");
    expect(notes(r)).toContain("not the EC of the groundwater");
  });

  test("each dossier has its own place in the cache", async () => {
    const other = dossier(values("2020-01-01", "-5.00,10,goedgekeurd"));
    const r = await run(Effect.andThen(call({ frd: FRD2 }), call({ frd: ID })), { objects: { ...two.objects, [ID]: other } });
    expect([r.frd, r.gmw]).toEqual([ID, "GMW000000000009"]);
  });

  test("tot counts the day itself", async () => {
    const r = await run(call({ frd: ID, tot: "2001-01-01" }), one(values("2000-01-01", "-5.00,1,goedgekeurd"), values("2001-01-01", "-5.00,2,goedgekeurd"), values("2001-01-02", "-5.00,3,goedgekeurd")));
    expect([r.datum, r.diepten[0]?.ohmm]).toEqual(["2001-01-01", 2]);
  });

  test("datum is the latest of all rows, not that of the deepest", async () => {
    const r = await run(call({ frd: ID }), one(values("2010-01-01", "-6.00,41,goedgekeurd"), values("2020-01-01", "-5.00,50,goedgekeurd")));
    expect(r.datum).toBe("2020-01-01");
  });

  test("the latest usable value can differ in date, and a newer value that was left out is said", async () => {
    const r = await run(call({ frd: ID }), one(values("2010-01-01", "-5.00,50,goedgekeurd"), values("2020-01-01", "-5.00,0,goedgekeurd", "-6.00,41,goedgekeurd")));
    expect(notes(r)).toContain("The latest usable value is not from the same date at every depth");
    expect(notes(r)).toContain("A newer value than the one shown was left out at hoogteM -5:");
    expect(notes(r)).not.toContain("Not all depths were last measured");
  });

  test("no such note when nothing newer was left out", async () => {
    const r = await run(call({ frd: ID }), one(values("2010-01-01", "-5.00,0,goedgekeurd"), values("2020-01-01", "-5.00,50,goedgekeurd")));
    expect(notes(r)).not.toContain("newer value");
  });

  // FRD000000000007, cut to its first and last measurements: 44.7 to 3.9 ohmm at -33.75 without a mark on the latest value
  test("a trend of more than 3 times is warned about, with its depths", async () => {
    const r = await run(call({ frd: "FRD000000000007" }), { objects: { FRD000000000007: fixture("frd-000007.xml") } });
    expect(r.diepten.find((d) => d.hoogteM === -33.75)).toMatchObject({ markering: null, mediaanEerste5Ohmm: 44.7, mediaanLaatste5Ohmm: 3.9 });
    const note = r.opmerkingen?.find((n) => n.startsWith("The medians"));
    expect(note).toContain("at hoogteM -18.75, -23.75, -28.75, -33.75, -38.75:");
    for (const part of ["fault of the cable or of the measurement, or a real change", "BRO approved", "metingen=alle", "before calling it salinisation"]) expect(note).toContain(part);
  });

  test.each([
    [30, 10, false],
    [31, 10, true],
    [10, 31, true],
  ])("a trend from %p to %p ohmm is warned about: %p", async (first, last, warned) => {
    const measurements = Array.from({ length: 10 }, (_, i) => values(`${2000 + i}-01-01`, `-5.00,${i < 5 ? first : last},goedgekeurd`));
    const r = await run(call({ frd: ID }), one(...measurements));
    expect(notes(r).includes("The medians")).toBe(warned);
  });

  test.each([
    ["a deregistered well", { deregistration_time: "2025-09-30T16:54:29+02:00" }, "PDOK has a record of well GMW000000106285 without a position (the well is deregistered)"],
    ["a well without a position", {}, "PDOK has a record of well GMW000000106285 without a position"],
    ["a well with a reference point but no position", NAP, "PDOK has a record of well GMW000000106285 without a position"],
  ])("%s", async (_, well, note) => {
    const r = await run(call({ frd: FRD2 }), { ...two, well, unplaced: true });
    expect([r.lat, r.lon]).toEqual([null, null]);
    expect(notes(r)).toContain(note);
    expect(notes(r)).not.toContain("no record");
  });

  test.each([
    ["a hanging PDOK", { well: "hangs" as const }],
  ])("%s holds the dossier for two tries of 5 s", async (_, spec) => {
    const { value, ms } = await timed(call({ frd: FRD2 }), { ...two, ...spec });
    expect(value.referentie).toBe("onbekend");
    expect(ms).toBeGreaterThanOrEqual(10_000);
    expect(ms).toBeLessThan(12_000);
  });

  // five failures in a row cut a breaker off: those of an optional check must not close the routes the answer needs
  const five = Array.from({ length: 5 }, (_, i) => `FRD00000000090${i}`);
  const fiveObjects = Object.fromEntries(five.map((id, i) => [id, dossier(values("2020-01-01", "-5.00,10,goedgekeurd")).replaceAll(ID, id).replaceAll("GMW000000000009", `GMW00000000001${i}`)]));

  test("a hanging PDOK well record does not cut off the wells of PDOK", async () => {
    const puts = nearbyInvestigations({ locatie: HERE, soort: "put", straalM: 100, limit: 5 }) as Bodem<PutResult>;
    const all = Effect.andThen(
      Effect.forEach(five, (frd) => call({ frd })),
      Effect.map(puts, (put) => put.gevonden),
    );
    const { value } = await timed(all, { objects: fiveObjects, well: "hangs" });
    expect(world().calls.filter((c) => c.url.includes("bro_id=GMW")).length).toBeGreaterThanOrEqual(5);
    expect(value).toBe(0);
  });

  test("a hanging check for new dossiers does not cut off the wells of PDOK", async () => {
    const puts = nearbyInvestigations({ locatie: HERE, soort: "put", straalM: 100, limit: 5 }) as Bodem<PutResult>;
    const all = Effect.andThen(
      Effect.forEach(five, () => nearCall({ locatie: HERE })),
      Effect.map(puts, (put) => put.gevonden),
    );
    const { value } = await timed(all, { ids: "hangs" }, owners([]));
    expect(world().calls.filter((c) => c.url.includes("/bro-ids")).length).toBeGreaterThanOrEqual(5);
    expect(value).toBe(0);
  });

  test("a hanging PDOK well record does not cut off reading a dossier from BRO", async () => {
    // at once: a dossier read in between would end a row of failures on a shared key
    const all = Effect.andThen(
      Effect.forEach(five, (frd) => call({ frd }), { concurrency: "unbounded" }),
      call({ frd: FRD2 }),
    );
    const { value } = await timed(all, { objects: { ...fiveObjects, ...two.objects }, well: "hangs" });
    expect(value.frd).toBe(FRD2);
  });

  test("a hanging check for new dossiers does not cut off the record of the well", async () => {
    const all = Effect.andThen(
      Effect.forEach(Array.from({ length: 5 }), () => nearCall({ locatie: HERE })),
      call({ frd: FRD2 }),
    );
    const { value } = await timed(all, { ...two, ids: "hangs" }, owners([]));
    expect(value.referentie).toBe("NAP");
  });

  test("the dossier is asked once a day", async () => {
    await run(Effect.andThen(call({ frd: FRD2 }), call({ frd: FRD2, metingen: "alle" })), two);
    expect(world().calls).toHaveLength(2);
  });

  test("an unknown id is the caller's error and is asked again next time", async () => {
    const e = await run(flip(Effect.andThen(Effect.ignore(call({ frd: ID })), call({ frd: ID }))));
    expect([e._tag, e.message]).toEqual(["ToolInputError", expect.stringContaining(ID)]);
    expect(world().calls).toHaveLength(2);
  });

  test("an answer that cannot be read is a failure of the source", async () => {
    const e = await run(flip(call({ frd: ID })), one(geo("2020-01-01", calculated("-5.00,10", 1))));
    expect([e._tag, e.message]).toEqual(["UpstreamError", expect.stringContaining("could not be read")]);
  });

  test.each([
    ["PDOK is down", "down" as const, "onbekend", "PDOK could not be read"],
    ["PDOK lacks the well", null, "onbekend", "PDOK has no record"],
    ["PDOK gives no reference point", { ground_level_position: 2 }, "onbekend", "no reference point"],
    ["the well is not in NAP", { local_vertical_reference_point: "LAT", ground_level_position: null }, "LAT", "against LAT"],
  ])("%s", async (_, well, referentie, note) => {
    const r = await run(call({ frd: FRD2 }), { ...two, well });
    expect([r.referentie, r.maaiveldHoogteM, r.diepten[0]?.hoogteM, r.diepten[0]?.mOnderMaaiveld]).toEqual([referentie, null, -16.81, null]);
    expect(notes(r)).toContain(note);
    if (referentie === "onbekend") expect(notes(r)).not.toContain("m NAP");
  });

  test("a ground level against another reference point still gives the depth", async () => {
    const r = await run(call({ frd: FRD2 }), { ...two, well: { local_vertical_reference_point: "LAT", ground_level_position: 1 } });
    expect(r.diepten[0]?.mOnderMaaiveld).toBe(17.81);
  });

  test("metingen=alle: one row per measurement, and what is left out", async () => {
    const r = await run(call({ frd: ID, metingen: "alle" }), one(values("2020-01-01", "-5.00,10,goedgekeurd", "-6.00,0,goedgekeurd"), values("2020-01-01", "-5.00,11,afgekeurd")));
    expect(r.reeks).toEqual([
      { datum: "2020-01-01", "-5.00": 10, "-6.00": null },
      { datum: "2020-01-01", "-5.00": null, "-6.00": null },
    ]);
    expect(r.weggelaten).toEqual({ nul: 1, afgekeurd: 1 });
    expect(notes(r)).toContain("2 values are left out");
  });

  test("more than 3000 cells is an input error that says to shorten the period", async () => {
    const day = Array.from({ length: 31 }, (_, i) => `-${i + 1}.00,10,goedgekeurd`);
    const spec = one(...Array.from({ length: 100 }, (_, i) => values(`${1900 + i}-01-01`, ...day)));
    const e = await run(flip(call({ frd: ID, metingen: "alle" })), spec);
    expect([e._tag, e.message]).toEqual(["ToolInputError", expect.stringContaining("3100 values")]);
    const r = await run(call({ frd: ID, metingen: "alle", van: "1950" }), spec);
    expect(r.reeks).toHaveLength(50);
  });

  test("exactly 3000 cells are given, 3001 are not", async () => {
    // the least a parser needs, so that 3001 measurements stay within the size of a dossier
    const small = (values: string, n: number) =>
      `<relatedGeoElectricMeasurement><measurementDate>2020-01-01</measurementDate><apparentFormationResistanceSeries><value>${n}</value><TextEncoding decimalSeparator="." tokenSeparator="," blockSeparator=" "/><values>${values}</values></apparentFormationResistanceSeries></relatedGeoElectricMeasurement>`;
    const many = (n: number) => one(...Array.from({ length: n }, () => small("-5,1,goedgekeurd", 1)));
    expect((await run(call({ frd: ID, metingen: "alle" }), many(3000))).reeks).toHaveLength(3000);
    const e = await run(flip(call({ frd: ID, metingen: "alle" })), many(3001));
    expect(e.message).toContain("3001 values");
  });

  test("van and tot limit the profile and the trend", async () => {
    const spec = one(...Array.from({ length: 12 }, (_, i) => values(`${2000 + i}-01-01`, `-5.00,${i + 1},goedgekeurd`)));
    const all = await run(call({ frd: ID }), spec);
    expect(all.diepten[0]).toMatchObject({ ohmm: 12, bruikbaar: 12, jarenEerste5: "2000-2004" });
    const part = await run(call({ frd: ID, van: "2001", tot: "2009" }), spec);
    expect(part).toMatchObject({ van: "2001-01-01", tot: "2009-12-31", datum: "2009-01-01", aantalMetingen: 12 });
    expect(part.diepten[0]).toMatchObject({ ohmm: 10, bruikbaar: 9, jarenEerste5: null });
  });

  test("a period without values says what the dossier covers", async () => {
    const r = await run(call({ frd: FRD2, van: "1990", tot: "1995" }), two);
    expect([r.datum, r.diepten]).toEqual([null, []]);
    expect(notes(r)).toContain("No usable value in this period; the dossier covers 2000-06-15 to 2026-01-26.");
  });

  test("a dossier without measurements says so", async () => {
    const r = await run(call({ frd: "FRD000000000059" }), { objects: { FRD000000000059: fixture("frd-empty.xml") } });
    expect(r).toMatchObject({ aantalMetingen: 0, eersteMeting: null, datum: null, diepten: [] });
    expect(notes(r)).toContain("no measurements registered");
  });

  test("the notes of the values: dates that differ, jumps, quality and archive data", async () => {
    const jump = Array.from({ length: 5 }, (_, i) => values(`${2000 + i}-01-01`, "-5.00,10,goedgekeurd", "-6.00,10,onbekend"));
    const r = await run(call({ frd: ID }), one(...jump, values("2010-01-01", "-5.00,0.1,goedgekeurd")));
    for (const part of ["not from the same date", "can be a fault or a real change", "0.2 ohmm or lower", "never judged"]) expect(notes(r)).toContain(part);
    expect(r.diepten[0]?.markering).toBe("afwijkend, onwaarschijnlijk laag");
  });

  test("registration marks and measurements with only raw readings", async () => {
    const marked = dossier(geo("1990-01-01", "")).replace("<brocom:underReview>nee", "<brocom:underReview>ja").replace("<brocom:deregistered>nee", "<brocom:deregistered>ja").replace("IMBRO<", "IMBRO/A<");
    const r = await run(call({ frd: ID }), { objects: { [ID]: marked } });
    for (const part of ["under review", "deregistered", "IMBRO/A", "raw electrode readings"]) expect(notes(r)).toContain(part);
    expect(notes(r)).not.toContain("no measurements registered");
  });

  test("very many depths are cut, and said so", async () => {
    const day = Array.from({ length: 600 }, (_, i) => `-${i + 1}.00,10,goedgekeurd`);
    const r = await run(call({ frd: ID }), one(values("2020-01-01", ...day)));
    expect(r.diepten.length).toBeLessThan(600);
    expect(r.dieptenTotaal).toBe(600);
    expect(notes(r)).toContain(`the first ${r.diepten.length} of 600 depths`);
  });
});

const DEG_M = 1 / 111_195;

function row(n: number, northM: number, metingen: number, more: { maaiveld?: number | null; referentie?: string | null } = {}): SeedRow {
  const filled = metingen > 0;
  const { maaiveld = 2, referentie = "NAP" } = more;
  return [`FRD${String(n).padStart(12, "0")}`, `GMW${String(n).padStart(12, "0")}`, 1, PUNT.lat + northM * DEG_M, PUNT.lon, filled ? "2000-01-01" : null, filled ? "2020-01-01" : null, metingen, filled ? -10 : null, filled ? -30 : null, maaiveld, referentie];
}

const seedOf = (...dossiers: SeedRow[]): FrdSeed => ({ ...EMPTY_SEED, dossiers });
/** A seed with one dossier and one owner to ask BRO about. */
const owners = (ids: string[]): FrdSeed => ({ ...seedOf(row(1, 100, 1)), bronhouders: ["11111111"], zonderPlaats: [["FRD000000000050", 0, "verwijderd"]], uitRegistratie: ["FRD000000000051"] });
const empties = Array.from({ length: 12 }, (_, i) => row(100 + i, 10 + i, 0));

describe("dossiers near a place", () => {
  test("those with measurements nearest first, up to limit; empty ones as a count and at most 10 ids", async () => {
    const seed = seedOf(...empties, row(1, 900, 3), row(2, 100, 5), row(3, 200, 1), row(4, 9000, 2));
    const r = await run(nearCall({ locatie: HERE, limit: 2 }), {}, seed);
    expect(r).toMatchObject({ locatie: HERE, straalM: 5000, indexVan: "2027-01-01", gevonden: 15, metMetingen: 3, objectLink: "https://publiek.broservices.nl/gm/frd/v1/objects/{frd}" });
    expect(r.dossiers).toEqual([
      { frd: "FRD000000000002", gmw: "GMW000000000002", buis: 1, afstandM: 100, eersteMeting: "2000-01-01", laatsteMeting: "2020-01-01", metingen: 5, meetbereik: "12 to 32 m below ground" },
      expect.objectContaining({ frd: "FRD000000000003" }),
    ]);
    expect(r.zonderMetingen).toEqual({ aantal: 12, frd: Array.from({ length: 10 }, (_, i) => `FRD000000000${100 + i}`) });
    expect(r).not.toHaveProperty("dichtstbij");
    expect(r).not.toHaveProperty("nietInIndex");
    expect(notes(r)).toContain("on 2027-01-01");
    expect(notes(r)).toContain("read it by id");
    expect(notes(r)).toContain("2 of the 3");
  });

  test("the other measurement is not named when a dossier with measurements is near", async () => {
    const r = await run(nearCall({ locatie: HERE }), {}, seedOf(row(1, 100, 1)));
    expect(notes(r)).not.toContain("bodem_cpt");
  });

  test("up to 10 dossiers without a limit", async () => {
    const r = await run(nearCall({ locatie: HERE }), {}, seedOf(...Array.from({ length: 12 }, (_, i) => row(1 + i, 10 + i, 1))));
    expect([r.metMetingen, r.dossiers.length]).toEqual([12, 10]);
  });

  test("the circle ends at straalM", async () => {
    const r = await run(nearCall({ locatie: HERE, straalM: 100 }), {}, seedOf(row(1, 100, 1), row(2, 120, 1)));
    expect([r.gevonden, r.dossiers.map((d) => d.afstandM)]).toEqual([1, [100]]);
  });

  test("the ids of an owner are asked once a day", async () => {
    const day = 86_400_000;
    const ask = nearCall({ locatie: HERE });
    const seen = () => world().calls.filter((c) => c.url.includes("/bro-ids")).length;
    const counts = Effect.gen(function* () {
      yield* ask;
      yield* TestClock.adjust(day - 60_000);
      yield* ask;
      const within = seen();
      yield* TestClock.adjust(120_000);
      yield* ask;
      return [within, seen()];
    });
    const { value } = await timed(counts, {}, owners([]));
    expect(value).toEqual([1, 2]);
  });

  test("a hanging check for new dossiers holds the answer for two tries of 5 s", async () => {
    const { value, ms } = await timed(nearCall({ locatie: HERE }), { ids: "hangs" }, owners([]));
    expect(value.dossiers).toHaveLength(1);
    expect(notes(value)).toContain("could not check");
    expect(ms).toBeGreaterThanOrEqual(10_000);
    expect(ms).toBeLessThan(12_000);
  });

  test("a hanging check for new dossiers does not cut off reading a dossier", async () => {
    const searches = Effect.andThen(
      Effect.forEach(Array.from({ length: 5 }), () => nearCall({ locatie: HERE })),
      call({ frd: FRD2 }),
    );
    const { value } = await timed(searches, { ...two, ids: "hangs" }, owners([]));
    expect(world().calls.filter((c) => c.url.includes("/bro-ids")).length).toBeGreaterThanOrEqual(5);
    expect(value.frd).toBe(FRD2);
  });

  test.each([
    ["verwijderd", 1, "1 of a deregistered well, of which PDOK has a record without a position."],
    ["verwijderd", 4, "4 of deregistered wells, of which PDOK has records without a position."],
    ["zonderPositie", 1, "1 of a well of which PDOK has a record without a position."],
    ["zonderPositie", 2, "2 of wells of which PDOK has records without a position."],
    ["geenGegevens", 1, "1 of a well of which PDOK has no record."],
    ["geenGegevens", 2, "2 of wells of which PDOK has no record."],
  ] as const)("the reason %s for %p dossiers", async (reden, n, text) => {
    const zonderPlaats = Array.from({ length: n }, (_, i) => [`FRD00000000005${i}`, 0, reden] as const);
    const r = await run(nearCall({ locatie: HERE }), {}, { ...seedOf(row(1, 100, 1)), zonderPlaats });
    expect(notes(r)).toContain(`: ${text}`);
  });

  test("the dossiers without a place: how many, how many had measurements, and why", async () => {
    const seed: FrdSeed = { ...seedOf(row(1, 100, 1)), zonderPlaats: [["FRD000000000050", 0, "verwijderd"], ["FRD000000000051", 3, "zonderPositie"], ["FRD000000000052", 0, "geenGegevens"], ["FRD000000000053", 0, "verwijderd"]] };
    const r = await run(nearCall({ locatie: HERE }), {}, seed);
    expect(notes(r)).toContain("4 dossiers of the index, 1 with measurements on 2027-01-01, have no known place, so no search by place finds them: 2 of deregistered wells, of which PDOK has records without a position; 1 of a well of which PDOK has a record without a position; 1 of a well of which PDOK has no record.");
  });

  test("the dossiers without a place, none with measurements", async () => {
    const r = await run(nearCall({ locatie: HERE }), {}, { ...seedOf(row(1, 100, 1)), zonderPlaats: [["FRD000000000050", 0, "verwijderd"]] });
    expect(notes(r)).toContain("1 dossier of the index, none with measurements on 2027-01-01, has no known place, so no search by place finds it: 1 of a deregistered well");
    expect(notes(r)).not.toContain("PDOK lacks");
  });

  test.each([
    [{ maaiveld: null }, "-30 to -10 m NAP"],
    [{ maaiveld: null, referentie: "LAT" }, "-30 to -10 m LAT"],
    [{ referentie: null }, "-30 to -10 m, reference point unknown"],
  ])("the measured range with %o", async (more, range) => {
    const r = await run(nearCall({ locatie: HERE }), {}, seedOf(row(1, 100, 1, more)));
    expect(r.dossiers[0]?.meetbereik).toBe(range);
  });

  test("only empty ones in the circle: the nearest with measurements, which does not describe the place", async () => {
    const r = await run(nearCall({ locatie: HERE, straalM: 50 }), {}, seedOf(row(1, 20, 0), row(2, 8000, 4), row(3, 20_000, 4)));
    expect(r).toMatchObject({ dossiers: [], dichtstbij: { frd: "FRD000000000002", afstandM: 8000 }, zonderMetingen: { aantal: 1 } });
    expect(notes(r)).toContain("does not describe the asked place");
    expect(notes(r)).toContain("bodem_nearby soort=sondering geleidbaarheid=true, then bodem_cpt");
  });

  test("nothing near: no dossier here, and that says nothing about the water", async () => {
    const r = await run(nearCall({ locatie: HERE, straalM: 100 }), {}, seedOf(row(2, 8000, 4)));
    expect(r.gevonden).toBe(0);
    expect(notes(r)).toContain("No BRO formation resistance dossier lies within 100 m");
    expect(notes(r)).toContain("says nothing about");
    expect(notes(r)).toContain("bodem_nearby soort=sondering geleidbaarheid=true, then bodem_cpt");
  });

  test("ids that BRO lists and the index lacks: a count, at most 10, place unknown", async () => {
    const listed = ["FRD000000000001", "FRD000000000050", "FRD000000000051", ...Array.from({ length: 11 }, (_, i) => `FRD0000000009${10 + i}`)];
    const r = await run(nearCall({ locatie: HERE }), { ids: { "11111111": listed } }, owners([]));
    expect(r.nietInIndex).toEqual({ aantal: 11, frd: listed.slice(3, 13) });
    expect(notes(r)).toContain("can be anywhere in the Netherlands");
    expect(notes(r)).toContain("1 dossier of the index, none with measurements");
    expect(JSON.stringify(r)).not.toContain("11111111");
  });

  test("a failed check for new dossiers is a note, not an error", async () => {
    const r = await run(nearCall({ locatie: HERE }), { ids: "down" }, owners([]));
    expect(r.dossiers).toHaveLength(1);
    expect(notes(r)).toContain("could not check");
  });
});

describe("bodem_nearby soort=put", () => {
  const wells = (locatie: string, straalM: number) => nearbyInvestigations({ locatie, soort: "put", straalM, limit: 5 }) as Bodem<PutResult>;

  test("the well of the issue no longer looks empty", async () => {
    const r = await runTest(wells("53.294754,5.047524", 100), { route: route({ well: null }) });
    expect(r.gevonden).toBe(0);
    expect(r.formatieweerstand?.map((d) => d.gmw)).toContain("GMW000000106285");
    expect(notes(r)).toContain("bodem_resistivity");
    expect(notes(r)).toMatch(/counted on \d{4}-\d{2}-\d{2}/);
    // from the index: no request of its own
    expect(world().calls.every((c) => c.url.includes("api.pdok.nl"))).toBe(true);
  });

  test.each([
    [[row(1, 50, 2), row(2, 60, 0), row(3, 70, 1)], "3 BRO formation resistance dossiers (FRD) lie in this circle, counted on 2027-01-01; 2 of them had measurements on that date.", true],
    [[row(1, 50, 2)], "1 BRO formation resistance dossier (FRD) lies in this circle, counted on 2027-01-01; it had measurements on that date.", true],
    [[row(1, 50, 0), row(2, 60, 0)], "2 BRO formation resistance dossiers (FRD) lie in this circle, counted on 2027-01-01; none of them had measurements on that date.", false],
    [[row(1, 50, 0)], "1 BRO formation resistance dossier (FRD) lies in this circle, counted on 2027-01-01; it had no measurements on that date.", false],
  ])("the note says how many had measurements, and promises values only then", async (rows, start, values) => {
    const r = await run(wells(HERE, 100), { well: null }, seedOf(...rows));
    const note = r.opmerkingen?.find((n) => n.includes("formation resistance")) ?? "";
    expect(note).toStartWith(start);
    expect(note.includes("electrical resistance over depth")).toBe(values);
    expect(note).toContain("bodem_resistivity");
  });

  test("at most 10, those with measurements first; absent when there are none", async () => {
    const seed = seedOf(...empties, row(1, 50, 2));
    const r = await run(wells(HERE, 100), { well: null }, seed);
    expect(r.formatieweerstand).toHaveLength(10);
    expect(r.formatieweerstand?.[0]).toEqual({ frd: "FRD000000000001", gmw: "GMW000000000001", buis: 1, afstandM: 50, eersteMeting: "2000-01-01", laatsteMeting: "2020-01-01", metingen: 2 });
    expect(notes(r)).toContain("13 BRO formation resistance dossiers");
    const none = await run(wells(HERE, 100), { well: null });
    expect(none).not.toHaveProperty("formatieweerstand");
    expect(notes(none)).not.toContain("formation resistance");
  });
});
