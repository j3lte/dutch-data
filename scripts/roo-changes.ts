/**
 * Dev-only generator for src/sources/roo/changes-seed.json:
 *   - every change event (wijzigingsgebeurtenissen), one request each: too many for a tool call;
 *   - the earlier state (name) behind each Toestandswijziging;
 *   - which organisations had already ended, which the list endpoint does not say;
 *   - every body's code, type and name, so that a lookup by name needs no list request.
 *   - the register's own abbreviation (afkorting) of every body that exists, from its record.
 * Events and versions do not change once registered, except future ones, which the tools fetch again.
 *
 *   bun run scripts/roo-changes.ts <raw-dir>
 *
 * Every raw answer is kept in <raw-dir>, so a broken run goes on where it was. A refresh is the same command: what
 * can have changed since the committed seed (the lists, the bodies that existed, the events after its check date) is
 * asked again once the kept answer is a week old; the rest is never asked twice.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
  afkorting?: string;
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

/** Every body's own record (afkorting, end date), but not a geographic one an event already ended. */
export function detailsNeeded(list: readonly Listed[], active: ReadonlySet<string>, ended: ReadonlyMap<string, string>): string[] {
  return list.filter((o) => active.has(o.uri) || !(EXACT.has(typeFromUri(o.type)) && ended.has(codeOf(o.uri)))).map((o) => o.uri);
}

export interface Before {
  gecontroleerd: string;
  former: Readonly<Record<string, string>>;
  events: readonly { id: string; datum: string; versie?: string }[];
}

const LISTS = new Set(["list", "active", "events"]);
const BODY = /^(gm|pv|ws|mnre|oorg|so|zb|col)\d+$/;

/** Whether the answer kept as `<name>.json` can have changed since the seed `before` was made. */
export function isChangeable(name: string, before: Before): boolean {
  if (LISTS.has(name)) return true;
  if (BODY.test(name)) return (before.former[name] ?? "9999") >= before.gecontroleerd && before.former[name] !== "";
  // an event, or the earlier state behind it: an announced rename can still move
  const event = before.events.find((e) => e.id.endsWith(`/${name}`) || e.versie === name);
  return event !== undefined && (event.datum === "" || event.datum > before.gecontroleerd);
}

const RUN_MS = 7 * 86_400_000;

export function reusable(changeable: boolean, ageMs: number): boolean {
  return !changeable || ageMs < RUN_MS;
}

/**
 * Bodies with an end date → their last day, also one still ahead; not one an announced event is about, which can still
 * move (the tools ask those again).
 */
function formerOf(input: SeedInput, events: readonly ChangeEvent[]): Map<string, string> {
  const ended = endedByEvents(events, input.today);
  const announced = new Set(events.filter((e) => e.datum > input.today).flatMap((e) => [...e.opgeheven, ...e.blijft]));
  const former = new Map<string, string>();
  for (const o of input.list) {
    const code = codeOf(o.uri);
    if (!input.active.has(o.uri) && EXACT.has(typeFromUri(o.type))) former.set(code, ended.get(code) ?? "");
  }
  for (const d of input.details) {
    const code = codeOf(d.uri);
    if (d.einddatum !== undefined && (d.einddatum < input.today || !announced.has(code))) former.set(code, d.einddatum);
  }
  return former;
}

function versionsById(versions: readonly RawVersion[]): Record<string, Version> {
  const rows = versions.map((v) => [codeOf(v.uri), { code: codeOf(v.specializationOf), naam: v.label, ...(v.einddatumHV === undefined ? {} : { tot: v.einddatumHV }) }] as const);
  return Object.fromEntries(rows.toSorted((a, b) => a[0].localeCompare(b[0])));
}

/** Code, type and name of every body, with the abbreviation of one that still exists. */
function namesOf(input: SeedInput, former: ReadonlyMap<string, string>): Seed["namen"] {
  const short = new Map(input.details.map((d) => [codeOf(d.uri), d.afkorting?.trim()]));
  const rows = input.list.map((o): Seed["namen"][number] => {
    const code = codeOf(o.uri);
    const afk = former.has(code) ? undefined : short.get(code);
    return afk ? [code, typeFromUri(o.type), o.label, afk] : [code, typeFromUri(o.type), o.label];
  });
  return rows.toSorted((a, b) => a[0].localeCompare(b[0]));
}

export function buildSeed(input: SeedInput): Seed {
  const events = input.events.map(compactEvent).filter((e) => e !== undefined).toSorted((a, b) => a.datum.localeCompare(b.datum) || a.id.localeCompare(b.id));
  const former = formerOf(input, events);
  const gone = new Map([...former].filter(([, tot]) => tot < input.today));
  return {
    gecontroleerd: input.today,
    events,
    was: versionsById(input.versions),
    former: Object.fromEntries([...former].toSorted((a, b) => a[0].localeCompare(b[0]))),
    current: input.list.filter((o) => !input.active.has(o.uri)).map((o) => codeOf(o.uri)).filter((c) => !gone.has(c)).toSorted(),
    namen: namesOf(input, gone),
  };
}

let requests = 0;
let before: Before = { gecontroleerd: "", former: {}, events: [] };

/** One GET, throttled, kept in `file`. With `mayLack`, a 404 is an answer too, kept as null. */
async function raw<T>(dir: string, file: string, path: string, mayLack = false): Promise<T> {
  const at = join(dir, file);
  const kept = existsSync(at) && reusable(isChangeable(file.replace(/\.json$/, ""), before), Date.now() - statSync(at).mtimeMs);
  if (!kept) {
    await new Promise((r) => setTimeout(r, 300));
    const res = await fetch(`${BASE}${path}`, { headers: { "user-agent": UA, accept: "application/json" } });
    const lacks = mayLack && res.status === 404;
    if (!res.ok && !lacks) throw new Error(`${res.status} ${path}`);
    const body = lacks ? "null" : await res.text();
    JSON.parse(body);
    writeFileSync(at, body);
    requests++;
  }
  return JSON.parse(readFileSync(at, "utf8")) as T;
}

const org = (uri: string) => `/overheidsorganisaties/${encodeURIComponent(uri)}`;

/** null for a version the register names in an event but does not have (seen on ws0155). */
async function fetchVersion(dir: string, e: ChangeEvent, rawEvent: RawEvent): Promise<RawVersion | null> {
  const hv = (rawEvent.invalidated ?? []).find((u) => codeOf(u) === e.versie) as string;
  const of = (rawEvent.used ?? [])[0] as string;
  return raw<RawVersion | null>(dir, `${codeOf(hv)}.json`, `${org(of)}/historische-versies/${encodeURIComponent(hv)}`, true);
}

async function main(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  before = JSON.parse(readFileSync(OUT, "utf8")) as Seed;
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
    const version = e?.versie === undefined ? null : await fetchVersion(dir, e, rawEvent);
    if (version !== null) versions.push(version);
  }
  const details: Detail[] = [];
  const today = new Date().toISOString().slice(0, 10);
  const ended = endedByEvents(events.map(compactEvent).filter((e) => e !== undefined), today);
  for (const uri of detailsNeeded(list, active, ended)) {
    details.push(await raw<Detail>(dir, `${codeOf(uri)}.json`, org(uri)));
    if (requests % 100 === 0) console.error(`${details.length} records, ${requests} requests`);
  }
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
