/**
 * Dev-only generator for src/sources/kiesraad/elections-seed.json, the list of elections in the Databank
 * Verkiezingsuitslagen.
 *
 * Why it exists: the site lists its elections on HTML pages only, and no tool parses HTML. The seed holds, per
 * election from 1918 on, the code and the national turnout; for a GR election with a subtype (herindeling,
 * uitgestelde or nieuwe verkiezing) also the subtype and the gemeenten that voted, from its CSV. Soort and date
 * follow from the code. Left out: before 1918 (districts, no party results) and elections that answer HTTP 500.
 *
 * Run: bun scripts/kiesraad-elections.ts            (~18 list pages plus one CSV per GR with a subtype, 3 per second)
 *      bun scripts/kiesraad-elections.ts <folder>   (from local copies: <folder>/l/<page>.html, <folder>/g/<code>.csv)
 * Refresh after every election; `bun run test:live kiesraad` fails when the seed is behind the site's first page.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { completingChain } from "../src/core/http/public-url.ts";
import { splitCsvLine } from "../src/lib/csv.ts";
import { INTERMEDIATES } from "../src/sources/kiesraad/ca.ts";

export const BASE = "https://www.verkiezingsuitslagen.nl";

export interface Listed {
  code: string;
  subtype: string;
  /** National turnout in %, null where the list gives none. */
  opkomst: number | null;
}

const ITEM = /<a href="\/verkiezingen\/detail\/([A-Z]{2}\d{8})">([\s\S]*?)<\/a>/g;
const SUBTYPE = /class="subtype[^"]*">([^<]*)</;
const VALUE = /class="value">([^<]*)</;

/** The elections of one list page (/Verkiezingen/index/<n>), in page order (newest first). */
export function parseList(html: string): Listed[] {
  return [...html.matchAll(ITEM)].map((m) => {
    const value = VALUE.exec(m[2] ?? "")?.[1]?.replace("%", "").replace(",", ".").trim();
    return { code: m[1] ?? "", subtype: (SUBTYPE.exec(m[2] ?? "")?.[1] ?? "").trim(), opkomst: value ? Number(value) : null };
  });
}

/** The first election the databank has results for (universal suffrage, party lists). */
const FIRST = "1918";
/** Listed, but its results answer HTTP 500. */
const BROKEN: ReadonlySet<string> = new Set(["GR19561123"]);

export type SeedEntry = [code: string, opkomst: number | null] | [code: string, opkomst: number | null, subtype: string, gemeenten: string[]];

function log(message: string): void {
  process.stderr.write(`${message}\n`);
}

export async function get(path: string): Promise<string> {
  await new Promise((resolve) => setTimeout(resolve, 334));
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")) as { version: string };
  // the site sends its leaf certificate only, as for the server (ca.ts)
  const tls = await Effect.runPromise(completingChain(INTERMEDIATES));
  const response = await fetch(`${BASE}${path}`, { ...tls, headers: { "User-Agent": `dutch-data/${pkg.version} (+https://github.com/j3lte/dutch-data)` } });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.text();
}

async function listed(folder: string | undefined): Promise<Listed[]> {
  const all = new Map<string, Listed>();
  for (let page = 1; page <= 100; page++) {
    let html: string;
    try {
      html = folder ? readFileSync(join(folder, "l", `${page}.html`), "utf8") : await get(`/Verkiezingen/index/${page}`);
    } catch (e) {
      if (folder) break;
      throw e;
    }
    const before = all.size;
    for (const item of parseList(html)) all.set(item.code, item);
    if (all.size === before) break;
  }
  return [...all.values()];
}

/** The GM codes of an election's CSV (column 2). */
async function gemeenten(code: string, folder: string | undefined): Promise<string[]> {
  const csv = folder ? readFileSync(join(folder, "g", `${code}.csv`), "utf8") : await get(`/uitslag/verkiezing/${code}/gemeenten`);
  const codes = new Set<string>();
  for (const line of csv.split("\n").slice(1)) {
    const gm = splitCsvLine(line, ";")[1];
    if (gm) codes.add(`GM${gm.slice(1)}`);
  }
  return [...codes].sort();
}

async function main(): Promise<void> {
  const folder = process.argv[2];
  const out: SeedEntry[] = [];
  for (const item of await listed(folder)) {
    if (item.code.slice(2, 6) < FIRST || BROKEN.has(item.code)) continue;
    if (item.code.startsWith("GR") && item.subtype) out.push([item.code, item.opkomst, item.subtype, await gemeenten(item.code, folder)]);
    else out.push([item.code, item.opkomst]);
  }
  const file = join(import.meta.dirname, "..", "src", "sources", "kiesraad", "elections-seed.json");
  writeFileSync(file, `[\n${out.map((e) => JSON.stringify(e)).join(",\n")}\n]\n`);
  log(`${out.length} elections written`);
}

if (import.meta.main) await main();
