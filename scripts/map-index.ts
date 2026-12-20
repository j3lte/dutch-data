// Builds src/app/map/recorded-index.ts, the recorded copy of cartomap's index that dutch_data_map falls back on when
// cartomap.github.io is unreachable. Run by hand now and then (not in CI):
//
//   bun run scripts/map-index.ts                          fetch everything, politely, one request at a time
//   bun run scripts/map-index.ts --index index.csv --tree tree.json --topo-dir topo/
//                                                         read local copies instead (any flag left out is fetched)
//   (optional) --date 2026-12-20                          the date in the header, default today
//
// Inputs: (a) index.csv, (b) the gh-pages tree of github.com/cartomap/nl (GitHub API, file sizes), (c) the wgs84
// topojson of the newest year of each type, named <regio>_<jaar>.topojson in --topo-dir (feature count, and a check
// that every statcode starts with the prefix in src/app/map/regions.ts; postcode4 has `postcode`).
// It fails when a type has no entry in regions.ts, a prefix does not match, or a (type, year) lacks one of its 4 files.
// The output holds numbers and names only, no geometry.
import { readFileSync, writeFileSync } from "node:fs";
import { CARTOMAP_BASE, compactYears, fileUrl, parseIndex, type RecordedType } from "../src/app/map/index-csv.ts";
import { REGIO_INFO } from "../src/app/map/regions.ts";

const OUT = new URL("../src/app/map/recorded-index.ts", import.meta.url);
const TREE_URL = "https://api.github.com/repos/cartomap/nl/git/trees/gh-pages?recursive=1";
const POLITE_MS = 500;

interface TreeEntry {
  path: string;
  type: string;
  size?: number;
}

interface Summary {
  features: number;
  problems: string[];
}

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The properties of each geometry of the topology's first object, or undefined when it is no topology. */
function propertiesOf(topo: unknown): Json[] | undefined {
  if (!isObject(topo) || topo.type !== "Topology" || !isObject(topo.objects)) return undefined;
  const object = Object.values(topo.objects)[0];
  if (!isObject(object) || !Array.isArray(object.geometries)) return undefined;
  return object.geometries.map((g) => (isObject(g) && isObject(g.properties) ? g.properties : {}));
}

function codeProblem(regio: string, props: Json, prefix: string | undefined): string | undefined {
  if (prefix === undefined) return typeof props.postcode === "number" ? undefined : `${regio}: a feature without a numeric \`postcode\``;
  const code = props.statcode;
  return typeof code === "string" && code.startsWith(prefix) ? undefined : `${regio}: statcode ${JSON.stringify(code)} does not start with ${prefix}`;
}

/** Feature count of a wgs84 topojson, and what is wrong with its codes (at most 3 problems are kept). */
export function topoSummary(regio: string, topo: unknown, prefix: string | undefined): Summary {
  const all = propertiesOf(topo);
  if (!all) return { features: 0, problems: [`${regio}: not a TopoJSON topology`] };
  const problems = all.map((p) => codeProblem(regio, p, prefix)).filter((p): p is string => p !== undefined);
  return { features: all.length, problems: problems.slice(0, 3) };
}

/** Sizes by path of the blobs in the tree. */
function sizesOf(tree: readonly TreeEntry[]): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const e of tree) if (e.type === "blob" && typeof e.size === "number") sizes.set(e.path, e.size);
  return sizes;
}

const PROJECTIES = ["wgs84", "rd"] as const;
const FORMATEN = ["geojson", "topojson"] as const;

function pathOf(regio: string, jaar: number, p: string, f: string): string {
  return `${p}/${regio}_${jaar}.${f}`;
}

/** Every file of every (type, year) must be in the tree. */
function missingFiles(years: ReadonlyMap<string, readonly number[]>, sizes: ReadonlyMap<string, number>): string[] {
  const missing: string[] = [];
  for (const [regio, ys] of years) {
    for (const jaar of ys) {
      for (const p of PROJECTIES) for (const f of FORMATEN) if (!sizes.has(pathOf(regio, jaar, p, f))) missing.push(pathOf(regio, jaar, p, f));
    }
  }
  return missing;
}

function sizeOf(sizes: ReadonlyMap<string, number>, regio: string, jaar: number, p: string, f: string): number {
  return sizes.get(pathOf(regio, jaar, p, f)) as number;
}

function recordOf(regio: string, ys: readonly number[], sizes: ReadonlyMap<string, number>, features: number): RecordedType {
  const jaar = ys[ys.length - 1] as number;
  const of = (p: string) => ({ geojson: sizeOf(sizes, regio, jaar, p, "geojson"), topojson: sizeOf(sizes, regio, jaar, p, "topojson") });
  return { jaren: compactYears(ys), jaar, features, bytes: { wgs84: of("wgs84"), rd: of("rd") } };
}

