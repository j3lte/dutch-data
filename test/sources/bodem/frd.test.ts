import { describe, expect, test } from "bun:test";
import { matrix, parseFrd, profile, unusable, type Frd, type Measurement } from "../../../src/sources/bodem/frd.ts";
import { calculated, dossier, ENCODING, geo } from "./frd-helpers.ts";
import { fixture } from "./helpers.ts";

interface SeriesJson {
  measurementDate: string;
  calculatedApparentFormationResistance: { apparentFormationResistanceSeries: { values: { depth: number; apparentFormationResistance: number; qualityControlStatus: string }[] } };
}

function read(xml: string): Frd {
  const frd = parseFrd(xml);
  if (!frd) throw new Error("not read");
  return frd;
}

function m(datum: string, ...waarden: [number, number, string?][]): Measurement {
  return { datum, waarden: waarden.map(([z, ohmm, status = "goedgekeurd"]) => ({ z, ohmm, status })) };
}

describe("parseFrd", () => {
  test("elements with attributes are read as well", () => {
    const measured = geo("2020-01-01", calculated("-5.00,10,goedgekeurd")).replace("<relatedGeoElectricMeasurement>", '<relatedGeoElectricMeasurement xlink:type="simple">').replace("<frdcom:apparentFormationResistanceSeries>", '<frdcom:apparentFormationResistanceSeries gml:id="s">');
    expect(read(dossier(measured)).metingen).toEqual([m("2020-01-01", [-5, 10])]);
  });

  test.each([
    "<relatedSeismicMeasurement>",
    "<frd:relatedSeismicMeasurement>",
    '<relatedSeismicMeasurement xlink:type="simple">',
    "<relatedMeasurement/>",
    "<frd:relatedGeoElectricCurveMeasurement >",
  ])("a measurement of an unknown kind makes the dossier unreadable: %s", (tag) => {
    const known = geo("2020-01-01", calculated("-5.00,10,goedgekeurd"));
    expect(parseFrd(dossier(tag))).toBeUndefined();
    expect(parseFrd(dossier(known + tag))).toBeUndefined();
  });

  test.each(["relatedCalculatedApparentFormationResistance", "relatedMeasurementConfiguration"])("%s is no measurement", (name) => {
    expect(parseFrd(dossier(`<frdcommon:${name}>x</frdcommon:${name}>`))).toBeDefined();
  });

  test("a first date of research without any measurement found is unreadable, not empty", () => {
    expect(parseFrd(dossier("<researchFirstDate><brocom:date>2020-01-01</brocom:date></researchFirstDate>"))).toBeUndefined();
  });

  test("the dossier of the issue: well, tube, kind and registration", () => {
    const { metingen, ...rest } = read(fixture("frd.xml"));
    expect(rest).toEqual({ frd: "FRD000000000002", gmw: "GMW000000106285", buis: 5, methode: "geoohmkabelBepaling", regime: "IMBRO", inOnderzoek: false, uitRegistratie: false, zonderBerekening: 0 });
    expect(metingen.map((x) => x.datum)).toEqual(["2000-06-15", "2005-08-09", "2012-11-13", "2021-02-03", "2026-01-26"]);
  });

  test("the values are those of BRO's own JSON (/series), from the top down, exact copies once", () => {
    const json = JSON.parse(fixture("frd-series.json")) as SeriesJson[];
    const expected = new Map(
      json.map((j) => {
        const rows = j.calculatedApparentFormationResistance.apparentFormationResistanceSeries.values.map((v) => `${v.depth}|${v.apparentFormationResistance}|${v.qualityControlStatus}`);
        return [j.measurementDate, [...new Set(rows)].toSorted()];
      }),
    );
    const { metingen } = read(fixture("frd.xml"));
    expect(new Map(metingen.map((x) => [x.datum, x.waarden.map((v) => `${v.z}|${v.ohmm}|${v.status}`).toSorted()]))).toEqual(expected);
    // 2021-02-03 holds each of its 13 values twice
    const double = metingen.find((x) => x.datum === "2021-02-03") as Measurement;
    expect(double.waarden).toHaveLength(13);
    expect(double.waarden.map((v) => v.z)).toEqual(double.waarden.map((v) => v.z).toSorted((a, b) => b - a));
  });

  test("archive data with an unknown quality", () => {
    const frd = read(fixture("frd-onbekend.xml"));
    expect(frd.regime).toBe("IMBRO/A");
    expect(new Set(frd.metingen.flatMap((x) => x.waarden.map((v) => v.status)))).toEqual(new Set(["onbekend"]));
  });

  test("a dossier without measurements is read, not refused", () => {
    expect(read(fixture("frd-empty.xml"))).toEqual({ frd: "FRD000000000059", gmw: "GMW000000064447", buis: 8, methode: null, regime: "IMBRO", inOnderzoek: false, uitRegistratie: false, metingen: [], zonderBerekening: 0 });
  });

  test("the tube is the one of the dossier, not its monitoring network", () => {
    expect(read(dossier(""))).toMatchObject({ gmw: "GMW000000000009", buis: 3 });
  });

  test("an electromagnetic measurement: the calculated resistance, not the raw conductivity before it", () => {
    const raw = `<frdcom:measurementSeries><swe:DataArray id="r"><swe:elementCount><swe:Count><swe:value>1</swe:value></swe:Count></swe:elementCount><swe:encoding>${ENCODING}</swe:encoding><swe:values>-5.000,80.0,75.0</swe:values></swe:DataArray></frdcom:measurementSeries>`;
    const em = `<relatedElectromagneticMeasurement><frdcom:ElectromagneticMeasurement gml:id="e"><frdcom:measurementDate>2022-05-01</frdcom:measurementDate>${raw}${calculated("-5.00,12.5,goedgekeurd")}</frdcom:ElectromagneticMeasurement></relatedElectromagneticMeasurement>`;
    const frd = read(dossier(em, "elektromagnetischeBepaling"));
    expect(frd).toMatchObject({ methode: "elektromagnetischeBepaling", metingen: [m("2022-05-01", [-5, 12.5])] });
  });

  test("a measurement with only electrode readings in ohm is counted, not shown as a formation resistance", () => {
    const frd = read(dossier(geo("1990-01-01", "") + geo("1991-01-01", calculated("-8.20,245,goedgekeurd\n      -8.40,230,afgekeurd\n "))));
    expect(frd.zonderBerekening).toBe(1);
    expect(frd.metingen).toEqual([m("1991-01-01", [-8.2, 245], [-8.4, 230, "afgekeurd"])]);
  });

  test("two different values at one depth are both kept", () => {
    expect(read(dossier(geo("2020-01-01", calculated("-5.00,10,goedgekeurd -5.00,90,goedgekeurd")))).metingen).toEqual([m("2020-01-01", [-5, 10], [-5, 90])]);
  });

  test.each([
    ["another separator", geo("2020-01-01", calculated("-5.00;10;goedgekeurd", 1, ENCODING.replace('tokenSeparator=","', 'tokenSeparator=";"')))],
    ["no encoding", geo("2020-01-01", calculated("-5.00,10,goedgekeurd", 1, ""))],
    ["fewer values than announced", geo("2020-01-01", calculated("-5.00,10,goedgekeurd", 2))],
    ["a record without a status", geo("2020-01-01", calculated("-5.00,10"))],
    ["a value that is no number", geo("2020-01-01", calculated("-5.00,,goedgekeurd"))],
    ["a depth that is no number", geo("2020-01-01", calculated(",5,goedgekeurd"))],
    ["no date", geo("", calculated("-5.00,10,goedgekeurd"))],
  ])("unreadable as a whole: %s", (_, xml) => {
    expect(parseFrd(dossier(xml))).toBeUndefined();
  });

  test("something that is no dossier", () => {
    expect(parseFrd(fixture("frd-unknown.xml"))).toBeUndefined();
    expect(parseFrd("<html>down</html>")).toBeUndefined();
  });
});

