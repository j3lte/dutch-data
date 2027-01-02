/**
 * Guards what `npm publish` ships: runs `npm pack --dry-run --json`, prints the file list and fails when it differs
 * from PACK_FILES or the tarball outgrows MAX_TARBALL_BYTES.
 *   bun run check:pack
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { sources } from "../src/app/registry.ts";
import { dataSources } from "./docs/pages.ts";

const root = join(import.meta.dirname, "..");

// Only the pictures that a page in the package shows. The banner and the overview are in the README, which loads them
// from GitHub; the one of the evals is in evals/README.md, which does not ship. `files` in package.json leaves them out.
const ASSETS = ["http-request", "release", "tool-call"];

// the docs for people ship too: an installed package is often what an agent reads. The pages follow the registry.
const DOCS: readonly string[] = [
  ...["adding-a-source", "cache", "clients", "releasing", "self-hosting"].map((name) => `docs/${name}.md`),
  ...ASSETS.flatMap((name) => [`docs/assets/${name}-dark.svg`, `docs/assets/${name}-light.svg`]),
  ...["README", "map", ...dataSources(sources).map((s) => s.id)].map((id) => `docs/sources/${id}.md`),
];

// `files` in package.json decides what ships; this list makes every change to it a deliberate one. The bundle, the
// lazily loaded PDF reader and its licences, the docs, plus what the registry page and npm itself need.
export const PACK_FILES: readonly string[] = [
  "CHANGELOG.md",
  "LICENSE",
  "README.md",
  "dist/dutch-data.js",
  "dist/pdf.js",
  "dist/pdf.js.LICENSES.txt",
  ...DOCS,
  "package.json",
];

// 0.1.0 packs to ~740 kB, most of it dist/pdf.js; 12 sources (2026-12-21, #100) pack to ~1.0 MB as the bundle grows
// with each source. 2026-12-22 (#134): 1.27 MB with cbg, whose list of assessed medicine ingredient names alone packs to
// ~40 kB. 2026-12-24 (#146): 1.36 MB with dso, its client, document reader and four tools. The same day (#170):
// 1.46 MB with docs/, so that an installed package has a page per source. 2027-01-01 (#229): 1.55 MB
// with bodem_cpt and bodem_regis, their code and their docs, no new file or dependency. 2027-01-02: 1.60 MB with CSV files
// of CBS tables and fixes; nothing is in the bundle twice, and no file is without a reader. Past 1.7 MB something got
// bundled or shipped by accident.
export const MAX_TARBALL_BYTES = 1_700_000;

export interface PackFile {
  path: string;
  size: number;
}

export interface PackReport {
  filename: string;
  size: number;
  unpackedSize: number;
  files: PackFile[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isPackFile(v: unknown): v is PackFile {
  return isRecord(v) && typeof v.path === "string" && typeof v.size === "number";
}

function isPackReport(v: unknown): v is PackReport {
  return (
    isRecord(v) &&
    typeof v.filename === "string" &&
    typeof v.size === "number" &&
    typeof v.unpackedSize === "number" &&
    Array.isArray(v.files) &&
    v.files.every(isPackFile)
  );
}

/** The single package report in `npm pack --dry-run --json` output (an array with one entry per package). */
export function parsePackOutput(stdout: string): PackReport {
  const parsed: unknown = JSON.parse(stdout);
  if (!Array.isArray(parsed) || parsed.length !== 1) throw new Error("expected one package in npm pack --json output");
  const [report] = parsed as unknown[];
  if (!isPackReport(report)) throw new Error("unexpected npm pack --json output: no filename, size or files");
  return report;
}

export function formatBytes(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)} MB` : `${(n / 1000).toFixed(1)} kB`;
}

/** Everything wrong with the package: files missing or not allowed, and a tarball over budget. Empty when fine. */
export function packProblems(report: PackReport, allowed: readonly string[], maxBytes: number): string[] {
  const actual = new Set(report.files.map((f) => f.path));
  const expected = new Set(allowed);
  const problems: string[] = [];
  for (const p of expected) if (!actual.has(p)) problems.push(`missing from the package: ${p}`);
  for (const p of actual) if (!expected.has(p)) problems.push(`not on the allowlist: ${p}`);
  if (report.size > maxBytes) {
    problems.push(`tarball is ${formatBytes(report.size)}, over the ${formatBytes(maxBytes)} budget`);
  }
  return problems;
}

function npmPack(): PackReport {
  const r = spawnSync("npm", ["pack", "--dry-run", "--json"], { cwd: root, encoding: "utf8" });
  if (r.status !== 0) {
    console.error(r.stderr);
    throw new Error(`npm pack --dry-run failed (exit ${r.status ?? "signal"})`);
  }
  return parsePackOutput(r.stdout);
}

function main(): void {
  const report = npmPack();
  const files = report.files.toSorted((a, b) => a.path.localeCompare(b.path));
  for (const f of files) console.log(`${formatBytes(f.size).padStart(10)}  ${f.path}`);
  console.log(`${report.filename}: ${files.length} files, ${formatBytes(report.size)} packed, ${formatBytes(report.unpackedSize)} unpacked`);
  const problems = packProblems(report, PACK_FILES, MAX_TARBALL_BYTES);
  if (problems.length > 0) {
    for (const p of problems) console.error(p);
    console.error("change package.json `files`, or PACK_FILES / MAX_TARBALL_BYTES in scripts/check-pack.ts if intended");
    process.exit(1);
  }
  console.error("package contents ok");
}

if (import.meta.main) main();
