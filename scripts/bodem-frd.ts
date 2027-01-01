/**
 * Dev-only generator for src/sources/bodem/frd-seed.json: the well, place and period of every formation resistance
 * dossier (FRD) of the BRO. Its API has no list of all dossiers and no search by place, and the list per owner needs an
 * owner that is already known, so the ids are asked one by one until GAP ids past the last one exist no more. The ids
 * found are then compared with the list of each owner, and a difference is a failure.
 *
 *   bun run scripts/bodem-frd.ts <raw-dir>
 *
 * Every raw answer is kept in <raw-dir>, so a broken run goes on where it was. A refresh is the same command: a dossier
 * can get new measurements and ids are not handed out in order, so every id is asked again once the kept answer is a
 * week old, about 560 requests. At most 1.4 requests a second.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseFrd, type Frd } from "../src/sources/bodem/frd.ts";
import type { FrdSeed, GeenPlaats, SeedRow, Unplaced } from "../src/sources/bodem/frd-index.ts";
import { wellFacts, type Feature, type WellFacts } from "../src/sources/bodem/wells.ts";

const BRO = "https://publiek.broservices.nl/gm/frd/v1";
const WELLS = "https://api.pdok.nl/tno/bro-grondwatermonitoring-in-samenhang-karakteristieken/ogc/v1/collections/gm_gmw/items";
const UA = "dutch-data (+https://github.com/j3lte/dutch-data)";
const OUT = join(import.meta.dirname, "..", "src", "sources", "bodem", "frd-seed.json");
const GAP = 200;
const PAUSE_MS = 700;
const WEEK_MS = 7 * 86_400_000;
const WELLS_PER_REQUEST = 50;
/** This many unexpected answers in a row: the server is down or refuses us, so stop. */
const MAX_ODD = 5;

const OWNER = /<(?:\w+:)?deliveryAccountableParty>(\d+)</;

export interface Read {
  owner: string;
  frd: Frd;
}

export interface SeedInput {
  today: string;
  dossiers: readonly Read[];
  wells: ReadonlyMap<string, WellFacts>;
}

export function frdId(n: number): string {
  return `FRD${String(n).padStart(12, "0")}`;
}

/** A dossier as the seed needs it; undefined for an id that does not exist. Anything else is an error. */
export function readDossier(xml: string): Read | undefined {
  if (xml.includes("bestaat niet")) return undefined;
  const frd = parseFrd(xml);
  const owner = OWNER.exec(xml)?.[1];
  if (!frd || owner === undefined) throw new Error(`no FRD: ${xml.slice(0, 300)}`);
  return { owner, frd };
}

/** Whether a kept answer must be asked again. */
export function isStale(ageMs: number): boolean {
  return ageMs >= WEEK_MS;
}

type Placed = WellFacts & { lat: number; lon: number };

function isPlaced(at: WellFacts | undefined): at is Placed {
  return at !== undefined && at.lat !== null && at.lon !== null;
}

function reasonOf(at: WellFacts | undefined): GeenPlaats {
  if (at === undefined) return "geenGegevens";
  return at.verwijderd ? "verwijderd" : "zonderPositie";
}

function rowOf(frd: Frd, at: Placed): SeedRow {
  const { metingen } = frd;
  let high = -Infinity;
  let low = Infinity;
  for (const { waarden } of metingen) {
    for (const { z } of waarden) {
      high = Math.max(high, z);
      low = Math.min(low, z);
    }
  }
  const measured = high >= low;
  return [frd.frd, frd.gmw, frd.buis, at.lat, at.lon, metingen[0]?.datum ?? null, metingen.at(-1)?.datum ?? null, metingen.length, measured ? high : null, measured ? low : null, at.maaiveld, at.referentie];
}

export function buildSeed({ today, dossiers, wells }: SeedInput): FrdSeed {
  const rows: SeedRow[] = [];
  const zonderPlaats: Unplaced[] = [];
  const uitRegistratie: string[] = [];
  const owners = new Set<string>();
  for (const { owner, frd } of dossiers) {
    owners.add(owner);
    const at = wells.get(frd.gmw);
    if (frd.uitRegistratie) uitRegistratie.push(frd.frd);
    else if (!isPlaced(at)) zonderPlaats.push([frd.frd, frd.metingen.length, reasonOf(at)]);
    else rows.push(rowOf(frd, at));
  }
  return { gecontroleerd: today, bronhouders: [...owners].toSorted(), zonderPlaats: zonderPlaats.toSorted((a, b) => a[0].localeCompare(b[0])), uitRegistratie: uitRegistratie.toSorted(), dossiers: rows.toSorted((a, b) => a[0].localeCompare(b[0])) };
}

