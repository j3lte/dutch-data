/** cpt-values: the values of one CPT read, placed on a depth axis and thinned. */
import { describe, expect, test } from "bun:test";
import { cappedStep, COLUMNS, conductivity, fittingStep, measuredColumns, place, readRows, stepFor, thin, type Measured, type Point, type Reading } from "../../../src/sources/bodem/cpt-values.ts";
import { fixture } from "./helpers.ts";

const MISSING = "-999999";
const ENCODING = `<swe:encoding><swe:TextEncoding decimalSeparator="." tokenSeparator="," blockSeparator=";"/></swe:encoding>`;

/** One row of 25 tokens: track length, depth, conductivity and inclination resultant; the rest missing. */
function row(l: string, d = MISSING, ec = MISSING, incl = MISSING): string {
  const t = Array<string>(25).fill(MISSING);
  [t[0], t[1], t[10], t[15]] = [l, d, ec, incl];
  return t.join(",");
}

const block = (rows: string[], encoding = ENCODING) => `${encoding}<cptcommon:values>${rows.join(";")};</cptcommon:values>`;

const parameters = (names: readonly string[]) => `<cptcommon:parameters>${names.map((n) => `<cptcommon:${n}>${n === "depth" ? "ja" : "nee"}</cptcommon:${n}>`).join("")}</cptcommon:parameters>`;
const NAMES = COLUMNS.map(([element]) => element);

const NO_CONE = { qc: null, fs: null, rf: null };
const reading = (l: number, more: Partial<Reading> = {}): Reading => ({ l, d: null, ec: null, incl: null, ...NO_CONE, ...more });
const points = (...p: [number, number | null][]): Point[] => p.map(([mm, ec]) => ({ mm, ec, ...NO_CONE }));
const measuredAt = (...p: [number, number][]): Measured[] => p.map(([mm, ec]) => ({ mm, ec, ...NO_CONE }));

const used = (...p: [number, number][]) => ({ used: measuredAt(...p), zeros: [] });

describe("the shape of the object", () => {
  test("25 columns in the order of the catalogue, with their Dutch names", () => {
    expect(COLUMNS).toHaveLength(25);
    expect(COLUMNS[0]).toEqual(["penetrationLength", "sondeertrajectlengte"]);
    expect(COLUMNS[10]).toEqual(["electricalConductivity", "elektrische geleidbaarheid"]);
    expect(COLUMNS[24]).toEqual(["frictionRatio", "wrijvingsgetal"]);
  });

  test("the parameters of a real object are the same names in the same order", () => {
    const measured = measuredColumns(fixture("object-cpt-ec.xml"));
    expect(Array.isArray(measured)).toBe(true);
    expect((measured as boolean[])[10]).toBe(true);
    expect((measuredColumns(fixture("object-cpt-plain.xml")) as boolean[])[10]).toBe(false);
  });

  test.each<[string, string]>([
    ["no parameters", "<a/>"],
    ["a name less", parameters(NAMES.slice(0, 24))],
    ["two names swapped", parameters([NAMES[1] as string, NAMES[0] as string, ...NAMES.slice(2)])],
    ["a name more", parameters([...NAMES, "gammaRadiation"])],
  ])("%s is not known", (_name, xml) => expect(measuredColumns(xml)).toBeString());

  test("rows are read; -999999 is missing and 0 is a value", () => {
    expect(readRows(block([row("1.000", "0.990", "0.000", "2"), row("1.020")]))).toEqual([
      { l: 1, d: 0.99, ec: 0, incl: 2, ...NO_CONE },
      { l: 1.02, d: null, ec: null, incl: null, ...NO_CONE },
    ]);
  });

  test("cone resistance, friction and friction ratio are the columns 4, 19 and 25", () => {
    const t = row("1.000").split(",");
    [t[3], t[18], t[24]] = ["2.5", "-0.001", "1.4"];
    expect(readRows(block([t.join(",")]))).toMatchObject([{ qc: 2.5, fs: -0.001, rf: 1.4 }]);
  });

  test.each<[string, string]>([
    ["another decimal sign", block([row("1")], ENCODING.replace('decimalSeparator="."', 'decimalSeparator=","'))],
    ["another token separator", block([row("1")], ENCODING.replace('tokenSeparator=","', 'tokenSeparator=" "'))],
    ["another block separator", block([row("1")], ENCODING.replace('blockSeparator=";"', 'blockSeparator="|"'))],
    ["no values", ENCODING],
    ["24 tokens", block([row("1").split(",").slice(1).join(",")])],
    ["a track length below 0", block([row("-0.010")])],
    ["a track length above 200 m", block([row("1000000")])],
    ["an endless track length", block([row("1e300")])],
    ["a depth below 0", block([row("1", "-0.010")])],
    ["a depth above 200 m", block([row("1", "200.01")])],
    ["26 tokens", block([`${row("1")},1`])],
    ["an empty token", block([row("1", "1", "")])],
    ["a token of blanks", block([row("1", " ")])],
    ["a word", block([row("1", "x")])],
    ["an empty row", block([row("1"), "", row("2")])],
    ["no track length", block([row(MISSING)])],
  ])("%s is not known", (_name, xml) => expect(readRows(xml)).toBeString());
});

