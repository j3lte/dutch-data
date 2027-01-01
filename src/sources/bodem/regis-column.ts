/**
 * REGIS II as data: the grid in the .das, one column of units from the ASCII reply and the layers made of it. Pure. A
 * reply that is not exactly what was asked for is a `problem`: a shifted or short array must never read as a column.
 */
import { round } from "../../lib/numbers.ts";
import { UNITS } from "./regis-codes.ts";
import { axisOf, CELL_M, titleOf, type Grid, type Parsed, type Title } from "./tno-grid.ts";

export interface Meta extends Grid, Title {}

/** `valid_min` and `valid_max` are the outer edges of the grid: the last cell starts 100 m before the maximum. */
function axis(das: string, name: "x" | "y"): { lo: number; n: number } | undefined {
  const block = new RegExp(`^[ \\t]*${name} \\{([^{}]*)\\}`, "m").exec(das)?.[1] ?? "";
  return axisOf(/ valid_min (-?\d+);/.exec(block)?.[1], / valid_max (-?\d+);/.exec(block)?.[1], CELL_M);
}

export function parseMeta(das: string): Parsed<Meta> {
  const title = titleOf(das);
  if (!title) return { problem: "the .das has no title" };
  const x = axis(das, "x");
  const y = axis(das, "y");
  if (!x || !y) return { problem: `the .das has no grid of whole ${CELL_M} m cells` };
  return { value: { ...title, x0: x.lo, y0: y.lo, nx: x.n, ny: y.n } };
}

/** The arrays of one column, as the file names them. */
export const ARRAYS = ["top", "bottom", "kh", "kv", "kD", "c", "sdh", "sdv"] as const;
type ArrayName = (typeof ARRAYS)[number];
const VALUES = ["kh", "kv", "kD", "c", "sdh", "sdv"] as const;

/**
 * One unit that exists in the cell. A value the file does not give is absent, never 0. A few cells have a unit with its
 * top some cm below its bottom, without values: TNO knows them (note "Aandachtspunten REGIS II v2r2", 2017), and NUEEz3
 * at 165050,460250 was still so in v2.2.3 on 2027-01-01.
 */
export interface Unit extends Partial<Record<(typeof VALUES)[number], number>> {
  code: string;
  top: number;
  bottom: number;
}

export interface Column {
  /** Ground level or water bottom in m NAP; absent where the model has nothing. */
  mv?: number;
  /** From the top down, in the order of the file. */
  units: Unit[];
}

/** The pseudo layer of the file with the top of the model. */
const SURFACE = "mv";
const MISSING = -9999;
/** The netCDF fill value is 9.97e36. */
const FILL = 1e30;

