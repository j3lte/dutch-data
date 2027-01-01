/**
 * A made-up REGIS II server in the shape of www.dinodata.nl (recorded 2027-01-01): a .das and an ASCII reply, built from
 * the units the test names. No model data: every number here is invented.
 */
import { text, world, type Route } from "../../support/effect.ts";

export interface Grid {
  title: string;
  x: readonly [number, number];
  y: readonly [number, number];
}

export const GRID: Grid = { title: "REGIS v02r2s3", x: [0, 280000], y: [300000, 625000] };

function variable(name: string, [min, max]: readonly [number, number]): string {
  return `    ${name} {\n        String units "m";\n        Int32 valid_min ${min};\n        Int32 valid_max ${max};\n    }`;
}

export function das(grid: Partial<Grid> = {}): string {
  const g = { ...GRID, ...grid };
  return ["Attributes {", variable("x", g.x), variable("y", g.y), '    x_bounds {\n        String comment "left and right";\n    }', `    NC_GLOBAL {\n        String title "${g.title}";\n    }`, "}", ""].join("\n");
}

const NAMES = ["top", "bottom", "kh", "kv", "kD", "c", "sdh", "sdv"] as const;
/** A layer of the file; what is left out is -9999. */
export type Row = { code: string } & Partial<Record<(typeof NAMES)[number], number>>;

/** Made-up column: a cover without values, dry sand, wet sand, clay, a complex unit and limestone; two units are absent. */
export const COLUMN: readonly Row[] = [
  { code: "mv", top: 10 },
  { code: "NUhlc", top: 10, bottom: 8 },
  { code: "NUBXz1" },
  { code: "NUBXz2", top: 8, bottom: 7.5, kh: 6, sdh: 2 },
  { code: "NUBXz3", top: 7.5, bottom: 3.5, kh: 5, kD: 12.5, sdh: 2.5 },
  { code: "NUWAk1", top: 3.5, bottom: 1.5, kv: 0.002, c: 1000, sdv: 0.001 },
  { code: "NUWAk2" },
  { code: "NUMSc", top: 1.5, bottom: -18.5, kh: 2, kv: 0.01, kD: 40, c: 2000, sdh: 1, sdv: 0.02 },
  { code: "CKMAq", top: -18.5, bottom: -60.25, kD: 300 },
];
/** In the grid, outside the model. */
export const NOTHING: readonly Row[] = COLUMN.map(({ code }) => ({ code }));

/** The lines of the reply, so that a test can change one. */
export function lines(rows: readonly Row[], at: { x: number; y: number }): string[] {
  const values = NAMES.flatMap((name) => rows.map((row, k) => `${name}.${name}[${k}][0], ${row[name] ?? -9999}`));
  return ["Dataset: REGIS.nc", `x, ${at.x}`, `y, ${at.y}`, `layer, ${rows.map((r) => `"${r.code}"`).join(", ")}`, ...values];
}

export interface Server {
  rows?: readonly Row[];
  grid?: Partial<Grid>;
  /** Changes the lines before they are sent. */
  tamper?: (l: string[]) => string[];
  das?: () => Response;
  column?: () => Response;
}

const PATH = "/opendap/REGIS/REGIS.nc";

export function regis(server: Server = {}): Route {
  const grid = { ...GRID, ...server.grid };
  return (u) => {
    if (u.hostname !== "www.dinodata.nl" || !u.pathname.startsWith(PATH)) return undefined;
    if (u.pathname.endsWith(".das")) return server.das?.() ?? text(das(server.grid));
    if (server.column) return server.column();
    const m = /^\?x\[(\d+)\],y\[(\d+)\],/.exec(decodeURIComponent(u.search));
    if (!m) return text('Error {\n    code = 400;\n    message = "no constraint";\n}', 400);
    const reply = lines(server.rows ?? COLUMN, { x: grid.x[0] + Number(m[1]) * 100, y: grid.y[0] + Number(m[2]) * 100 });
    return text(`${(server.tamper?.(reply) ?? reply).join("\n")}\n`);
  };
}

/** The requests made for REGIS II: "das" or the decoded constraint. */
export function regisCalls(): string[] {
  return world()
    .calls.map((c) => new URL(c.url))
    .filter((u) => u.hostname === "www.dinodata.nl" && u.pathname.startsWith(PATH))
    .map((u) => (u.pathname.endsWith(".das") ? "das" : decodeURIComponent(u.search.slice(1))));
}