describe("place", () => {
  test("by depth, sorted, when the depth starts at the track length", () => {
    const p = place([reading(2, { d: 1.9, ec: 2 }), reading(1, { d: 0.99, ec: 1 })], true);
    expect(p).toMatchObject({ langs: "diepte", dropped: 0, tiltM: null, endMm: 1900 });
    expect(p.points).toEqual(points([990, 1], [1900, 2]));
  });

  test("a point carries cone resistance, friction and ratio", () => {
    expect(place([reading(1, { d: 1, qc: 2, fs: 0.1, rf: 5 })], true).points).toEqual([{ mm: 1000, ec: null, qc: 2, fs: 0.1, rf: 5 }]);
  });

  test("a row without a depth cannot be placed", () => {
    const p = place([reading(1, { d: 1, ec: 1 }), reading(2, { ec: 2 })], true);
    expect(p).toMatchObject({ langs: "diepte", dropped: 1, endMm: 1000 });
    expect(p.points).toHaveLength(1);
  });

  test.each<[string, Reading[], boolean]>([
    ["depth not among the parameters", [reading(1, { d: 1 })], false],
    ["no row has a depth", [reading(1), reading(2)], true],
  ])("by track length: %s", (_name, rows, measured) => {
    const p = place(rows, measured);
    expect(p).toMatchObject({ langs: "sondeertrajectlengte", dropped: 0 });
    expect(p).not.toHaveProperty("depthShortM");
  });

  test.each<[number, string, number | undefined]>([
    [0.1, "diepte", undefined],
    [0.101, "sondeertrajectlengte", 0.101],
    [1.28, "sondeertrajectlengte", 1.28],
  ])("a depth that starts %d m short of the track length: %s", (short, langs, depthShortM) => {
    const p = place([reading(2, { d: 2 - short, ec: 1 }), reading(3, { d: 3 - short - 0.01 })], true);
    expect(p.langs).toBe(langs as never);
    expect(p.depthShortM).toBe(depthShortM);
  });

  test("tilt: what the track length is longer than the depth, over the sorted rows", () => {
    const p = place([reading(20, { incl: 10 }), reading(0, { incl: 30 }), reading(10, { incl: 0 })], false);
    expect(p.tiltM).toBeCloseTo(10 * (1 - Math.cos((10 * Math.PI) / 180)), 9);
  });

  test("few rows without an inclination take the nearest one above, the first ones the first one below", () => {
    const rows = Array.from({ length: 40 }, (_, i) => reading(i, { incl: i === 0 || i === 20 ? null : i < 20 ? 10 : 0 }));
    expect(place(rows, false).tiltM).toBeCloseTo(20 * (1 - Math.cos((10 * Math.PI) / 180)), 9);
  });

  test("no tilt when more than 5 % of the rows have no inclination", () => {
    expect(place([reading(0, { incl: 0 }), reading(1)], false).tiltM).toBeNull();
  });
});

describe("conductivity", () => {
  test("missing and exact zeros are left out and counted", () => {
    const s = conductivity(points([0, 0], [10, 0.5], [20, null], [30, 0.2], [40, 2], [50, 0.2], [60, 2], [70, 0]));
    expect(s.used).toEqual(measuredAt([10, 0.5], [30, 0.2], [40, 2], [50, 0.2], [60, 2]));
    expect(s).toMatchObject({ zonderWaarde: 1, zeros: measuredAt([0, 0], [70, 0]), laagste: { mm: 30, ec: 0.2 }, hoogste: { mm: 40, ec: 2 } });
    expect(s.high).toEqual(measuredAt([40, 2], [60, 2]));
  });

  test("the extent counts a 0 and not a missing one", () => {
    expect(conductivity(points([0, null], [10, 0], [20, 0.5], [30, null])).extent).toEqual([10, 20]);
    expect(conductivity(points([0, null])).extent).toBeUndefined();
  });

  test("2 S/m is high, 1.95 is not", () => {
    expect(conductivity(points([0, 1.95], [10, 2])).high).toEqual(measuredAt([10, 2]));
  });

  test("nothing usable has no lowest or highest", () => {
    expect(conductivity(points([0, 0], [10, null]))).toMatchObject({ used: [], laagste: undefined, hoogste: undefined });
  });
});

