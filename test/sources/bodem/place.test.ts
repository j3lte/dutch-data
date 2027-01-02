/** bodemPlace: soil map, groundwater model and ground height at one point. Offline. */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { gtName } from "../../../src/sources/bodem/gt.ts";
import { bodemPlace } from "../../../src/sources/bodem/place.ts";
import { json, runTest, world, type Route } from "../../support/effect.ts";
import { fixture } from "./helpers.ts";
import { area, asked, cell, down, maps, raster, recorded, soil, type Layers } from "./maps.ts";

const SOIL_CAPS = () => fixture("wms-soil-capabilities.xml");
const RN = "140000.25,455000.25";
// the GVG of 31 is made up: live the model has none at this point
const RN_LAYERS: Layers = { soilarea: recorded("soil-rn"), GHG: recorded("ghg-rn"), GLG: raster("60"), GVG: raster("31"), GT: raster("3"), dtm_05m: recorded("ahn-rn"), dsm_05m: recorded("ahn-rn") };

const at = (locatie: string, layers: Layers) => runTest(bodemPlace({ locatie }), { route: maps(layers) });
const fail = (locatie: string, route: Route) => runTest(Effect.flip(bodemPlace({ locatie })), { route });
const layerOf = (u: URL) => (u.searchParams.get("layers") ?? "").replace("bro-grondwaterspiegeldieptemetingen-", "");
const askedLayers = () => asked().map(layerOf);
const all = (r: { opmerkingen?: string[] } | undefined) => (r?.opmerkingen ?? []).join("\n");

describe("gtName", () => {
  test("codes 1 to 19 in legend order; anything else has no name", () => {
    expect([1, 3, 8, 10, 14, 19].map(gtName)).toEqual(["Ia", "IIa", "IVu", "Vao", "VIo", "VIIId"]);
    expect([0, 20, 2.5, -1].map(gtName)).toEqual([undefined, undefined, undefined, undefined]);
  });
});

