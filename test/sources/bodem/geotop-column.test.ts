/** geotop-column: the .das, the cell of a point, the ASCII reply and the layers cut from a column. Pure, synthetic data. */
import { describe, expect, test } from "bun:test";
import { layersOf, parseColumn, parseMeta, type Column, type Meta, type Profile } from "../../../src/sources/bodem/geotop-column.ts";
import { cellOf } from "../../../src/sources/bodem/tno-grid.ts";
import { arrays, ascii, das, type Arrays, type Run } from "./geotop-helpers.ts";

const META: Meta = { titel: "geotop v01r6s1 (100.0m * 100.0m * 0.5m", versie: "1.6.1", x0: 13600, y0: 338500, z0: -50, nx: 2646, ny: 2811, nz: 313 };
const AXES = { x: 121400, y: 487300, z0: -50, nz: 313 };

function column(runs: readonly Run[], top?: number): Column {
  const parsed = parseColumn(ascii(arrays(runs, { x: AXES.x, y: AXES.y, ...(top === undefined ? {} : { top }) })), AXES);
  if ("problem" in parsed) throw new Error(parsed.problem);
  return parsed.value;
}

function profile(runs: readonly Run[], depth = 30, top?: number): Profile {
  const p = layersOf(column(runs, top), -50, depth);
  if (!p) throw new Error("no column");
  return p;
}

const rows = (p: Profile) => p.lagen.map((l) => [l.vanM, l.totM, l.grondsoort, l.eenheid]);

describe("parseMeta", () => {
  test("reads title, version and the whole grid from the outer edges", () => {
    expect(parseMeta(das())).toEqual({ value: META });
  });

  test.each([
    ["geotop v01r6s1 (100.0m * 100.0m * 0.5m", "1.6.1"],
    ["geotop v01r10 (100m)", "1.10"],
    ["geotop v02r0s3", "2.0.3"],
    ["geotop next", "geotop next"],
  ])("version of %p is %p", (title, versie) => {
    expect(parseMeta(das({ title }))).toMatchObject({ value: { titel: title, versie } });
  });

  test.each<[string, string]>([
    ["no title", das().replace(/String title[^;]*;/, "")],
    ["no range of y", das().replace(/(y \{[^}]*)String actual_range[^;]*;/, "$1")],
    ["an origin of x off the 100 m lines", das({ x: [13650, 278250] })],
    ["an origin of y off the 100 m lines", das({ y: [338550, 619650] })],
    ["no whole number of cells", das({ x: [13600, 278250] })],
    ["no whole number of layers", das({ z: [-50, 106.7] })],
    ["a column far longer than a real one", das({ z: [-50, 951] })],
    ["an empty axis", das({ x: [13600, 13600] })],
  ])("%s is a problem", (_name, text) => {
    expect(parseMeta(text)).toHaveProperty("problem");
  });
});

test("parseMeta: line breaks before a block, and a block without a range", () => {
  expect(parseMeta(das().replace("    y {", "\r\n\n\t y {"))).toEqual({ value: META });
  expect(parseMeta(`x {\n}\n${das()}`)).toEqual({ value: META });
  for (const part of ["\n", "\r", "\u2028", "\nx {", "x { "]) expect(parseMeta(`String title "t"${part.repeat(200_000)}`)).toHaveProperty("problem");
});

describe("cellOf: coordinates are the south-west corner of a cell", () => {
  test.each<[string, number, number, { ix: number; iy: number; xVan: number; yVan: number } | undefined]>([
    ["on a line: the cell east and north of it", 121400, 487300, { ix: 1078, iy: 1488, xVan: 121400, yVan: 487300 }],
    ["1 cm west and south of it: the other cell", 121399.99, 487299.99, { ix: 1077, iy: 1487, xVan: 121300, yVan: 487200 }],
    ["1 cm short of the next line", 121499.99, 487399.99, { ix: 1078, iy: 1488, xVan: 121400, yVan: 487300 }],
    ["the first cell", 13600, 338500, { ix: 0, iy: 0, xVan: 13600, yVan: 338500 }],
    ["the last cell", 278199.99, 619599.99, { ix: 2645, iy: 2810, xVan: 278100, yVan: 619500 }],
    ["on the outer edge east", 278200, 487300, undefined],
    ["on the outer edge north", 121400, 619600, undefined],
    ["west of the grid", 13599.99, 487300, undefined],
    ["south of the grid", 121400, 338499.99, undefined],
  ])("%s", (_name, x, y, cell) => {
    expect(cellOf(META, x, y)).toEqual(cell);
  });
});

