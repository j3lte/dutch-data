/** regis-column: the .das, and the ASCII reply read into units. Pure, synthetic data. */
import { describe, expect, test } from "bun:test";
import { parseColumn, parseMeta, type Column } from "../../../src/sources/bodem/regis-column.ts";
import { COLUMN, das, lines, NOTHING, type Row } from "./regis-helpers.ts";

const AT = { x: 136900, y: 455900 };
const reply = (rows: readonly Row[] = COLUMN, change: (l: string[]) => string[] = (l) => l) => change(lines(rows, AT)).join("\n");

function column(rows?: readonly Row[], change?: (l: string[]) => string[]): Column {
  const parsed = parseColumn(reply(rows, change), AT);
  if ("problem" in parsed) throw new Error(parsed.problem);
  return parsed.value;
}

/** Replaces the one line that starts with `start`. */
function swap(start: string, by: readonly string[]): (l: string[]) => string[] {
  return (l) => {
    if (l.filter((line) => line.startsWith(start)).length !== 1) throw new Error(`not one line ${start}`);
    return l.flatMap((line) => (line.startsWith(start) ? by : [line]));
  };
}

describe("parseMeta", () => {
  test("reads title, version and the whole grid from the outer edges", () => {
    expect(parseMeta(das())).toEqual({ value: { titel: "REGIS v02r2s3", versie: "2.2.3", x0: 0, y0: 300000, nx: 2800, ny: 3250 } });
  });

  test("a grid that moved moves along", () => {
    expect(parseMeta(das({ x: [10000, 10300], y: [299900, 300000] }))).toMatchObject({ value: { x0: 10000, y0: 299900, nx: 3, ny: 1 } });
  });

  test.each<[string, string]>([
    ["no title", das().replace(/String title[^;]*;/, "")],
    ["no minimum of y", das().replace("Int32 valid_min 300000;", "")],
    ["no maximum of x", das().replace("Int32 valid_max 280000;", "")],
    ["an origin off the 100 m lines", das({ x: [50, 280050] })],
    ["no whole number of cells", das({ y: [300000, 625050] })],
    ["an empty axis", das({ x: [100, 100] })],
    ["no x, only x_bounds", das().replace(" x {", " q {")],
  ])("%s is a problem", (_name, text) => {
    expect(parseMeta(text)).toHaveProperty("problem");
  });

  test("a long reply that is no .das is read in no time", () => {
    for (const part of ["\n", " ", "\t", "\nx {", "x { ", " valid_min 1;"]) expect(parseMeta(`String title "t"${part.repeat(100_000)}`)).toHaveProperty("problem");
  });
});