describe("unusable", () => {
  test.each([
    [10, "goedgekeurd", undefined],
    [10, "onbekend", undefined],
    [10, "afgekeurd", "afgekeurd"],
    [10, "onbeslist", "onbeslist"],
    [10, "iets nieuws", "iets nieuws"],
    // no ground has a resistance of 0: an approved 0 is a failed reading
    [0, "goedgekeurd", "nul"],
    [0, "afgekeurd", "afgekeurd"],
  ])("%p %s", (ohmm, status, reason) => {
    expect(unusable({ z: -1, ohmm, status })).toBe(reason);
  });
});

/** One measurement per year from 2000, each with one value at -5 m. */
function years(...ohmm: number[]): Measurement[] {
  return ohmm.map((v, i) => m(`${2000 + i}-01-01`, [-5, v]));
}

describe("profile", () => {
  test("the latest usable value per depth with its own date, from the top down", () => {
    const all = [m("2000-01-01", [-5, 50], [-10, 2]), m("2010-01-01", [-5, 400], [-10, 0]), m("2020-01-01", [-5, 60], [-10, 3, "afgekeurd"], [-15, 1])];
    expect(profile(all).map(({ z, ohmm, datum, status }) => ({ z, ohmm, datum, status }))).toEqual([
      { z: -5, ohmm: 60, datum: "2020-01-01", status: "goedgekeurd" },
      { z: -10, ohmm: 2, datum: "2000-01-01", status: "goedgekeurd" },
      { z: -15, ohmm: 1, datum: "2020-01-01", status: "goedgekeurd" },
    ]);
  });

  test("a depth that never had a usable value keeps its row, with the reason", () => {
    const all = [m("2000-01-01", [-5, 0], [-6, 4, "onbeslist"]), m("2001-01-01", [-5, 7, "afgekeurd"], [-6, 0])];
    expect(profile(all).map(({ z, ohmm, mSm, datum, status }) => ({ z, ohmm, mSm, datum, status }))).toEqual([
      { z: -5, ohmm: null, mSm: null, datum: null, status: "afgekeurd" },
      { z: -6, ohmm: null, mSm: null, datum: null, status: "goedgekeurd, 0 gemeten" },
    ]);
  });

  test("two different usable values on the last date give two rows", () => {
    expect(profile([m("2019-01-01", [-5, 30]), m("2020-01-01", [-5, 10], [-5, 90])]).map((r) => r.ohmm)).toEqual([10, 90]);
    expect(profile([m("2020-01-01", [-5, 10]), m("2020-01-01", [-5, 90])]).map((r) => r.ohmm)).toEqual([10, 90]);
  });

  // mSm is 1000/ohmm with no more significant digits than ohmm, which BRO gives with one decimal
  test.each([
    [54.3, 18.4],
    [7, 140],
    [0.5, 2000],
    [464, 2.155],
    [2, 500],
  ])("%p ohmm is %p mS/m", (ohmm, mSm) => {
    expect(profile(years(ohmm))[0]).toMatchObject({ mSm });
  });

  test.each([
    ["more than 3x above the median of the five before", [10, 10, 10, 10, 10, 31], "afwijkend"],
    ["more than 3x below it", [30, 30, 30, 30, 30, 9.9], "afwijkend"],
    ["exactly 3x is not marked", [10, 10, 10, 10, 10, 30], null],
    ["only the five before count", [500, 10, 10, 10, 10, 10, 30], null],
    ["fewer than five before: not judged", [10, 10, 10, 10, 90], null],
    ["0.2 ohmm or lower is implausible", [0.2], "onwaarschijnlijk laag"],
    ["0.3 is not", [0.3], null],
    ["both", [10, 10, 10, 10, 10, 0.1], "afwijkend, onwaarschijnlijk laag"],
  ])("mark: %s", (_, values, markering) => {
    expect(profile(years(...values))[0]?.markering).toBe(markering);
  });

  test("a value left out does not count as one of the five", () => {
    const all = [...years(10, 10, 10, 10), m("2004-01-01", [-5, 0]), m("2005-01-01", [-5, 90])];
    expect(profile(all)[0]).toMatchObject({ ohmm: 90, markering: null, bruikbaar: 5 });
  });

  test("the trend: medians of the first and last five usable values with their years", () => {
    const [row] = profile(years(5, 1, 4, 2, 3, 100, 60, 50, 80, 70));
    expect(row).toMatchObject({ bruikbaar: 10, mediaanEerste5Ohmm: 3, jarenEerste5: "2000-2004", mediaanLaatste5Ohmm: 70, jarenLaatste5: "2005-2009" });
  });

  test("no trend below ten usable values", () => {
    expect(profile(years(1, 2, 3, 4, 5, 6, 7, 8, 9))[0]).toMatchObject({ bruikbaar: 9, mediaanEerste5Ohmm: null, jarenEerste5: null, mediaanLaatste5Ohmm: null, jarenLaatste5: null });
  });

  test("the dossier of the issue: FRD000000000040 has only 2 of 13 depths on its last date", () => {
    const { metingen } = read(fixture("frd-000040.xml"));
    const last = metingen.at(-1)?.datum;
    const rows = profile(metingen);
    expect(rows).toHaveLength(13);
    expect(rows.filter((r) => r.datum === last)).toHaveLength(2);
    expect(rows.every((r) => r.ohmm !== null)).toBe(true);
  });
});