const LAYERS = /^layer((?:, "[\w-]+")+)$/;
const AXIS = /^([xy]), (-?\d+(?:\.\d+)?)$/;
const VALUE = /^(\w+)\.\1\[(\d+)\]\[0\], (-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;

interface Rows {
  layers?: string[];
  at: Partial<Record<"x" | "y", number>>;
  arrays: Map<string, number[]>;
}

/** Puts one line in its place; false when it has none. The index must follow on: no value may slip a layer. */
function place(rows: Rows, line: string): boolean {
  const value = VALUE.exec(line);
  if (value) {
    const [, name = "", index, number] = value;
    const array = rows.arrays.get(name) ?? [];
    rows.arrays.set(name, array);
    return array.push(Number(number)) === Number(index) + 1;
  }
  const axisRow = AXIS.exec(line);
  if (axisRow) {
    const name = axisRow[1] as "x" | "y";
    if (rows.at[name] !== undefined) return false;
    rows.at[name] = Number(axisRow[2]);
    return true;
  }
  const names = LAYERS.exec(line)?.[1];
  if (names === undefined || rows.layers) return false;
  rows.layers = [...names.matchAll(/"([^"]+)"/g)].map((m) => m[1] as string);
  return true;
}

function readRows(text: string): Parsed<Rows> {
  const [first, ...lines] = text.split("\n");
  if (!first?.startsWith("Dataset:")) return { problem: "not an ASCII reply" };
  const rows: Rows = { at: {}, arrays: new Map() };
  for (const raw of lines) {
    const line = raw.trim();
    if (line && !place(rows, line)) return { problem: `unexpected line "${line.slice(0, 40)}"` };
  }
  return { value: rows };
}

function shapeProblem({ layers = [], at, arrays }: Rows, asked: { x: number; y: number }): string | undefined {
  if (at.x !== asked.x || at.y !== asked.y) return "the reply is of another cell than asked";
  if (layers[0] !== SURFACE || new Set(layers).size !== layers.length) return `the layers do not start with ${SURFACE}, or a name occurs twice`;
  if (arrays.size !== ARRAYS.length) return `${arrays.size} arrays instead of ${ARRAYS.length}`;
  const short = ARRAYS.find((name) => arrays.get(name)?.length !== layers.length);
  return short ? `${short} is absent or has another length than the layers` : undefined;
}

function given(value: number | undefined): number | undefined {
  return value === undefined || value === MISSING || value > FILL ? undefined : value;
}

/** A unit without edges does not exist here; one that is half there is a file we do not know. */
function unitOf(code: string, row: Partial<Record<ArrayName, number>>): Parsed<Unit | undefined> {
  const { top, bottom, ...values } = row;
  if (top === undefined && bottom === undefined && Object.keys(values).length === 0) return { value: undefined };
  if (top === undefined || bottom === undefined) return { problem: `${code} has values without both edges` };
  const negative = VALUES.find((name) => (values[name] ?? 0) < 0);
  return negative ? { problem: `${code} has a ${negative} below 0` } : { value: { code, top, bottom, ...values } };
}

export function parseColumn(text: string, asked: { x: number; y: number }): Parsed<Column> {
  const read = readRows(text);
  if ("problem" in read) return read;
  const problem = shapeProblem(read.value, asked);
  if (problem) return { problem };
  const { layers = [], arrays } = read.value;
  const rowAt = (k: number): Partial<Record<ArrayName, number>> =>
    Object.fromEntries(ARRAYS.flatMap((name) => {
      const value = given(arrays.get(name)?.[k]);
      return value === undefined ? [] : [[name, value]];
    }));
  const units: Unit[] = [];
  for (let k = 1; k < layers.length; k++) {
    const unit = unitOf(layers[k] as string, rowAt(k));
    if ("problem" in unit) return unit;
    if (unit.value) units.push(unit.value);
  }
  const mv = rowAt(0).top;
  if (mv === undefined && units.length) return { problem: `layers without ${SURFACE}` };
  return { value: { ...(mv === undefined ? {} : { mv }), units } };
}

/** Every row has every key, null when the file gives no value. */
export interface Layer {
  vanM: number;
  totM: number;
  vanMNAP: number;
  totMNAP: number;
  eenheid: string;
  naam: string | null;
  khMPerDag: number | null;
  khSdMPerDag: number | null;
  kvMPerDag: number | null;
  kvSdMPerDag: number | null;
  kDM2PerDag: number | null;
  cDagen: number | null;
}

export interface Profile {
  bovenkantMNAP: number;
  /** Bottom of the lowest layer of the model here, also when it is not shown. */
  basisMNAP: number;
  /** Bottom of the last layer shown, in m below the top. */
  bereiktM: number;
  lagen: Layer[];
  /** Layers shown for which the file gives no value at all. */
  zonderWaarden: { eenheid: string; dikteM: number }[];
  /** Units left out because their top is below their bottom. */
  omgekeerd: string[];
  /** Above the depth asked for: where a layer does not start at the end of the one above, or the first lies below the top. A gap when vanMNAP is the higher, else an overlap. */
  naden: { vanMNAP: number; totMNAP: number }[];
  /** Layers that start below the depth asked for. */
  nietGetoond: number;
}

/** Layers join to the cm; what is left where a reversed unit was left out is no gap. */
const JOINT_M = 0.1;

/** The file gives centimetres; a difference of two of them has float noise. */
function depth(top: number, at: number): number {
  return round(top - at, 2);
}

function layerOf(mv: number, u: Unit): Layer {
  return {
    vanM: depth(mv, u.top),
    totM: depth(mv, u.bottom),
    vanMNAP: u.top,
    totMNAP: u.bottom,
    eenheid: u.code,
    naam: UNITS[u.code] ?? null,
    khMPerDag: u.kh ?? null,
    khSdMPerDag: u.sdh ?? null,
    kvMPerDag: u.kv ?? null,
    kvSdMPerDag: u.sdv ?? null,
    kDM2PerDag: u.kD ?? null,
    cDagen: u.c ?? null,
  };
}

/**
 * The layers from the top down, whole: kD and c are of a whole layer, so one is never cut at `depthM`. With a depth,
 * those that start above it. Undefined when the model has nothing here.
 */
export function layersOf({ mv, units }: Column, depthM = Infinity): Profile | undefined {
  const sound = units.filter((u) => u.top >= u.bottom);
  const last = sound.at(-1);
  if (mv === undefined || !last) return undefined;
  const shown = sound.filter((u) => depth(mv, u.top) < depthM);
  const lagen = shown.map((u) => layerOf(mv, u));
  return {
    bovenkantMNAP: mv,
    basisMNAP: last.bottom,
    bereiktM: lagen.at(-1)?.totM ?? 0,
    lagen,
    zonderWaarden: shown.filter((u) => VALUES.every((name) => u[name] === undefined)).map((u) => ({ eenheid: u.code, dikteM: depth(u.top, u.bottom) })),
    omgekeerd: units.filter((u) => u.top < u.bottom && depth(mv, u.top) < depthM).map((u) => u.code),
    naden: sound.flatMap((u, i) => {
      const end = sound[i - 1]?.bottom ?? mv;
      const none = Math.abs(end - u.top) <= JOINT_M || depth(mv, Math.max(end, u.top)) >= depthM || (i === 0 && u.top > mv);
      return none ? [] : [{ vanMNAP: end, totMNAP: u.top }];
    }),
    nietGetoond: sound.length - shown.length,
  };
}
