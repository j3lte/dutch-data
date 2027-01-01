/** What the two models of TNO on dinodata.nl share as data: cells of 100 m in RD, and a version in the title. Pure. */

/** Width of a cell. */
export const CELL_M = 100;

export type Parsed<A> = { value: A } | { problem: string };

/** Lower edges (RD metres) and number of cells. */
export interface Grid {
  x0: number;
  y0: number;
  nx: number;
  ny: number;
}

export interface Cell {
  ix: number;
  iy: number;
  /** South-west corner: the coordinates of the files are corners, not centres. */
  xVan: number;
  yVan: number;
}

export function cellOf(grid: Grid, x: number, y: number): Cell | undefined {
  const ix = Math.floor(x / CELL_M) - grid.x0 / CELL_M;
  const iy = Math.floor(y / CELL_M) - grid.y0 / CELL_M;
  if (ix < 0 || ix >= grid.nx || iy < 0 || iy >= grid.ny) return undefined;
  return { ix, iy, xVan: grid.x0 + ix * CELL_M, yVan: grid.y0 + iy * CELL_M };
}

/** Lower edge and number of steps between two edges, which must lie on whole steps. */
export function axisOf(from: string | undefined, to: string | undefined, step: number): { lo: number; n: number } | undefined {
  const lo = Number(from);
  const n = (Number(to) - lo) / step;
  return Number.isInteger(n) && n > 0 && Number.isInteger(lo / step) ? { lo, n } : undefined;
}

const TITLE = /String title "([^"]*)"/;
const VERSION = /v(\d+)r(\d+)(?:s(\d+))?/;

export interface Title {
  titel: string;
  /** From the title (v01r6s1 is 1.6.1), else the title. */
  versie: string;
}

export function titleOf(das: string): Title | undefined {
  const titel = TITLE.exec(das)?.[1];
  if (titel === undefined) return undefined;
  const parts = VERSION.exec(titel)?.slice(1) ?? [];
  return { titel, versie: parts.length ? parts.filter((p) => p !== undefined).map(Number).join(".") : titel };
}