describe("matrix", () => {
  test("three values at one depth and date: an empty cell, counted once", () => {
    expect(matrix([m("2020-01-01", [-5, 10], [-5, 11], [-5, 12])])).toEqual({ reeks: [{ datum: "2020-01-01", "-5.00": null }], weggelaten: { dubbel: 1 } });
  });

  test("two measurements on one date are two rows", () => {
    expect(matrix([m("2020-01-01", [-5, 10]), m("2020-01-01", [-5, 90])]).reeks).toEqual([
      { datum: "2020-01-01", "-5.00": 10 },
      { datum: "2020-01-01", "-5.00": 90 },
    ]);
  });

  test("one row per date, one column per depth from the top down, null without a usable value", () => {
    const all = [m("2000-01-01", [3, 50], [-10.5, 2]), m("2010-01-01", [3, 0], [-10.5, 2.5]), m("2020-01-01", [3, 60, "onbeslist"])];
    const { reeks, weggelaten } = matrix(all);
    expect(reeks).toEqual([
      { datum: "2000-01-01", "3.00": 50, "-10.50": 2 },
      { datum: "2010-01-01", "3.00": null, "-10.50": 2.5 },
      { datum: "2020-01-01", "3.00": null, "-10.50": null },
    ]);
    // a key like "3" would be moved to the front of every row by JavaScript
    expect(Object.keys(reeks[0] as object)).toEqual(["datum", "3.00", "-10.50"]);
    expect(weggelaten).toEqual({ nul: 1, onbeslist: 1 });
  });

  test("two different usable values at one depth and date: neither is picked", () => {
    expect(matrix([m("2020-01-01", [-5, 10], [-5, 90], [-6, 1], [-6, 7, "afgekeurd"])])).toEqual({
      reeks: [{ datum: "2020-01-01", "-5.00": null, "-6.00": 1 }],
      weggelaten: { dubbel: 1, afgekeurd: 1 },
    });
  });
});
