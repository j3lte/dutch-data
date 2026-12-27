/**
 * GeoTOP as data: the grid in the .das, the cell of a point, one column of voxels from the ASCII reply and the layers
 * cut from it. Pure. A reply that is not exactly what was asked for is a `problem`: a shifted cell or a short array must
 * never read as a column.
 */
import { round } from "../../lib/numbers.ts";
import { LITHO, UNITS } from "./geotop-codes.ts";

/** Width of a cell and height of a voxel. */
export const CELL_M = 100;
export const LAYER_M = 0.5;
/** More voxels than this is no column we know (the grid has 313): nothing is built for it. */
const MAX_VOXELS = 2000;

export type Parsed<A> = { value: A } | { problem: string };

export interface Meta {
  titel: string;
  /** From the title (v01r6s1 is 1.6.1), else the title. */
  versie: string;
  /** Lower edges of the grid; RD metres, z in m NAP. */
  x0: number;
  y0: number;
  z0: number;
  nx: number;
  ny: number;
  nz: number;
}

const TITLE = /String title "([^"]*)"/;
const VERSION = /v(\d+)r(\d+)(?:s(\d+))?/;
/**
 * `actual_range` gives the outer edges of the grid, not the first and last coordinate. The lookbehind is the start of
 * the line: read from the name back, white space is looked at once.
 */