describe("parseColumn", () => {
  const good = () => arrays([{ n: 3 }], { x: AXES.x, y: AXES.y });
  const problem = (change: (a: Arrays) => void) => {
    const a = good();
    change(a);
    return parseColumn(ascii(a), AXES);
  };

  test("reads the thirteen arrays", () => {
    const c = column([{ n: 2, lithok: 6, strat: 5000, onzLk: 35, onzLs: 162, kans: { 5: 40, 6: 60 } }]);
    expect([c.strat.length, c.lithok.length, c.kans.length]).toEqual([313, 313, 9]);
    expect([c.strat[101], c.lithok[101], c.onzLk[101], c.onzLs[101], c.kans[4]?.[101], c.kans[5]?.[101]]).toEqual([5000, 6, 35, 162, 40, 60]);
  });

  test.each<[string, (a: Arrays) => void]>([
    ["another x", (a) => (a.x = [121500])],
    ["another y", (a) => (a.y = [487200])],
    ["other heights", (a) => (a.z = a.z.map((z) => z + 0.5))],
    ["one height off", (a) => (a.z[200] = 0)],
    ["a missing array", (a) => delete a.kans_7],
    ["an extra array", (a) => (a.extra = [1])],
    ["a short array", (a) => a.lithok?.pop()],
    ["a long array", (a) => a.onz_ls?.push(1)],
    ["a number that is not whole", (a) => ((a.onz_lk as number[])[3] = 0.5)],
    ["a unit without a class", (a) => ((a.strat as number[])[0] = 1100)],
    ["a class without a unit", (a) => ((a.lithok as number[])[0] = 2)],
  ])("%s is a problem", (_name, change) => {
    expect(problem(change)).toHaveProperty("problem");
  });

  test.each([
    ["not a reply", "<html></html>"],
    ["an empty value", ascii(good()).replace("strat.strat[0][0], 0,", "strat.strat[0][0], ,")],
    ["an array twice", `${ascii(good())}\nx, 121400`],
  ])("%s is a problem", (_name, text) => {
    expect(parseColumn(text, AXES)).toHaveProperty("problem");
  });
});