/** Where the scan and BRO's list of an owner differ. */
export function missingIds(dossiers: readonly Read[], listed: ReadonlyMap<string, readonly string[]>): string[] {
  const out: string[] = [];
  // a handful of owners, so one pass over the dossiers for each is cheap
  for (const [owner, ids] of listed) {
    const scanned = new Set(dossiers.filter((d) => d.owner === owner).map((d) => d.frd.frd));
    const known = new Set(ids);
    for (const id of ids) if (!scanned.has(id)) out.push(`${owner}: ${id} listed by BRO, not scanned`);
    for (const id of scanned) if (!known.has(id)) out.push(`${owner}: ${id} scanned, not listed by BRO`);
  }
  return out;
}

let requests = 0;
let odd = 0;

async function pause(): Promise<void> {
  await new Promise((r) => setTimeout(r, PAUSE_MS));
}

/** One dossier or BRO's "bestaat niet", kept; undefined after any other answer. */
async function ask(id: string, at: string): Promise<string | undefined> {
  await pause();
  requests++;
  const fault = await fetch(`${BRO}/objects/${id}`, { headers: { "user-agent": UA, accept: "application/xml" }, signal: AbortSignal.timeout(30_000) }).then(
    async (res) => {
      const body = await res.text();
      if (!(res.status === 200 && body.includes("dispatchDocument>")) && !(res.status === 400 && body.includes("bestaat niet"))) return `${res.status} ${body.slice(0, 200)}`;
      writeFileSync(at, body);
      return undefined;
    },
    (e: unknown) => String(e),
  );
  if (fault === undefined) {
    odd = 0;
    return readFileSync(at, "utf8");
  }
  console.error(`${id}: ${fault}`);
  if (++odd >= MAX_ODD) throw new Error(`${MAX_ODD} unexpected answers in a row: stopped`);
  return undefined;
}

interface Scanned {
  dossiers: Read[];
  failed: string[];
  /** Day of the oldest dossier answer used. */
  oldest: string;
}

async function scan(dir: string): Promise<Scanned> {
  const out: Scanned = { dossiers: [], failed: [], oldest: "9999" };
  for (let n = 1, last = 0; n <= last + GAP; n++) {
    const id = frdId(n);
    const at = join(dir, `${id}.xml`);
    const fresh = existsSync(at) && !isStale(Date.now() - statSync(at).mtimeMs);
    const xml = fresh ? readFileSync(at, "utf8") : await ask(id, at);
    if (xml === undefined) out.failed.push(id);
    const read = xml === undefined ? undefined : readDossier(xml);
    if (!read) continue;
    last = n;
    out.dossiers.push(read);
    const day = statSync(at).mtime.toISOString().slice(0, 10);
    if (day < out.oldest) out.oldest = day;
  }
  return out;
}

async function json<T>(url: string): Promise<T> {
  await pause();
  requests++;
  const res = await fetch(url, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return (await res.json()) as T;
}

async function ownerIds(owners: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (const owner of owners) out.set(owner, (await json<{ broIds: string[] }>(`${BRO}/bro-ids?bronhouder=${owner}`)).broIds);
  return out;
}

async function wellsOf(ids: readonly string[]): Promise<Map<string, WellFacts>> {
  const out = new Map<string, WellFacts>();
  for (let i = 0; i < ids.length; i += WELLS_PER_REQUEST) {
    const filter = `bro_id IN (${ids.slice(i, i + WELLS_PER_REQUEST).map((id) => `'${id}'`).join(",")})`;
    const { features } = await json<{ features: Feature[] }>(`${WELLS}?${new URLSearchParams({ f: "json", limit: "1000", "filter-lang": "cql2-text", filter })}`);
    for (const f of features) {
      out.set(String(f.properties.bro_id), wellFacts(f));
    }
  }
  return out;
}

async function main(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const { dossiers, failed, oldest } = await scan(dir);
  if (failed.length > 0) throw new Error(`not read: ${failed.join(", ")}. Run the same command again.`);
  const differences = missingIds(dossiers, await ownerIds([...new Set(dossiers.map((d) => d.owner))].toSorted()));
  if (differences.length > 0) throw new Error(`the scan and /bro-ids differ:\n${differences.join("\n")}`);
  const wells = await wellsOf([...new Set(dossiers.map((d) => d.frd.gmw))].toSorted());
  const seed = buildSeed({ today: oldest, dossiers, wells });
  writeFileSync(OUT, `${JSON.stringify(seed)}\n`);
  const filled = seed.dossiers.filter((d) => d[7] > 0).length;
  console.error(`${seed.dossiers.length} dossiers, ${filled} with measurements, ${seed.zonderPlaats.length} without a place, ${seed.uitRegistratie.length} deregistered, ${seed.bronhouders.length} owners; ${requests} requests; wrote ${OUT}`);
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (dir === undefined) throw new Error("usage: bun run scripts/bodem-frd.ts <raw-dir>");
  await main(dir);
}
