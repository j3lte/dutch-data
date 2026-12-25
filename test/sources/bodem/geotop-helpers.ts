/**
 * A made-up GeoTOP server in the shape of www.dinodata.nl (recorded 2026-12-25): a .das and an ASCII reply, built from a
 * column the test describes from the top down. No model data: every number here is invented.
 */
import { text, world, type Route } from "../../support/effect.ts";

export interface Grid {
  title: string;
  x: readonly [number, number];
  y: readonly [number, number];
  z: readonly [number, number];
}

export const GRID: Grid = { title: "geotop v01r6s1 (100.0m * 100.0m * 0.5m", x: [13600, 278200], y: [338500, 619600], z: [-50, 106.5] };

const NZ = 313;

function variable(name: string, range: readonly [number, number]): string {
  return `    ${name} {\n        String units "m";\n        String actual_range "${range[0].toFixed(1)} ${range[1].toFixed(1)}";\n    }`;
}

export function das(grid: Partial<Grid> = {}): string {
  const g = { ...GRID, ...grid };
  return [
    "Attributes {",
    variable("x", g.x),
    variable("y", g.y),
    variable("z", g.z),
    '    strat {\n        String actual_range "-127 9999";\n    }',
    `    NC_GLOBAL {\n        String title "${g.title}";\n        String comment "GeoTOP (lithoklasse)";\n    }`,
    "}",
    "",
  ].join("\n");
}

/** A run of equal voxels, listed from the top down. `gap` voxels hold no data. */
export interface Run {
  n: number;
  lithok?: number;
  strat?: number;
  onzLk?: number;
  onzLs?: number;
  /** Chance in percent per class; the rest is 0. */
  kans?: Partial<Record<number, number>>;
  gap?: boolean;
}

export interface Arrays {
  x: number[];
  y: number[];
  z: number[];
  [name: string]: number[];
}

/** The arrays of a column whose first run starts at voxel `top` (from the bottom of the grid). */
export function arrays(runs: readonly Run[], at: { x: number; y: number; top?: number; z0?: number; nz?: number }): Arrays {
  const nz = at.nz ?? NZ;
  const z0 = at.z0 ?? -50;
  const out: Arrays = { x: [at.x], y: [at.y], z: Array.from({ length: nz }, (_, k) => z0 + k / 2) };
  const fill = (name: string, value: number) => (out[name] = new Array<number>(nz).fill(value));
  const strat = fill("strat", 0);
  const lithok = fill("lithok", -127);
  const onzLk = fill("onz_lk", -127);
  const onzLs = fill("onz_ls", -127);
  const kans = Array.from({ length: 9 }, (_, i) => fill(`kans_${i + 1}`, -127));
  let k = at.top ?? 101;
  for (const run of runs) {
    for (let i = 0; i < run.n; i++, k--) {
      if (run.gap) continue;
      const lk = run.lithok ?? 2;
      strat[k] = run.strat ?? 1100;
      lithok[k] = lk;
      onzLk[k] = run.onzLk ?? (lk === 0 ? 0 : 20);
      onzLs[k] = run.onzLs ?? 0;
      const chances: Partial<Record<number, number>> = run.kans ?? (lk === 0 ? {} : { [lk]: 100 });
      kans.forEach((a, c) => (a[k] = chances[c + 1] ?? 0));
    }
  }
  return out;
}

const PLAIN = new Set(["x", "y", "z"]);

export function ascii(a: Arrays): string {
  const rows = Object.entries(a).map(([name, values]) => `${PLAIN.has(name) ? name : `${name}.${name}[0][0]`}, ${values.join(", ")}`);
  return ["Dataset: geotop.nc", ...rows.flatMap((r) => [r, ""])].join("\n");
}

export interface Server {
  runs?: readonly Run[];
  grid?: Partial<Grid>;
  /** Voxel of the first run, counted from the bottom; default 101, so the top of the model is at 1 m NAP. */
  top?: number;
  /** Changes the arrays before they are sent. */
  tamper?: (a: Arrays) => void;
  das?: () => Response;
  column?: () => Response;
}

/** A column of 2 m: peat on clay. */
export const PEAT_ON_CLAY: readonly Run[] = [
  { n: 2, lithok: 1, strat: 1090 },
  { n: 2, lithok: 2, strat: 1100 },
];

export function geotop(server: Server = {}): Route {
  const grid = { ...GRID, ...server.grid };
  return (u) => {
    if (u.hostname !== "www.dinodata.nl") return undefined;
    if (u.pathname.endsWith(".das")) return server.das?.() ?? text(das(server.grid));
    if (server.column) return server.column();
    const m = /^\?x\[(\d+)\],y\[(\d+)\],/.exec(decodeURIComponent(u.search));
    if (!m) return text('Error {\n    code = 400;\n    message = "no constraint";\n}', 400);
    const nz = (grid.z[1] - grid.z[0]) * 2;
    const a = arrays(server.runs ?? PEAT_ON_CLAY, { x: grid.x[0] + Number(m[1]) * 100, y: grid.y[0] + Number(m[2]) * 100, z0: grid.z[0], nz, ...(server.top === undefined ? {} : { top: server.top }) });
    server.tamper?.(a);
    return text(ascii(a));
  };
}

/** The requests made to the GeoTOP server: "das" or the decoded constraint. */
export function geotopCalls(): string[] {
  return world()
    .calls.map((c) => new URL(c.url))
    .filter((u) => u.hostname === "www.dinodata.nl")
    .map((u) => (u.pathname.endsWith(".das") ? "das" : decodeURIComponent(u.search.slice(1))));
}