describe("layersOf", () => {
  test("the first layer is the top: depths count down from the top of the model", () => {
    const p = profile([
      { n: 2, lithok: 1, strat: 1090 },
      { n: 4, lithok: 2, strat: 1100 },
    ]);
    expect(p.bovenkantMNAP).toBe(1);
    expect(p.lagen.map((l) => [l.vanM, l.totM, l.vanMNAP, l.totMNAP, l.eenheid])).toEqual([
      [0, 1, 1, 0, "NUNIHO"],
      [1, 3, 0, -2, "NUNAWO"],
    ]);
  });

  test("layers merge on class AND unit; one voxel is a layer of its own", () => {
    const p = profile([
      { n: 1, lithok: 2, strat: 1090 },
      { n: 2, lithok: 2, strat: 1100 },
      { n: 1, lithok: 3, strat: 1100 },
      { n: 2, lithok: 2, strat: 1100 },
    ]);
    expect(rows(p)).toEqual([
      [0, 0.5, "klei", "NUNIHO"],
      [0.5, 1.5, "klei", "NUNAWO"],
      [1.5, 2, "kleiig zand, zandige klei en leem", "NUNAWO"],
      [2, 3, "klei", "NUNAWO"],
    ]);
    expect(p.perGrondsoort).toEqual([
      { grondsoort: "klei", dikteM: 2.5 },
      { grondsoort: "kleiig zand, zandige klei en leem", dikteM: 0.5 },
    ]);
  });

  test("two numbers with one unit code are one unit, with both names", () => {
    const p = profile([
      { n: 2, strat: 5170 },
      { n: 2, strat: 5180 },
    ]);
    expect(rows(p)).toEqual([[0, 2, "klei", "NUBR-VI"]]);
    expect(p.eenheden).toEqual([{ code: "NUBR-VI", naam: "Formatie van Ville / Formatie van Breda" }]);
  });

  test("names once per unit, in the order met", () => {
    const p = profile([
      { n: 1, lithok: 1, strat: 1090 },
      { n: 1, lithok: 2, strat: 1100 },
      { n: 1, lithok: 1, strat: 1090 },
    ]);
    expect(p.eenheden.map((e) => e.code)).toEqual(["NUNIHO", "NUNAWO"]);
  });

  test("the cut falls inside a layer, which is said to go on", () => {
    const p = profile(
      [
        { n: 4, lithok: 1 },
        { n: 20, lithok: 2 },
      ],
      5,
    );
    expect(rows(p).map((r) => r.slice(0, 3))).toEqual([
      [0, 2, "organisch materiaal (veen)"],
      [2, 5, "klei"],
    ]);
    expect([p.bereiktM, p.gaatDoor]).toEqual([5, true]);
    expect(p.perGrondsoort).toEqual([
      { grondsoort: "klei", dikteM: 3 },
      { grondsoort: "organisch materiaal (veen)", dikteM: 2 },
    ]);
  });

  test("a layer that ends at the cut does not go on", () => {
    const p = profile(
      [
        { n: 2, lithok: 1 },
        { n: 2, lithok: 2 },
      ],
      1,
    );
    expect([p.lagen.length, p.gaatDoor]).toEqual([1, false]);
  });

  test("asked deeper than the model: it stops at the base", () => {
    const p = profile([{ n: 102 }], 60);
    expect([p.bereiktM, p.basisMNAP, p.gaatDoor]).toEqual([51, -50, false]);
    expect(rows(p).map((r) => r.slice(0, 2))).toEqual([[0, 51]]);
  });

  test("an empty column is no profile", () => {
    expect(layersOf(column([]), -50, 30)).toBeUndefined();
  });

  test("an unknown unit and class are shown as their number", () => {
    const p = profile([{ n: 2, lithok: 12, strat: 7777, kans: {} }]);
    expect(p.lagen[0]).toMatchObject({ grondsoort: "12", eenheid: "7777", kansMinPct: null, kansMaxPct: null, waarschijnlijker: null });
    expect(p.eenheden).toEqual([{ code: "7777", naam: null }]);
    expect(p.onbekend).toBe(true);
  });

  test("a class or a unit without a name is enough to say so", () => {
    expect(profile([{ n: 2, lithok: 12, kans: {} }]).onbekend).toBe(true);
    expect(profile([{ n: 2, strat: 7777 }]).onbekend).toBe(true);
  });

  test("every class has the name TNO gives it", () => {
    const names = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((lithok) => profile([{ n: 1, lithok }]).lagen[0]?.grondsoort);
    expect(names).toEqual(["antropogeen", "organisch materiaal (veen)", "klei", "kleiig zand, zandige klei en leem", "4", "fijn zand", "midden zand", "grof zand", "grind", "schelpen"]);
  });

  test.each([
    [1000, "NUAAOP", "Antropogene afzettingen, opgebrachte grond"],
    [1090, "NUNIHO", "Formatie van Nieuwkoop, Hollandveen Laagpakket"],
    [1100, "NUNAWO", "Formatie van Naaldwijk, Laagpakket van Wormer"],
    [5110, "NUWA", "Formatie van Waalre"],
  ])("unit %p is %s", (strat, code, naam) => {
    expect(profile([{ n: 1, strat }]).eenheden).toEqual([{ code, naam }]);
  });

  test("a chance and an uncertainty of 0 count as values", () => {
    const p = profile([
      { n: 1, lithok: 2, onzLk: 0, onzLs: 0, kans: { 2: 0, 3: 100 } },
      { n: 1, lithok: 2, onzLk: 50, onzLs: 30, kans: { 2: 80, 3: 20 } },
    ]);
    expect(p.lagen[0]).toMatchObject({ kansMinPct: 0, kansMaxPct: 80, onzekerheidGrondsoort: 0.25, onzekerheidEenheid: 0.15, waarschijnlijker: "kleiig zand, zandige klei en leem", waarschijnlijkerPct: 60 });
  });

  test("a class with the same mean chance is not a likelier one", () => {
    expect(profile([{ n: 1, lithok: 2, kans: { 2: 50, 3: 50 } }]).lagen[0]).toMatchObject({ waarschijnlijker: null, waarschijnlijkerPct: null });
  });

  test("the mean chance of the likelier class is rounded to the nearest percent", () => {
    const p = profile([
      { n: 1, lithok: 2, kans: { 2: 30, 3: 70 } },
      { n: 1, lithok: 2, kans: { 2: 41, 3: 59 } },
    ]);
    expect(p.lagen[0]?.waarschijnlijkerPct).toBe(65);
  });

  test("chances are of the shown class, uncertainties the mean, the unit one can exceed 1", () => {
    const p = profile([
      { n: 1, lithok: 2, onzLk: 10, onzLs: 162, kans: { 2: 90, 3: 10 } },
      { n: 1, lithok: 2, onzLk: 40, onzLs: 100, kans: { 2: 41, 3: 59 } },
    ]);
    expect(p.lagen[0]).toMatchObject({ kansMinPct: 41, kansMaxPct: 90, onzekerheidGrondsoort: 0.25, onzekerheidEenheid: 1.31, waarschijnlijker: null, waarschijnlijkerPct: null });
    expect(p.onbekend).toBe(false);
  });

  test("another class with the higher mean chance is named", () => {
    const p = profile([
      { n: 1, lithok: 3, kans: { 2: 70, 3: 30 } },
      { n: 1, lithok: 3, kans: { 2: 40, 3: 45, 5: 15 } },
    ]);
    expect(p.lagen[0]).toMatchObject({ kansMinPct: 30, kansMaxPct: 45, waarschijnlijker: "klei", waarschijnlijkerPct: 55 });
  });

  test("antropogeen has no chance and no class uncertainty, but a unit uncertainty", () => {
    const p = profile([{ n: 2, lithok: 0, strat: 1000, onzLs: 44 }]);
    expect(p.lagen[0]).toMatchObject({ grondsoort: "antropogeen", kansMinPct: null, kansMaxPct: null, onzekerheidGrondsoort: null, onzekerheidEenheid: 0.44, waarschijnlijker: null });
  });

  test("values below 0 are no values", () => {
    const p = profile([{ n: 2, lithok: 2, onzLk: -127, onzLs: -127, kans: { 2: -127 } }]);
    expect(p.lagen[0]).toMatchObject({ kansMinPct: null, kansMaxPct: null, onzekerheidGrondsoort: null, onzekerheidEenheid: null });
  });

  test("a gap ends the layer, has no row, is named, and nothing merges across it", () => {
    const p = profile([{ n: 2 }, { n: 3, gap: true }, { n: 2 }]);
    expect(rows(p).map((r) => r.slice(0, 2))).toEqual([
      [0, 1],
      [2.5, 3.5],
    ]);
    expect(p.gaten).toEqual([{ vanMNAP: 0, totMNAP: -1.5 }]);
    expect(p.eenheden.map((e) => e.code)).toEqual(["NUNAWO"]);
    expect(p.perGrondsoort).toEqual([{ grondsoort: "klei", dikteM: 2 }]);
    expect([p.bereiktM, p.basisMNAP]).toEqual([3.5, -2.5]);
  });

  test("a gap at the cut is named only as far as the answer reaches", () => {
    const p = profile([{ n: 2 }, { n: 4, gap: true }, { n: 2 }], 2);
    expect(p.gaten).toEqual([{ vanMNAP: 0, totMNAP: -1 }]);
    expect([p.bereiktM, p.gaatDoor]).toEqual([2, false]);
  });
});
