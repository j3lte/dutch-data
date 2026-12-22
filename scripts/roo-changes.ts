/**
 * Dev-only generator for src/sources/roo/changes-seed.json:
 *   - every change event (wijzigingsgebeurtenissen), one request each: too many for a tool call;
 *   - the earlier state (name) behind each Toestandswijziging;
 *   - which organisations had already ended, which the list endpoint does not say;
 *   - every body's code, type and name, so that a lookup by name needs no list request.
 * Events and versions do not change once registered, except future ones, which the tools fetch again.
 *
 *   bun run scripts/roo-changes.ts <raw-dir>
 *
 * Every raw answer is kept in <raw-dir> and an answer that is there is not asked again. Refresh: delete list.json,
 * active.json, events.json and the files of future events there, then run again.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compactEvent, endedByEvents, type ChangeEvent, type RawEvent } from "../src/sources/roo/events.ts";
import { codeOf, typeFromUri } from "../src/sources/roo/model.ts";
import type { Seed, Version } from "../src/sources/roo/seed-format.ts";

const BASE = "https://api-organisaties.overheid.nl/v1";
const UA = "dutch-data (+https://github.com/j3lte/dutch-data)";
const OUT = join(import.meta.dirname, "..", "src", "sources", "roo", "changes-seed.json");
/** Types of which a body without an active classification is a former one (checked against the official counts). */
const EXACT = new Set(["gemeente", "provincie", "waterschap", "ministerie"]);
const COUNTS: Readonly<Record<string, number>> = { gemeente: 342, provincie: 12, waterschap: 21, ministerie: 12 };

interface Listed {
  uri: string;
  type: string;
  label: string;
}

export interface Detail {
  uri: string;
  einddatum?: string;
}

export interface RawVersion {
  uri: string;
  label: string;
  einddatumHV?: string;
  specializationOf: string;
}

export interface SeedInput {
  today: string;
  list: readonly Listed[];
  active: ReadonlySet<string>;
  events: readonly RawEvent[];
  versions: readonly RawVersion[];
  details: readonly Detail[];
}

/** Bodies without a classification whose end date no event gives: their own record has to say. */
export function detailsNeeded(list: readonly Listed[], active: ReadonlySet<string>, ended: ReadonlyMap<string, string>): string[] {
  return list.filter((o) => !active.has(o.uri) && !(EXACT.has(typeFromUri(o.type)) && ended.has(codeOf(o.uri)))).map((o) => o.uri);
}

function formerOf(input: SeedInput, events: readonly ChangeEvent[]): Map<string, string> {
  const ended = endedByEvents(events, input.today);
  const former = new Map<string, string>();
  for (const o of input.list) {
    const code = codeOf(o.uri);
    if (!input.active.has(o.uri) && EXACT.has(typeFromUri(o.type))) former.set(code, ended.get(code) ?? "");
  }
  for (const d of input.details) {
    if (d.einddatum !== undefined && d.einddatum < input.today) former.set(codeOf(d.uri), d.einddatum);
  }
  return former;
}

function versionsById(versions: readonly RawVersion[]): Record<string, Version> {
  const rows = versions.map((v) => [codeOf(v.uri), { code: codeOf(v.specializationOf), naam: v.label, ...(v.einddatumHV === undefined ? {} : { tot: v.einddatumHV }) }] as const);
  return Object.fromEntries(rows.toSorted((a, b) => a[0].localeCompare(b[0])));
}

export function buildSeed(input: SeedInput): Seed {
  const events = input.events.map(compactEvent).filter((e) => e !== undefined).toSorted((a, b) => a.datum.localeCompare(b.datum) || a.id.localeCompare(b.id));
  const former = formerOf(input, events);
  return {
    gecontroleerd: input.today,
    events,
    was: versionsById(input.versions),
    former: Object.fromEntries([...former].toSorted((a, b) => a[0].localeCompare(b[0]))),
    current: input.list.filter((o) => !input.active.has(o.uri)).map((o) => codeOf(o.uri)).filter((c) => !former.has(c)).toSorted(),
    namen: input.list.map((o): Seed["namen"][number] => [codeOf(o.uri), typeFromUri(o.type), o.label]).toSorted((a, b) => a[0].localeCompare(b[0])),
  };
}

let requests = 0;

/** One GET, throttled, kept in `file`. */
async function raw<T>(dir: string, file: string, path: string): Promise<T> {
  const at = join(dir, file);
  if (!existsSync(at)) {
    await new Promise((r) => setTimeout(r, 300));
    const res = await fetch(`${BASE}${path}`, { headers: { "user-agent": UA, accept: "application/json" } });
    if (!res.ok) throw new Error(`${res.status} ${path}`);
    const body = await res.text();
    JSON.parse(body);
    writeFileSync(at, body);
    requests++;
  }
  return JSON.parse(readFileSync(at, "utf8")) as T;
}

const org = (uri: string) => `/overheidsorganisaties/${encodeURIComponent(uri)}`;

async function fetchVersion(dir: string, e: ChangeEvent, rawEvent: RawEvent): Promise<RawVersion> {
  const hv = (rawEvent.invalidated ?? []).find((u) => codeOf(u) === e.versie) as string;
  const of = (rawEvent.used ?? [])[0] as string;
  return raw<RawVersion>(dir, `${codeOf(hv)}.json`, `${org(of)}/historische-versies/${encodeURIComponent(hv)}`);
}

async function main(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const list = await raw<Listed[]>(dir, "list.json", "/overheidsorganisaties");
  const classified = await raw<{ uri: string }[]>(dir, "active.json", "/overheidsorganisaties/classificaties?actief=true");
  const active = new Set(classified.map((c) => c.uri));
  for (const [type, expected] of Object.entries(COUNTS)) {
    const n = list.filter((o) => active.has(o.uri) && typeFromUri(o.type) === type).length;
    console.error(`${type}: ${n} with an active classification (official ${expected})`);
  }
  const listed = await raw<{ uri: string }[]>(dir, "events.json", "/wijzigingsgebeurtenissen");
  const events: RawEvent[] = [];
  const versions: RawVersion[] = [];
  for (const { uri } of listed) {
    const rawEvent = await raw<RawEvent>(dir, `${codeOf(uri)}.json`, `/wijzigingsgebeurtenissen/${encodeURIComponent(uri)}`);
    events.push(rawEvent);
    const e = compactEvent(rawEvent);
    if (e?.versie !== undefined) versions.push(await fetchVersion(dir, e, rawEvent));
  }
  const details: Detail[] = [];
  const today = new Date().toISOString().slice(0, 10);
  const ended = endedByEvents(events.map(compactEvent).filter((e) => e !== undefined), today);
  for (const uri of detailsNeeded(list, active, ended)) details.push(await raw<Detail>(dir, `${codeOf(uri)}.json`, org(uri)));
  const seed = buildSeed({ today, list, active, events, versions, details });
  const clash = [...endedByEvents(seed.events, today).keys()].filter((c) => classified.some((o) => codeOf(o.uri) === c));
  console.error(`ended by an event, yet classified: ${clash.join(", ") || "none"}`);
  writeFileSync(OUT, `${JSON.stringify(seed)}\n`);
  console.error(`${seed.events.length} events, ${versions.length} versions, ${Object.keys(seed.former).length} former, ${seed.current.length} unclassified current; ${requests} requests; wrote ${OUT}`);
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (dir === undefined) throw new Error("usage: bun run scripts/roo-changes.ts <raw-dir>");
  await main(dir);
}
