/**
 * Dev-only generator for src/sources/lucht/stations-seed.json, the Luchtmeetnet station list with coordinates.
 *
 * Why it exists: the list endpoint (/stations) returns only number and name. Coordinates, type, municipality and
 * components need one /stations/<number> call per station. With ~103 stations that exceeds the documented limit of
 * 100 requests per 5 minutes, so the tools cannot build the index per call. The committed seed holds the detail;
 * at runtime only the 5 list pages are fetched and new station numbers are looked up individually.
 *
 * Run: bun scripts/lucht-stations.ts   (takes ~6-7 minutes: one request per 3.5 s, ~86 requests per 5 minutes)
 * Refresh: when Luchtmeetnet adds or removes stations (the runtime index logs numbers missing from the seed), and
 * at least once a year.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
const outFile = join(root, "src", "sources", "lucht", "stations-seed.json");
const BASE = "https://api.luchtmeetnet.nl/open_api";
const USER_AGENT = `dutch-data/${pkg.version} (+https://github.com/j3lte/dutch-data)`;
const SPACING_MS = 3500;
const RETRY_WAIT_MS = 60_000;

interface ListPage {
  pagination: { last_page: number };
  data: { number: string; location: string }[];
}
interface Detail {
  data: {
    type?: string | null;
    components?: string[] | null;
    geometry?: { coordinates?: [number, number] } | null;
    municipality?: string | null;
    organisation?: string | null;
    location?: string | null;
  };
}
interface Station {
  number: string;
  location: string;
  lat: number | null;
  lon: number | null;
  type: string | null;
  gemeente: string | null;
  organisatie: string | null;
  components: string[];
}

let lastRequest = 0;
let requests = 0;

function log(message: string): void {
  process.stderr.write(`${message}\n`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function get<T>(path: string): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const wait = lastRequest + SPACING_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequest = Date.now();
    requests++;
    const response = await fetch(`${BASE}${path}`, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" } });
    if (response.ok) return (await response.json()) as T;
    const retryable = response.status === 429 || response.status >= 500;
    if (!retryable || attempt > 1) throw new Error(`${path}: HTTP ${response.status}`);
    log(`${path}: HTTP ${response.status}, retrying in 60 s`);
    await sleep(RETRY_WAIT_MS);
  }
}

function round5(value: number): number {
  return Math.round(value * 1e5) / 1e5;
}

function text(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

async function main(): Promise<void> {
  const listed = new Map<string, string>();
  const first = await get<ListPage>("/stations?page=1");
  const lastPage = first.pagination.last_page;
  for (const s of first.data) listed.set(s.number, s.location);
  for (let page = 2; page <= lastPage; page++) {
    const next = await get<ListPage>(`/stations?page=${page}`);
    for (const s of next.data) listed.set(s.number, s.location);
    log(`list page ${page}/${lastPage}: ${listed.size} stations`);
  }

  const stations: Station[] = [];
  const numbers = [...listed.keys()].sort();
  for (const [i, number] of numbers.entries()) {
    const { data } = await get<Detail>(`/stations/${encodeURIComponent(number)}`);
    const coordinates = data.geometry?.coordinates;
    stations.push({
      number,
      location: text(data.location) ?? listed.get(number) ?? number,
      lat: coordinates ? round5(coordinates[1]) : null,
      lon: coordinates ? round5(coordinates[0]) : null,
      type: text(data.type),
      gemeente: text(data.municipality),
      organisatie: text(data.organisation),
      components: [...(data.components ?? [])].sort(),
    });
    log(`${i + 1}/${numbers.length} ${number} ${data.location ?? ""} (${requests} requests)`);
  }

  stations.sort((a, b) => (a.number < b.number ? -1 : a.number > b.number ? 1 : 0));
  const checked = new Date().toISOString().slice(0, 10);
  writeFileSync(outFile, `${JSON.stringify({ checked, stations }, null, 2)}\n`);
  log(`wrote ${stations.length} stations to ${outFile}`);
}

await main();