describe("steps", () => {
  test.each<[number, number, number, number]>([
    [0, 1200, 0, 20],
    [0, 1220, 0, 50],
    [0, 3000, 0, 50],
    [0, 20_000, 0, 500],
    [14_000, 19_620, 0, 100],
    [0, 200_000, 0, 5000],
    [500, 500, 0, 20],
  ])("from %i to %i mm from %i: step %i mm, at most 60 steps", (a, b, origin, step) => expect(stepFor(a, b, origin)).toBe(step));

  test("an own step with more than 300 steps gives the smallest that fits", () => {
    expect(fittingStep(0, 6000, 0, 20)).toBeUndefined();
    expect(fittingStep(0, 6020, 0, 20)).toBe(21);
    expect(fittingStep(0, 200_000, 0, 20)).toBe(667);
    // the edges are counted from the origin, so a range that starts between two edges needs one more
    expect(fittingStep(1, 6001, 0, 20)).toBe(21);
  });

  test("a step too fine gives the smallest fixed step from it on with at most 300 steps", () => {
    expect(cappedStep(0, 6000, 0, 20)).toBe(20);
    expect(cappedStep(0, 10_000, 0, 20)).toBe(50);
    expect(cappedStep(0, 200_000, 0, 30)).toBe(1000);
  });

  test("[from, to), but a last reading on an edge belongs to the step before it", () => {
    const rows = thin(used([0, 1], [100, 3], [200, 5]), { a: 0, b: 200, origin: 0, step: 100 });
    expect(rows).toEqual([
      { fromMm: 0, toMm: 100, gem: 1, min: 1, max: 1, metingen: 1, zeros: 0 },
      { fromMm: 100, toMm: 200, gem: 4, min: 3, max: 5, metingen: 2, zeros: 0 },
    ]);
  });

  test("0.1 m steps hold what lies in them: whole mm, no float drift", () => {
    const rows = thin(used(...Array.from({ length: 30 }, (_, i): [number, number] => [i * 100, 1])), { a: 0, b: 2900, origin: 0, step: 100 });
    expect(rows.map((r) => r.metingen)).toEqual([...Array<number>(28).fill(1), 2]);
    expect(rows[28]).toMatchObject({ fromMm: 2800, toMm: 2900 });
  });

  test("zeros are counted in their own step and nowhere else", () => {
    const rows = thin({ used: measuredAt([0, 0.002], [250, 0.3]), zeros: measuredAt([50, 0], [100, 0], [150, 0], [300, 0]) }, { a: 0, b: 300, origin: 0, step: 100 });
    expect(rows.map((r) => [r.gem, r.metingen, r.zeros])).toEqual([[0.002, 1, 1], [null, 0, 2], [0.3, 1, 1]]);
  });

  test("a gap gives a row without values", () => {
    expect(thin(used([0, 1], [250, 1]), { a: 0, b: 250, origin: 0, step: 100 })[1]).toEqual({ fromMm: 100, toMm: 200, gem: null, min: null, max: null, metingen: 0, zeros: 0 });
  });

  test("edges count from the origin and stop at an asked end only", () => {
    const p = measuredAt([150, 1], [350, 2]);
    expect(thin({ used: p, zeros: [] }, { a: 150, b: 350, origin: 150, step: 100 }).map((r) => [r.fromMm, r.toMm])).toEqual([
      [150, 250],
      [250, 350],
    ]);
    expect(thin({ used: p, zeros: [] }, { a: 150, b: 350, origin: 0, step: 100 }).map((r) => [r.fromMm, r.toMm])).toEqual([
      [100, 200],
      [200, 300],
      [300, 400],
    ]);
    expect(thin({ used: p, zeros: [] }, { a: 150, b: 350, origin: 0, step: 100, end: 360 }).at(-1)?.toMm).toBe(360);
  });

  test("one reading on the edge of the origin is one step", () => {
    expect(thin(used([0, 1]), { a: 0, b: 0, origin: 0, step: 20 })).toEqual([{ fromMm: 0, toMm: 20, gem: 1, min: 1, max: 1, metingen: 1, zeros: 0 }]);
  });

  test("means, lowest and highest have 3 decimals", () => {
    expect(thin(used([0, 0.0011], [1, 0.0012], [2, 0.0014]), { a: 0, b: 2, origin: 0, step: 20 })[0]).toMatchObject({ gem: 0.001, min: 0.001, max: 0.001 });
  });
});

describe("real objects", () => {
  test("the dissipation tests have values of their own, which are not read", () => {
    const xml = fixture("object-cpt-dissipation.xml");
    const test = /<cptcommon:conePenetrationTest[\s>][\s\S]*?<\/cptcommon:conePenetrationTest>/.exec(xml)?.[0] as string;
    expect(xml.match(/<cptcommon:values>/g)).toHaveLength(3);
    expect(readRows(test)).toHaveLength(62);
  });
});