const RANGE = {
  x: /x \{(?<=^\s*x \{)[^{}]*?String actual_range "([^"\s]+) ([^"\s]+)"/m,
  y: /y \{(?<=^\s*y \{)[^{}]*?String actual_range "([^"\s]+) ([^"\s]+)"/m,
  z: /z \{(?<=^\s*z \{)[^{}]*?String actual_range "([^"\s]+) ([^"\s]+)"/m,
} as const;

/** Lower edge and number of cells: the edges must lie on whole cells of `step`. */
function axis(das: string, name: keyof typeof RANGE, step: number): { lo: number; n: number } | undefined {
  const found = RANGE[name].exec(das);
  const lo = Number(found?.[1]);
  const n = (Number(found?.[2]) - lo) / step;
  return Number.isInteger(n) && n > 0 && Number.isInteger(lo / step) ? { lo, n } : undefined;
}

function versionOf(title: string): string {
  const parts = VERSION.exec(title)?.slice(1) ?? [];
  return parts.length ? parts.filter((p) => p !== undefined).map(Number).join(".") : title;
}

export function parseMeta(das: string): Parsed<Meta> {
  const titel = TITLE.exec(das)?.[1];
  if (titel === undefined) return { problem: "the .das has no title" };
  const x = axis(das, "x", CELL_M);
  const y = axis(das, "y", CELL_M);
  const z = axis(das, "z", LAYER_M);
  if (!x || !y || !z || z.n > MAX_VOXELS) return { problem: `the .das has no grid of whole ${CELL_M} m cells and ${LAYER_M} m layers` };
  return { value: { titel, versie: versionOf(titel), x0: x.lo, y0: y.lo, z0: z.lo, nx: x.n, ny: y.n, nz: z.n } };
}

export interface Cell {
  ix: number;
  iy: number;
  /** South-west corner: the coordinates of the file are corners, not centres. */
  xVan: number;
  yVan: number;
}

export function cellOf(meta: Meta, x: number, y: number): Cell | undefined {
  const ix = Math.floor(x / CELL_M) - meta.x0 / CELL_M;
  const iy = Math.floor(y / CELL_M) - meta.y0 / CELL_M;
  if (ix < 0 || ix >= meta.nx || iy < 0 || iy >= meta.ny) return undefined;
  return { ix, iy, xVan: meta.x0 + ix * CELL_M, yVan: meta.y0 + iy * CELL_M };
}

/** The arrays of one column, bottom voxel first, as the file holds them. */
export const ARRAYS = ["strat", "lithok", "onz_lk", "onz_ls", "kans_1", "kans_2", "kans_3", "kans_4", "kans_5", "kans_6", "kans_7", "kans_8", "kans_9"] as const;
const AXES = ["x", "y", "z"] as const;
const NO_UNIT = 0;
const NO_CLASS = -127;

export interface Column {
  strat: number[];
  lithok: number[];
  onzLk: number[];
  onzLs: number[];
  /** kans[0] is kans_1: the chance of class 1. */
  kans: number[][];
}

export interface Asked {
  x: number;
  y: number;
  z0: number;
  nz: number;
}

/** `x` or `strat.strat[0][0]`. */
const NAME = /^(\w+)(?:\.\1(?:\[\d+\])+)?$/;
const WHOLE = /^\s*-?\d+\s*$/;
const DECIMAL = /^\s*-?\d+(?:\.\d+)?\s*$/;

function readRows(text: string): Parsed<Map<string, number[]>> {
  const [first, ...lines] = text.split("\n");
  if (!first?.startsWith("Dataset:")) return { problem: "not an ASCII reply" };
  const rows = new Map<string, number[]>();
  for (const line of lines) {
    if (!line.trim()) continue;
    const [head = "", ...values] = line.split(",");
    const name = NAME.exec(head.trim())?.[1];
    if (name === undefined || rows.has(name)) return { problem: `unexpected line "${head.slice(0, 40)}"` };
    const number = (AXES as readonly string[]).includes(name) ? DECIMAL : WHOLE;
    if (!values.every((v) => number.test(v))) return { problem: `${name} holds something else than numbers` };
    rows.set(name, values.map(Number));
  }
  return { value: rows };
}

function shapeProblem(rows: ReadonlyMap<string, number[]>, at: Asked): string | undefined {
  if (rows.size !== AXES.length + ARRAYS.length) return `${rows.size} arrays instead of ${AXES.length + ARRAYS.length}`;
  const short = [...AXES, ...ARRAYS].find((name) => rows.get(name)?.length !== (name === "x" || name === "y" ? 1 : at.nz));
  if (short) return `${short} is absent or has another length than asked`;
  if (rows.get("x")?.[0] !== at.x || rows.get("y")?.[0] !== at.y) return "the reply is of another cell than asked";
  return rows.get("z")?.every((z, k) => z === at.z0 + k * LAYER_M) ? undefined : "the reply has other heights than asked";
}

export function parseColumn(text: string, at: Asked): Parsed<Column> {
  const rows = readRows(text);
  if ("problem" in rows) return rows;
  const problem = shapeProblem(rows.value, at);
  if (problem) return { problem };
  const [strat = [], lithok = [], onzLk = [], onzLs = [], ...kans] = ARRAYS.map((name) => rows.value.get(name) as number[]);
  if (strat.some((unit, k) => (unit === NO_UNIT) !== (lithok[k] === NO_CLASS))) return { problem: "a voxel with a unit and no class, or the other way round" };
  return { value: { strat, lithok, onzLk, onzLs, kans } };
}

/** Every row has every key, null when absent. */
export interface Layer {
  vanM: number;
  totM: number;
  vanMNAP: number;
  totMNAP: number;
  grondsoort: string;
  eenheid: string;
  kansMinPct: number | null;
  kansMaxPct: number | null;
  onzekerheidGrondsoort: number | null;
  onzekerheidEenheid: number | null;
  waarschijnlijker: string | null;
  waarschijnlijkerPct: number | null;
}

export interface Profile {
  /** Top of the highest voxel with data. */
  bovenkantMNAP: number;
  /** Bottom of the lowest voxel with data. */
  basisMNAP: number;
  bereiktM: number;
  lagen: Layer[];
  eenheden: { code: string; naam: string | null }[];
  perGrondsoort: { grondsoort: string; dikteM: number }[];
  /** Voxels without data between voxels with data, within reach. */
  gaten: { vanMNAP: number; totMNAP: number }[];
  /** The last layer goes on below the cut. */
  gaatDoor: boolean;
  /** A class or a unit without a name. */
  onbekend: boolean;
}

/** Voxels `hi` down to `lo` (indices from the bottom) of one class and unit, or without data when `code` is absent. */
interface Run {
  hi: number;
  lo: number;
  lithok: number;
  code?: string;
}

function codeOf(unit: number): string {
  return UNITS[unit]?.[0] ?? String(unit);
}

function soilName(lithok: number): string {
  return LITHO[lithok] ?? String(lithok);
}

function runsOf(column: Column, top: number, low: number): Run[] {
  const runs: Run[] = [];
  for (let k = top; k >= low; k--) {
    const lithok = column.lithok[k] as number;
    const code = lithok === NO_CLASS ? undefined : codeOf(column.strat[k] as number);
    const last = runs.at(-1);
    if (last && last.lithok === lithok && last.code === code) last.lo = k;
    else runs.push({ hi: k, lo: k, lithok, ...(code === undefined ? {} : { code }) });
  }
  return runs;
}

/** The values of a run; below 0 is the file's "no value". */
function valuesOf(array: readonly number[] | undefined, run: Run): number[] {
  return array?.slice(run.lo, run.hi + 1).filter((v) => v >= 0) ?? [];
}

function mean(values: readonly number[]): number | undefined {
  return values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : undefined;
}

/** Uncertainties are stored in hundredths; the one of the unit is not scaled and can pass 1. */
function uncertainty(array: readonly number[], run: Run): number | null {
  const m = mean(valuesOf(array, run));
  return m === undefined ? null : round(m / 100, 2);
}

type Chances = Pick<Layer, "kansMinPct" | "kansMaxPct" | "waarschijnlijker" | "waarschijnlijkerPct">;

const NO_CHANCE: Chances = { kansMinPct: null, kansMaxPct: null, waarschijnlijker: null, waarschijnlijkerPct: null };

/** The chance of the shown class, and the class with a higher mean chance when there is one (nine classes). */
function chances(column: Column, run: Run): Chances {
  // antropogeen is not simulated: the file has zeros there
  const shown = run.lithok === 0 ? [] : valuesOf(column.kans[run.lithok - 1], run);
  const own = mean(shown);
  if (own === undefined) return NO_CHANCE;
  let best = { lithok: run.lithok, pct: own };
  for (const [i, array] of column.kans.entries()) {
    const pct = mean(valuesOf(array, run)) ?? 0;
    if (pct > best.pct) best = { lithok: i + 1, pct };
  }
  const likelier = best.lithok !== run.lithok;
  return {
    kansMinPct: Math.min(...shown),
    kansMaxPct: Math.max(...shown),
    waarschijnlijker: likelier ? soilName(best.lithok) : null,
    waarschijnlijkerPct: likelier ? Math.round(best.pct) : null,
  };
}

function layerOf(column: Column, run: Run, top: number, bovenkant: number): Layer {
  const vanM = (top - run.hi) * LAYER_M;
  const totM = (top - run.lo + 1) * LAYER_M;
  const { kansMinPct, kansMaxPct, waarschijnlijker, waarschijnlijkerPct } = chances(column, run);
  return {
    vanM,
    totM,
    vanMNAP: bovenkant - vanM,
    totMNAP: bovenkant - totM,
    grondsoort: soilName(run.lithok),
    eenheid: run.code as string,
    kansMinPct,
    kansMaxPct,
    onzekerheidGrondsoort: run.lithok === 0 ? null : uncertainty(column.onzLk, run),
    onzekerheidEenheid: uncertainty(column.onzLs, run),
    waarschijnlijker,
    waarschijnlijkerPct,
  };
}

/** One row per code, in the order met; two numbers can share a code. */
function unitsOf(column: Column, top: number, low: number): Profile["eenheden"] {
  const names = new Map<string, Set<string>>();
  for (let k = top; k >= low; k--) {
    const unit = column.strat[k] as number;
    if (unit === NO_UNIT) continue;
    const code = codeOf(unit);
    const set = names.get(code) ?? new Set<string>();
    const naam = UNITS[unit]?.[1];
    if (naam) set.add(naam);
    names.set(code, set);
  }
  return [...names].map(([code, set]) => ({ code, naam: set.size ? [...set].join(" / ") : null }));
}

/** Thickest first. */
function perClass(lagen: readonly Layer[]): Profile["perGrondsoort"] {
  const thickness = new Map<string, number>();
  for (const l of lagen) thickness.set(l.grondsoort, (thickness.get(l.grondsoort) ?? 0) + l.totM - l.vanM);
  return [...thickness].map(([grondsoort, dikteM]) => ({ grondsoort, dikteM })).sort((a, b) => b.dikteM - a.dikteM);
}

/** The layer below the cut is the one above it. */
function goesOn(column: Column, low: number): boolean {
  const lithok = column.lithok[low] as number;
  if (low === 0 || lithok === NO_CLASS || column.lithok[low - 1] !== lithok) return false;
  return codeOf(column.strat[low - 1] as number) === codeOf(column.strat[low] as number);
}

/** The column from its top down to `depthM`; undefined when no voxel has data. */
export function layersOf(column: Column, z0: number, depthM: number): Profile | undefined {
  const base = column.lithok.findIndex((v) => v !== NO_CLASS);
  if (base < 0) return undefined;
  const top = column.lithok.findLastIndex((v) => v !== NO_CLASS);
  const low = Math.max(base, top - depthM / LAYER_M + 1);
  const bovenkantMNAP = z0 + (top + 1) * LAYER_M;
  const runs = runsOf(column, top, low);
  const lagen = runs.filter((r) => r.code !== undefined).map((r) => layerOf(column, r, top, bovenkantMNAP));
  const eenheden = unitsOf(column, top, low);
  return {
    bovenkantMNAP,
    basisMNAP: z0 + base * LAYER_M,
    bereiktM: (top - low + 1) * LAYER_M,
    lagen,
    eenheden,
    perGrondsoort: perClass(lagen),
    gaten: runs.filter((r) => r.code === undefined).map((r) => ({ vanMNAP: z0 + (r.hi + 1) * LAYER_M, totMNAP: z0 + r.lo * LAYER_M })),
    gaatDoor: goesOn(column, low),
    onbekend: runs.some((r) => r.code !== undefined && LITHO[r.lithok] === undefined) || eenheden.some((e) => e.naam === null),
  };
}