describe("bodemPlace", () => {
  test("a rural point: the four blocks with kind, units, source and layers", async () => {
    const r = await at(RN, RN_LAYERS);
    expect(r.locatie).toBe(RN);
    expect(r.punt).toMatchObject({ x: 140000.3, y: 455000.3 });
    expect(r.bodem).toMatchObject({
      soortGegeven: "kaart",
      schaal: "1:50.000",
      dieptebereikM: 1.2,
      waarde: [{ code: "Rn44C", naam: "Kalkloze poldervaaggronden; zware klei, profielverloop 4" }],
    });
    expect(r.bodem.waarde?.[0]).not.toHaveProperty("naamHoortBijCode");
    expect(r.bodem.waarde?.[0]).not.toHaveProperty("profiel");
    expect(r.bodem.bron).toBe("Wageningen Environmental Research (2025). Bodemkaart van Nederland. CC BY 4.0, via PDOK");
    expect(r.grondwater).toMatchObject({ soortGegeven: "model", celM: 50, ghgCmOnderMaaiveld: 21, glgCmOnderMaaiveld: 60, gvgCmOnderMaaiveld: 31, grondwatertrap: "IIa", gtCode: 3 });
    expect(r.grondwater.bron).toBe("Wageningen Environmental Research (2025). Model Grondwaterspiegeldiepte. CC BY 4.0, via PDOK");
    expect(all(r.grondwater)).toContain("long-term averages of the three highest (GHG) or lowest (GLG) levels of a year, not extremes");
    expect(r.maaiveld).toMatchObject({ soortGegeven: "meting", mNAP: 2.04 });
    expect(r.maaiveld).not.toHaveProperty("omgeving");
    expect(r.maaiveld.bron).toContain("AHN");
    for (const b of [r.bodem, r.grondwater, r.maaiveld, r.oppervlak]) expect(b.dienst).toStartWith("https://service.pdok.nl/");
    // the layers an answer names are the ones that were asked
    expect([r.bodem, r.grondwater, r.maaiveld, r.oppervlak].flatMap((b) => b.lagen).sort()).toEqual(asked().map((u) => u.searchParams.get("layers") as string).sort());
    expect(r).not.toHaveProperty("melding");
    expect(askedLayers().sort()).toEqual(["GHG", "GLG", "GT", "GVG", "dsm_05m", "dtm_05m", "soilarea"]);
  });

  test("the map is asked at the point as typed, not at the rounded one", async () => {
    await at(RN, RN_LAYERS);
    for (const u of asked()) {
      const [w, s, e, n] = (u.searchParams.get("bbox") as string).split(",").map(Number) as [number, number, number, number];
      expect((w + e) / 2).toBeCloseTo(140000.25, 4);
      expect((s + n) / 2).toBeCloseTo(455000.25, 4);
    }
  });

  test("a point in WGS84 is asked in degrees, lon,lat", async () => {
    const r = await at("52.0907,5.1214", RN_LAYERS);
    expect(r.punt).toMatchObject({ lat: 52.0907, lon: 5.1214 });
    expect(asked()[0]?.searchParams.get("crs")).toBe("CRS:84");
  });

  test("an address goes through the Locatieserver", async () => {
    const found = { response: { numFound: 1, docs: [{ type: "adres", weergavenaam: "Domplein 29, 3512JE Utrecht", centroide_ll: "POINT(5.12141 52.09073)", id: "adr-1", score: 12 }] } };
    const route: Route = (u, init) => (u.pathname.includes("locatieserver") ? json(found) : maps(RN_LAYERS)(u, init));
    const r = await runTest(bodemPlace({ locatie: "Domplein 29, Utrecht" }), { route });
    expect(r.locatie).toBe("Domplein 29, 3512JE Utrecht");
    expect(r.punt).toMatchObject({ lat: 52.09073, lon: 5.12141 });
    expect(r).not.toHaveProperty("opmerkingen");
    const one = await runTest(bodemPlace({ locatie: "3512 JE" }), { route });
    expect(one.opmerkingen).toEqual(["A postcode covers several addresses; this is about one of them: Domplein 29, 3512JE Utrecht."]);
  });

  test("built-up: the reason from the second soil layer, causes not picked, a hint to drillings", async () => {
    const r = await at("136800,455950", { areaofpedologicalinterest: recorded("aopi-town"), dtm_05m: raster("5.301") });
    expect(r.bodem.waarde).toBeNull();
    expect(r.bodem.reden).toBe("Bebouwd gebied");
    expect(r.bodem.lagen).toEqual(["soilarea", "areaofpedologicalinterest"]);
    expect(all(r.bodem)).toContain("bodem_nearby soort=boring");
    expect(all(r.bodem)).toContain("elsewhere");
    expect(r.grondwater).toMatchObject({ ghgCmOnderMaaiveld: null, glgCmOnderMaaiveld: null, gvgCmOnderMaaiveld: null, grondwatertrap: null });
    expect(r.grondwater.reden).toBe("the model has no GHG, GLG, GVG, Gt at this point; possible causes: paved or built-up, open water, groundwater too deep, verge, landfill (the model does not say which)");
    expect(r.maaiveld.mNAP).toBe(5.3);
  });

  test("water", async () => {
    const r = await at("150000,530000", { areaofpedologicalinterest: area("Water") });
    expect(r.bodem.reden).toBe("Water");
    expect(all(r.bodem)).not.toContain("bodem_nearby");
    expect(r).not.toHaveProperty("melding");
  });

  test("soil but no model, as on the Veluwe: only the model has a gap", async () => {
    const r = await at("187000,463000", { soilarea: soil("Hd21", "Hd21", "Haarpodzolgronden"), dtm_05m: raster("60.5") });
    expect(r.bodem.waarde?.[0]?.code).toBe("Hd21");
    expect(askedLayers()).not.toContain("areaofpedologicalinterest");
    expect(r.grondwater.ghgCmOnderMaaiveld).toBeNull();
    expect(r.grondwater.reden).toContain("possible causes");
  });

  test("a code with an addition says which code the name belongs to", async () => {
    const r = await at("115000.25,565000.25", { soilarea: recorded("soil-texel"), GHG: raster("57"), GLG: raster("123"), GVG: raster("82"), GT: raster("14"), dtm_05m: raster("-0.63") });
    expect(r.bodem.waarde).toMatchObject([{ code: "Mn25Cp", naamHoortBijCode: "Mn25C" }]);
    expect(all(r.bodem)).toContain("naam belongs to Mn25C only");
    expect(r.grondwater.grondwatertrap).toBe("VIo");
    expect(r.maaiveld.mNAP).toBe(-0.63);
  });

  test("peat without an AHN value", async () => {
    const r = await at("117500.25,460500.25", { soilarea: recorded("soil-zegveld"), GHG: raster("17"), GLG: raster("65"), GT: raster("3") });
    expect(r.bodem.waarde?.[0]?.code).toBe("hVb");
    expect(r.grondwater).toMatchObject({ ghgCmOnderMaaiveld: 17, gvgCmOnderMaaiveld: null });
    // the model covers this point: built-up or too deep cannot be the cause
    expect(r.grondwater.reden).toBe("the model has no GVG at this point");
  });

  test("a compound of two codes and two map units on an edge: all given", async () => {
    const r = await at(RN, { soilarea: [...soil("Rn44C/Mv", "Rn44C", "klei"), ...soil("hVb", "hVb", "veen")] });
    expect(r.bodem.waarde).toEqual([
      { code: "Rn44C/Mv", naam: "klei", profielCode: "Rn44C", naamHoortBijCode: "Rn44C" },
      { code: "hVb", naam: "veen", naamHoortBijCode: "hVb" },
    ]);
    expect(all(r.bodem)).toContain("2 map units");
  });

  test("a profile name that says more than the name is kept", async () => {
    const [f] = soil("hVb", "hVb", "veen") as { properties: Record<string, unknown> }[];
    const r = await at(RN, { ...RN_LAYERS, soilarea: [{ ...f, properties: { ...f?.properties, normal_soilprofile_name: "veen; profielverloop 2" } }] });
    expect(r.bodem.waarde).toEqual([{ code: "hVb", naam: "veen", profiel: "veen; profielverloop 2" }]);
  });

  test("the profile can belong to another code than the unit and its name", async () => {
    const r = await at("190000,320000", { soilarea: recorded("soil-colluvium") });
    expect(r.bodem.waarde).toEqual([
      {
        code: "lFG",
        naam: "Fluviatiele afzettingen ouder dan laat-pleistoceen; grind en grof zand",
        profiel: "Ooivaaggronden met roest beginnend dieper dan 0.8 m; siltige leem; colluvium in hellingvoet of uitspoelingswaaier",
        profielCode: "Ldh6",
        naamHoortBijCode: "FG",
      },
    ]);
    expect(r.bodem.opmerkingen).toEqual(["The code lFG has an addition or names two units: naam belongs to FG only."]);
  });

  test("a profile of another code is said also when the name fits the code", async () => {
    const [f] = soil("Hd23", "Hd23", "Haarpodzolgronden") as { properties: Record<string, unknown> }[];
    const r = await at(RN, { ...RN_LAYERS, soilarea: [{ ...f, properties: { ...f?.properties, normal_soilprofile_code: "Hd21" } }] });
    expect(r.bodem.waarde).toEqual([{ code: "Hd23", naam: "Haarpodzolgronden", profielCode: "Hd21" }]);
    expect(r.bodem).not.toHaveProperty("opmerkingen");
  });

  test("without a first code there is no note about one", async () => {
    const r = await at(RN, { ...RN_LAYERS, soilarea: soil("hVb", "", "veen") });
    expect(r.bodem.waarde).toEqual([{ code: "hVb", naam: "veen" }]);
    expect(r.bodem).not.toHaveProperty("opmerkingen");
  });

  test("254 is a cap and is marked", async () => {
    const r = await at(RN, { ...RN_LAYERS, GHG: raster("254"), GLG: raster("254"), GT: raster("19") });
    expect(r.grondwater).toMatchObject({ ghgCmOnderMaaiveld: 254, glgCmOnderMaaiveld: 254, ofDieper: ["ghgCmOnderMaaiveld", "glgCmOnderMaaiveld"] });
    expect(all(r.grondwater)).toContain("254 cm or deeper");
  });

  test("255 is never a depth or a class", async () => {
    const r = await at(RN, { ...RN_LAYERS, GHG: raster("255"), GT: raster("255") });
    expect(r.grondwater).toMatchObject({ ghgCmOnderMaaiveld: null, grondwatertrap: null });
    expect(r.grondwater).not.toHaveProperty("gtCode");
    expect(r.grondwater.reden).toBe("the model has no GHG, Gt at this point");
    expect(r.grondwater).not.toHaveProperty("ofDieper");
  });

  test("an unknown class gives the code and no name", async () => {
    const r = await at(RN, { ...RN_LAYERS, GT: raster("20") });
    expect(r.grondwater).toMatchObject({ grondwatertrap: null, gtCode: 20 });
    expect(all(r.grondwater)).toContain("code 20 is not in the legend");
  });

  test("the other no-data shape, a null value, is a gap too", async () => {
    const nil = [{ id: "", type: "Feature", properties: { GRAY_INDEX: null }, geometry: null }];
    const r = await at(RN, { ...RN_LAYERS, GLG: nil, dtm_05m: nil });
    expect(r.grondwater.glgCmOnderMaaiveld).toBeNull();
    expect(r.maaiveld.mNAP).toBeNull();
  });

  test("on a cell edge the range of the neighbours is given", async () => {
    const two = [cell("30", 139975, 455025), cell("21", 140025, 455025)];
    const r = await at("140000,455000", { ...RN_LAYERS, GHG: two });
    expect(all(r.grondwater)).toMatch(/ghgCmOnderMaaiveld: the point is on a cell edge.* 21 to 30/);
  });

  describe("cell edges", () => {
    /** Two 50 m cells left and right of the point 140000,455000. */
    const pair = (own: string, other: string) => [cell(other, 139975, 455025), cell(own, 140025, 455025)];
    const edge = (layers: Layers) => at("140000,455000", { ...RN_LAYERS, ...layers });

    test("no note when the cells agree, or when the own cell has no value", async () => {
      const r = await edge({ GHG: pair("21", "21"), GLG: pair("255", "60"), dtm_05m: pair("-9999", "2") });
      expect(all(r.grondwater)).not.toContain("cell edge");
      expect(r.maaiveld).not.toHaveProperty("opmerkingen");
    });

    test("Gt classes by name, not by number", async () => {
      const r = await edge({ GT: pair("3", "14") });
      expect(all(r.grondwater)).toContain("grondwatertrap: the point is on a cell edge; the cells there range from IIa to VIo.");
    });

    test("no Gt note when an end of the range has no name", async () => {
      const r = await edge({ GT: pair("3", "20") });
      expect(all(r.grondwater)).not.toContain("cell edge");
    });

    test("heights with two decimals", async () => {
      const r = await edge({ dtm_05m: pair("2.036299944", "1.234567") });
      expect(r.maaiveld.opmerkingen).toEqual(["mNAP: the point is on a cell edge; the cells there range from 1.23 to 2.04."]);
    });
  });

  describe("an answer that is not understood is a fout, never a gap or a value", () => {
    const feature = (properties: Record<string, unknown>) => [{ type: "Feature", geometry: null, properties }];
    const two = [{ id: "", type: "Feature", geometry: null, properties: { a: 1, b: 2 } }];

    test.each([
      ["features", feature({ naam: "x" })],
      ["text", raster("onbekend")],
      ["two bands", two],
      ["a negative depth", raster("-5")],
      ["a depth over 254", raster("300")],
      ["a marker that is not 255", raster("9999")],
    ])("model depth: %s", async (_, answer) => {
      const r = await at(RN, { ...RN_LAYERS, GHG: answer });
      expect(r.grondwater).not.toHaveProperty("ghgCmOnderMaaiveld");
      expect(r.grondwater.fout).toContain("GHG: unexpected answer of the map service");
      expect(r.grondwater).not.toHaveProperty("reden");
      expect(r.grondwater.glgCmOnderMaaiveld).toBe(60);
    });

    test.each([
      ["features", feature({ naam: "x" })],
      ["text", raster("onbekend")],
      ["two bands", two],
    ])("Gt and AHN: %s", async (_, answer) => {
      const r = await at(RN, { ...RN_LAYERS, GT: answer, dtm_05m: answer });
      expect(r.grondwater).not.toHaveProperty("grondwatertrap");
      expect(r.grondwater.fout).toContain("Gt: unexpected answer");
      expect(r.maaiveld.fout).toContain("unexpected answer");
      expect(r.maaiveld).not.toHaveProperty("mNAP");
      expect(r.maaiveld).not.toHaveProperty("omgeving");
    });

    test.each([
      ["no soilcode", feature({ first_soilname: "veen" })],
      ["no name", feature({ soilcode: "hVb" })],
      ["a raster value", raster("3")],
    ])("soil map: %s", async (_, answer) => {
      const r = await at(RN, { ...RN_LAYERS, soilarea: answer });
      expect(r.bodem.fout).toContain("unexpected answer");
      expect(r.bodem).not.toHaveProperty("waarde");
    });

    test("the reason layer without a reason", async () => {
      const r = await at("136800,455950", { areaofpedologicalinterest: feature({ other: "x" }), dtm_05m: raster("1") });
      expect(r.bodem.fout).toContain("unexpected answer");
      expect(r.bodem).not.toHaveProperty("waarde");
    });
  });

  describe("AHN empty", () => {
    const none = () => json({ type: "FeatureCollection", features: [] });
    const heights = (value: string) => () => json({ type: "FeatureCollection", features: raster(value) });
    /** dtm_05m per direction from the point; the point itself has no value. */
    const around = (to: Partial<Record<"N" | "E" | "S" | "W", () => Response>>): Layers => ({
      ...RN_LAYERS,
      dtm_05m: (u: URL) => {
        const [east, north] = offsetOf(u);
        const side = north > 0 ? "N" : north < 0 ? "S" : east > 0 ? "E" : east < 0 ? "W" : undefined;
        return (side && to[side])?.() ?? none();
      },
    });
    const offsetOf = (u: URL): [number, number] => {
      const [w, s, e, n] = (u.searchParams.get("bbox") as string).split(",").map(Number) as [number, number, number, number];
      return [Math.round((w + e) / 2 - 140000.25), Math.round((s + n) / 2 - 455000.25)];
    };

    test("four points at 25 m, apart from the point itself", async () => {
      const r = await at(RN, around({ N: heights("1"), E: heights("2"), S: heights("3"), W: heights("4") }));
      expect(r.maaiveld.mNAP).toBeNull();
      expect(r.maaiveld.reden).toBe("no height at this point: the AHN ground model has none under buildings, bridges and dense trees, or on water");
      expect(r.maaiveld.omgeving).toEqual({ afstandM: 25, minMNAP: 1, maxMNAP: 4, metWaarde: 4, gevraagd: 4, toelichting: "Ground at 25 m north, east, south and west: around the point, not at it." });
      const centres = asked()
        .filter((u) => layerOf(u) === "dtm_05m")
        .map(offsetOf);
      expect(centres.sort()).toEqual([[-25, 0], [0, -25], [0, 0], [0, 25], [25, 0]]);
    });

    test("points without ground are counted out, and failed requests are said", async () => {
      const r = await at(RN, around({ N: heights("1"), E: down }));
      expect(r.maaiveld.omgeving).toMatchObject({ minMNAP: 1, maxMNAP: 1, metWaarde: 1, gevraagd: 4 });
      expect(r.maaiveld.omgeving?.fout).toContain("1 of 4 points");
    });

    test("no ground around it either: no range, and no failure to report", async () => {
      const r = await at(RN, around({}));
      expect(r.maaiveld.omgeving).toEqual({ afstandM: 25, metWaarde: 0, gevraagd: 4, toelichting: expect.any(String) });
    });
  });

  describe("the surface model: the height of what stands at the point", () => {
    /** RD metres from the point 140000.25,455000.25 to the centre of a request. */
    const offset = (u: URL): [number, number] => {
      const [w, s, e, n] = (u.searchParams.get("bbox") as string).split(",").map(Number) as [number, number, number, number];
      return [Math.round((w + e) / 2 - 140000.25), Math.round((s + n) / 2 - 455000.25)];
    };
    const height = (value?: string) => json({ type: "FeatureCollection", features: value === undefined ? [] : raster(value) });
    /** No ground at the point itself; the four points around it by side. */
    const ground = (sides: Partial<Record<"N" | "E" | "S" | "W", string>>): Layers["dtm_05m"] => (u: URL) => {
      const [east, north] = offset(u);
      return height(north > 0 ? sides.N : north < 0 ? sides.S : east > 0 ? sides.E : east < 0 ? sides.W : undefined);
    };
    const ABOVE = ["bovenMaaiveldM", "bovenMaaiveldMinM", "bovenMaaiveldMaxM", "maaiveldVan"];

    test("ground measured at the point too: minus that ground", async () => {
      const r = await at(RN, { ...RN_LAYERS, dtm_05m: raster("2.0363"), dsm_05m: raster("14.5512") });
      expect(r.oppervlak).toMatchObject({ soortGegeven: "meting", mNAP: 14.55, bovenMaaiveldM: 12.51, maaiveldVan: "punt", lagen: ["dsm_05m"] });
      expect(r.oppervlak).not.toHaveProperty("bovenMaaiveldMinM");
      expect(r.oppervlak.bron).toBe(r.maaiveld.bron);
      expect(r.maaiveld.mNAP).toBe(2.04);
    });

    test("bare ground is 0 above ground, and the limits are said", async () => {
      const r = await at(RN, RN_LAYERS);
      expect(r.oppervlak).toMatchObject({ mNAP: 2.04, bovenMaaiveldM: 0, maaiveldVan: "punt" });
      for (const part of ["one cell of 0.5 m", "not the highest point", "does not say what", "built later is missing", "demolished later is still in it"]) expect(all(r.oppervlak)).toContain(part);
    });

    test("a building: minus the ground around it, as a range", async () => {
      const r = await at(RN, { ...RN_LAYERS, dtm_05m: ground({ N: "4.75", S: "5.55" }), dsm_05m: raster("20") });
      expect(r.maaiveld).toMatchObject({ mNAP: null, omgeving: { minMNAP: 4.75, maxMNAP: 5.55 } });
      expect(r.oppervlak).toMatchObject({ mNAP: 20, bovenMaaiveldMinM: 14.45, bovenMaaiveldMaxM: 15.25, maaiveldVan: "omgeving" });
      expect(r.oppervlak).not.toHaveProperty("bovenMaaiveldM");
      expect(all(r.oppervlak)).toContain("minus the highest (Min) and lowest (Max) ground at 2 of 4 points 25 m around it; the others have none.");
    });

    test("the hotel tower of issue 219: ground at one of the four points", async () => {
      const r = await at(RN, { ...RN_LAYERS, dtm_05m: ground({ E: "5.84" }), dsm_05m: raster("55.36240005") });
      expect(r.oppervlak).toMatchObject({ mNAP: 55.36, bovenMaaiveldMinM: 49.52, bovenMaaiveldMaxM: 49.52, maaiveldVan: "omgeving" });
    });

    test("one point has ground and the others failed: said beside the range", async () => {
      const r = await at(RN, { ...RN_LAYERS, dtm_05m: (u: URL) => (offset(u)[1] > 0 ? height("4.75") : offset(u).every((m) => m === 0) ? height() : down()), dsm_05m: raster("20") });
      expect(r.oppervlak).toMatchObject({ bovenMaaiveldMinM: 15.25, bovenMaaiveldMaxM: 15.25, maaiveldVan: "omgeving" });
      expect(all(r.oppervlak)).toContain("ground at 1 of 4 points 25 m around it; not all others could be read.");
    });

    test("ground at all four points: nothing said about others", async () => {
      const r = await at(RN, { ...RN_LAYERS, dtm_05m: ground({ N: "1", E: "2", S: "3", W: "4" }), dsm_05m: raster("20") });
      expect(all(r.oppervlak)).toContain("ground at 4 of 4 points 25 m around it.");
    });

    test("the ground around lies higher, as beside a dike: below 0 is explained", async () => {
      const partly = await at(RN, { ...RN_LAYERS, dtm_05m: ground({ N: "0.65", S: "6.64" }), dsm_05m: raster("5.92") });
      expect(partly.oppervlak).toMatchObject({ bovenMaaiveldMinM: -0.72, bovenMaaiveldMaxM: 5.27 });
      expect(all(partly.oppervlak)).toContain("bovenMaaiveldMinM is below 0: the highest ground around the point is above this surface");
      const own = await at(RN, { ...RN_LAYERS, dtm_05m: raster("3.5"), dsm_05m: raster("3.1") });
      expect(own.oppervlak.bovenMaaiveldM).toBe(-0.4);
      expect(all(own.oppervlak)).toContain("Below 0");
      expect(all((await at(RN, RN_LAYERS)).oppervlak)).not.toContain("Below 0");
    });

    test("outside the extent of the surface layer: a gap, and nothing is asked", async () => {
      const narrow: Route = (u, init) => {
        const res = maps(RN_LAYERS)(u, init) as Response;
        if (u.searchParams.get("request") !== "GetCapabilities" || !u.pathname.includes("/ahn/")) return res;
        const [before, dsm] = fixture("wms-ahn-capabilities.xml").split("<Name>dsm_05m</Name>") as [string, string];
        const west = /<westBoundLongitude>[^<]*/;
        expect(dsm).toMatch(west);
        return new Response(`${before}<Name>dsm_05m</Name>${dsm.replace(west, "<westBoundLongitude>6.5")}`, { headers: { "content-type": "text/xml" } });
      };
      const r = await runTest(bodemPlace({ locatie: RN }), { route: narrow });
      expect(r.oppervlak).toMatchObject({ mNAP: null, reden: "outside the area of the map" });
      expect(r.maaiveld.mNAP).toBe(2.04);
      expect(askedLayers()).not.toContain("dsm_05m");
    });

    test("no ground at or around the point: m NAP only, and why", async () => {
      const r = await at(RN, { ...RN_LAYERS, dtm_05m: [], dsm_05m: raster("20") });
      expect(r.oppervlak.mNAP).toBe(20);
      for (const key of ABOVE) expect(r.oppervlak).not.toHaveProperty(key);
      expect(all(r.oppervlak)).toContain("No height above ground: there is no ground height at the point or 25 m around it. bodem_place at a point in the street beside it");
    });

    test("the ground could not be read: a failure, not missing ground", async () => {
      const r = await at(RN, { ...RN_LAYERS, dtm_05m: down(), dsm_05m: raster("20") });
      expect(r.maaiveld.fout).toContain("503");
      expect(r.oppervlak.mNAP).toBe(20);
      for (const key of ABOVE) expect(r.oppervlak).not.toHaveProperty(key);
      expect(all(r.oppervlak)).toContain("No height above ground: the ground height could not be read.");
    });

    test("none at the point and a failure around it: a failure too", async () => {
      const r = await at(RN, { ...RN_LAYERS, dtm_05m: (u: URL) => (offset(u).every((m) => m === 0) ? height() : down()), dsm_05m: raster("20") });
      expect(r.maaiveld.omgeving?.fout).toContain("4 of 4 points");
      expect(all(r.oppervlak)).toContain("No height above ground: the ground height could not be read.");
    });

    test("no surface height, as on water: a gap with a reason", async () => {
      const r = await at(RN, { ...RN_LAYERS, dsm_05m: [] });
      expect(r.oppervlak).toMatchObject({ mNAP: null, reden: "no height at this point: the AHN surface model has none on water or where nothing was measured" });
      for (const key of [...ABOVE, "opmerkingen"]) expect(r.oppervlak).not.toHaveProperty(key);
      expect(r.maaiveld.mNAP).toBe(2.04);
    });

    test("the surface layer down: its own fout, the ground stays", async () => {
      const r = await at(RN, { ...RN_LAYERS, dsm_05m: down() });
      expect(r.oppervlak.fout).toContain("503");
      for (const key of [...ABOVE, "mNAP", "reden"]) expect(r.oppervlak).not.toHaveProperty(key);
      expect(r.maaiveld.mNAP).toBe(2.04);
    });

    test("only the surface has a height: the place is on the maps", async () => {
      const r = await at(RN, { dsm_05m: raster("20") });
      expect(r).not.toHaveProperty("melding");
      expect(r.oppervlak.mNAP).toBe(20);
    });

    test("an empty answer with a failed surface never reads as outside the Netherlands", async () => {
      expect(await at(RN, { dsm_05m: down() })).not.toHaveProperty("melding");
    });

    test("only the surface answers: a result, not an error", async () => {
      const r = await at(RN, { soilarea: down(), GHG: down(), GLG: down(), GVG: down(), GT: down(), dtm_05m: down(), dsm_05m: raster("20") });
      expect(r.oppervlak.mNAP).toBe(20);
    });

    test("on a cell edge, as beside a facade, the range of the cells is given", async () => {
      const r = await at("140000,455000", { ...RN_LAYERS, dsm_05m: [cell("30.5", 139999.75, 455000.25), cell("2.1", 140000.25, 455000.25)] });
      expect(r.oppervlak).toMatchObject({ mNAP: 2.1, bovenMaaiveldM: 0.06 });
      expect(all(r.oppervlak)).toContain("mNAP: the point is on a cell edge; the cells there range from 2.1 to 30.5. The height above ground changes with it.");
    });
  });

  test("everything empty: outside the Netherlands or at sea", async () => {
    const r = await at("80000,600000", {});
    expect(r.melding).toBe("No data on any map: the point is outside the Netherlands or at sea.");
    const reden = "no data here: outside the Netherlands or at sea";
    expect([r.bodem.reden, r.grondwater.reden, r.maaiveld.reden, r.oppervlak.reden]).toEqual([reden, reden, reden, reden]);
    expect(r.maaiveld).not.toHaveProperty("omgeving");
  });

  test("one block down: it carries the error and the rest stays", async () => {
    const r = await at(RN, { ...RN_LAYERS, soilarea: down() });
    expect(r.bodem.fout).toContain("503");
    expect(r.bodem).not.toHaveProperty("waarde");
    expect(r.bodem).not.toHaveProperty("reden");
    expect(r.grondwater.ghgCmOnderMaaiveld).toBe(21);
    expect(r.maaiveld.mNAP).toBe(2.04);
    expect(r).not.toHaveProperty("melding");
  });

  test("one groundwater layer down is left out, never null", async () => {
    const r = await at(RN, { ...RN_LAYERS, GLG: down() });
    expect(r.grondwater).not.toHaveProperty("glgCmOnderMaaiveld");
    expect(r.grondwater.fout).toContain("GLG");
    expect(r.grondwater.ghgCmOnderMaaiveld).toBe(21);
    expect(r.grondwater).not.toHaveProperty("reden");
  });

  test("the reason layer down: an error, not a soil map without data", async () => {
    const r = await at("136800,455950", { areaofpedologicalinterest: down(), dtm_05m: raster("1") });
    expect(r.bodem.fout).toContain("503");
    expect(r.bodem).not.toHaveProperty("waarde");
  });

  test("an empty answer with a failed block never reads as outside the Netherlands", async () => {
    const r = await at(RN, { soilarea: down() });
    expect(r).not.toHaveProperty("melding");
  });

  test("all blocks down is an error", async () => {
    const e = await fail(RN, maps({ soilarea: down(), GHG: down(), GLG: down(), GVG: down(), GT: down(), dtm_05m: down(), dsm_05m: down() }));
    expect(e).toMatchObject({ _tag: "UpstreamError" });
  });

  test("outside the extent of a layer is a gap and asks nothing", async () => {
    const narrow: Route = (u, init) => {
      const res = maps(RN_LAYERS)(u, init) as Response;
      if (u.searchParams.get("request") !== "GetCapabilities" || !u.pathname.includes("bodemkaart")) return res;
      return new Response(SOIL_CAPS().replaceAll("<westBoundLongitude>2.52713", "<westBoundLongitude>6.5"), { headers: { "content-type": "text/xml" } });
    };
    const r = await runTest(bodemPlace({ locatie: RN }), { route: narrow });
    expect(r.bodem.waarde).toBeNull();
    expect(r.bodem.reden).toBe("outside the area of the map");
    expect(askedLayers()).not.toContain("soilarea");
  });

  test("a layer that no longer exists is a failure, not a gap", async () => {
    const renamed: Route = (u, init) => {
      if (u.searchParams.get("request") === "GetCapabilities" && u.pathname.includes("bodemkaart")) return new Response(SOIL_CAPS().replaceAll("<Name>soilarea</Name>", "<Name>renamed</Name>"), { headers: { "content-type": "text/xml" } });
      return maps(RN_LAYERS)(u, init);
    };
    const r = await runTest(bodemPlace({ locatie: RN }), { route: renamed });
    expect(r.bodem.fout).toContain("soilarea");
    expect(r.bodem).not.toHaveProperty("waarde");
  });

  test("no more than four requests to the maps at a time", async () => {
    let open = 0;
    let most = 0;
    const counted: Route = async (u, init) => {
      most = Math.max(most, ++open);
      // turns of the event loop, not time: requests started side by side are all open by then
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
      open--;
      return maps({ ...RN_LAYERS, dtm_05m: [] })(u, init) as Response;
    };
    await runTest(bodemPlace({ locatie: RN }), { route: counted });
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(4);
    expect(world().calls.length).toBeGreaterThan(10);
  });
});