describe("parseColumn", () => {
  test("keeps the units that exist, from the top down, each value with its own unit", () => {
    expect(column()).toEqual({
      mv: 10,
      units: [
        { code: "NUhlc", top: 10, bottom: 8 },
        { code: "NUBXz2", top: 8, bottom: 7.5, kh: 6, sdh: 2 },
        { code: "NUBXz3", top: 7.5, bottom: 3.5, kh: 5, kD: 12.5, sdh: 2.5 },
        { code: "NUWAk1", top: 3.5, bottom: 1.5, kv: 0.002, c: 1000, sdv: 0.001 },
        { code: "NUMSc", top: 1.5, bottom: -18.5, kh: 2, kv: 0.01, kD: 40, c: 2000, sdh: 1, sdv: 0.02 },
        { code: "CKMAq", top: -18.5, bottom: -60.25, kD: 300 },
      ],
    });
  });

  test("a value that the file does not give is absent, never 0; a 0 in the file stays 0", () => {
    const [cover, sand] = column([{ code: "mv", top: 2 }, { code: "NUhlc", top: 2, bottom: 1 }, { code: "NUBXz2", top: 1, bottom: 0, kh: 5, kD: 0 }]).units;
    expect(Object.keys(cover ?? {})).toEqual(["code", "top", "bottom"]);
    expect(sand?.kD).toBe(0);
  });

  test("numbers with an exponent, and the fill value of netCDF", () => {
    const { units } = column(COLUMN, (l) => swap("c.c[5]", ["c.c[5][0], 2.71e+07"])(swap("kv.kv[5]", ["kv.kv[5][0], 1.1e-06"])(swap("sdv.sdv[5]", ["sdv.sdv[5][0], 9.96921e+36"])(l))));
    expect(units[3]).toEqual({ code: "NUWAk1", top: 3.5, bottom: 1.5, kv: 0.0000011, c: 27_100_000 });
  });

  test("blank lines and Windows line ends change nothing", () => {
    expect(parseColumn(reply().replaceAll("\n", "\r\n\r\n"), AT)).toEqual({ value: column() });
  });

  test("a cell without a model has no units and no top", () => {
    expect(column(NOTHING)).toEqual({ units: [] });
  });

  const clay: Row = { code: "NUWAk1", top: 1, bottom: 0, kv: 0.1 };
  test.each<[string, string, (l: string[]) => string[]]>([
    ["another x", "another cell", swap("x,", ["x, 137000"])],
    ["another y", "another cell", swap("y,", ["y, 456000"])],
    ["no x", "another cell", swap("x,", [])],
    ["x twice", "unexpected line", swap("x,", ["x, 136900", "x, 136900"])],
    ["no layer names", "do not start with mv", swap("layer,", [])],
    ["layer names twice", "unexpected line", (l) => [...l, l[3] as string]],
    ["other layers first", "do not start with mv", (l) => l.map((s) => s.replace('"mv", "NUhlc"', '"NUhlc", "mv"'))],
    ["a name that occurs twice", "occurs twice", (l) => l.map((s) => s.replace("NUWAk2", "NUWAk1"))],
    ["a layer name too few", "another length", (l) => l.map((s) => s.replace(', "CKMAq"', ""))],
    ["an array that is absent", "7 arrays", (l) => l.filter((s) => !s.startsWith("sdv."))],
    ["an array that was not asked", "9 arrays", (l) => [...l, "hgv.hgv[0][0], -9999"]],
    ["an array cut off at the end", "sdv is absent or has another length", (l) => l.slice(0, -1)],
    ["a value that is left out", "unexpected line", swap("kh.kh[4]", [])],
    ["two values that changed places", "unexpected line", (l) => { const i = l.findIndex((s) => s.startsWith("kh.kh[4]")); return [...l.slice(0, i), l[i + 1] as string, l[i] as string, ...l.slice(i + 2)]; }],
    ["a value that comes twice", "unexpected line", swap("kh.kh[4]", ["kh.kh[4][0], 5", "kh.kh[4][0], 5"])],
    ["text instead of a number", "unexpected line", swap("kh.kh[4]", ["kh.kh[4][0], nan"])],
    ["two cells in one row", "unexpected line", swap("kh.kh[4]", ["kh.kh[4][0], 5, 6"])],
    ["a second column", "unexpected line", swap("kh.kh[4]", ["kh.kh[4][1], 5"])],
    ["a top without a bottom", "without both edges", swap("bottom.bottom[5]", ["bottom.bottom[5][0], -9999"])],
    ["a value without edges", "without both edges", swap("kh.kh[2]", ["kh.kh[2][0], 5"])],
    ["a conductivity below 0", "kv below 0", swap("kv.kv[5]", ["kv.kv[5][0], -0.1"])],
    ["layers but no ground level", "layers without mv", swap("top.top[0]", ["top.top[0][0], -9999"])],
  ])("%s is a problem, never a shifted column", (_name, problem, change) => {
    expect(parseColumn(reply(COLUMN, change), AT)).toEqual({ problem: expect.stringContaining(problem) });
  });

  test("an error body is no column", () => {
    expect(parseColumn("Error {\n    code = 400;\n}", AT)).toEqual({ problem: "not an ASCII reply" });
    expect(parseColumn(reply([{ code: "mv", top: 1 }, clay]), { x: 0, y: 300000 })).toHaveProperty("problem");
  });
});