/**
 * The recorded index of every type in `csv`. `topos` holds the parsed wgs84 topojson of each type's newest year, keyed
 * `<regio>_<jaar>`. Throws one Error listing every problem found.
 */
export function buildRecorded(csv: string, tree: readonly TreeEntry[], topos: ReadonlyMap<string, unknown>): Record<string, RecordedType> {
  const years = parseIndex(csv);
  const sizes = sizesOf(tree);
  const problems: string[] = [];
  const out: Record<string, RecordedType> = {};
  for (const regio of [...years.keys()].sort()) {
    const ys = years.get(regio) as number[];
    const info = REGIO_INFO[regio];
    if (!info) {
      problems.push(`${regio}: no entry in src/app/map/regions.ts`);
      continue;
    }
    const key = `${regio}_${ys[ys.length - 1]}`;
    const topo = topos.get(key);
    if (topo === undefined) {
      problems.push(`${key}: no topojson given`);
      continue;
    }
    const summary = topoSummary(regio, topo, info.prefix);
    problems.push(...summary.problems);
    out[regio] = recordOf(regio, ys, sizes, summary.features);
  }
  problems.push(...missingFiles(years, sizes).map((p) => `missing in the tree: ${p}`));
  if (problems.length > 0) throw new Error(`map-index: ${problems.length} problem(s):\n${problems.join("\n")}`);
  return out;
}

/** The text of recorded-index.ts. */
export function renderRecorded(recorded: Readonly<Record<string, RecordedType>>, date: string): string {
  const rows = Object.entries(recorded).map(([regio, r]) => {
    const b = r.bytes;
    return `  ${regio}: { jaren: "${r.jaren}", jaar: ${r.jaar}, features: ${r.features}, bytes: { wgs84: { geojson: ${b.wgs84.geojson}, topojson: ${b.wgs84.topojson} }, rd: { geojson: ${b.rd.geojson}, topojson: ${b.rd.topojson} } } },`;
  });
  return [
    `// Generated by scripts/map-index.ts on ${date}. Do not edit: run the script again.`,
    "// A recorded copy of cartomap's index (github.com/cartomap/nl): per type its years, and for the newest year the",
    "// feature count and the sizes of the four files. Numbers and names only, no geometry. dutch_data_map answers from",
    "// it when cartomap.github.io cannot be reached.",
    'import type { RecordedType } from "./index-csv.ts";',
    "",
    `export const RECORDED_DATE = "${date}";`,
    "",
    "export const RECORDED: Readonly<Record<string, RecordedType>> = {",
    ...rows,
    "};",
    "",
  ].join("\n");
}

function flag(args: readonly string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

const pause = () => new Promise<void>((r) => setTimeout(r, POLITE_MS));

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, { headers: { "user-agent": "dutch-data map-index script (+https://github.com/j3lte/dutch-data)" } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return await res.text();
}

async function topoFor(regio: string, jaar: number, dir: string | undefined): Promise<unknown> {
  const name = `${regio}_${jaar}.topojson`;
  if (dir !== undefined) return JSON.parse(readFileSync(`${dir}/${name}`, "utf8"));
  await pause();
  return JSON.parse(await fetchText(fileUrl(regio, jaar, "wgs84", "topojson")));
}

async function main(args: string[]): Promise<number> {
  const indexFile = flag(args, "--index");
  const treeFile = flag(args, "--tree");
  const topoDir = flag(args, "--topo-dir");
  const date = flag(args, "--date") ?? new Date().toISOString().slice(0, 10);
  const csv = indexFile !== undefined ? readFileSync(indexFile, "utf8") : await fetchText(`${CARTOMAP_BASE}/index.csv`);
  const treeText = treeFile !== undefined ? readFileSync(treeFile, "utf8") : (await pause(), await fetchText(TREE_URL));
  const tree = (JSON.parse(treeText) as { tree: TreeEntry[] }).tree;
  const topos = new Map<string, unknown>();
  // one at a time on purpose: a polite fetch of 36 files
  for (const [regio, ys] of parseIndex(csv)) {
    const jaar = ys[ys.length - 1] as number;
    topos.set(`${regio}_${jaar}`, await topoFor(regio, jaar, topoDir));
  }
  writeFileSync(OUT, renderRecorded(buildRecorded(csv, tree, topos), date));
  console.log(`wrote ${OUT.pathname.split("/").slice(-3).join("/")} (${topos.size} types)`);
  return 0;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.error(e instanceof Error ? e.message : e);
      process.exit(1);
    },
  );
}
