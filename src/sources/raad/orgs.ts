/**
 * The councils: `/api/sources` (key, name, type), `/api/status` (freshness, CBS code) and `/api/dcat` (since when),
 * each reduced to what the tools use before it is cached, and the resolution of a name, key or GM code to one key.
 * Organisation keys are case-sensitive and the labels are generated from them ("Capelle Ad Ijssel", "Den Bosch"),
 * so a name is matched on several spellings. Two councils can share a label (Groningen, Limburg) or a code (every
 * Amsterdam stadsdeel has GM0363, Landgraaf has two systems): the pick is explained in a note.
 */
import { Effect, Result } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type ToolInputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { closest, fold } from "../../lib/closest.ts";
import { base } from "../../lib/text.ts";
import { dayOfIso } from "./day.ts";
import { raadGet, STALE, TTL, type RaadError } from "./client.ts";
import { API, HINT_SOURCES } from "./notes.ts";

export interface OrgSource {
  key: string;
  label: string;
  type: string;
  supplier: string | null;
  implemented: boolean;
}

export interface StatusRow {
  key: string;
  state: string;
  cbsId: string | null;
  laatsteImport: string | null;
  nieuwsteVergadering: string | null;
  documenten: number | null;
  volledigheid: number | null;
  stopgezet: string | null;
  opvolger: { key: string | null; label: string } | null;
}

/** dcat: the oldest dated item per source key. */
export type Since = Record<string, string>;

interface RawSource {
  key?: string;
  label?: string;
  organizationType?: string;
  supplier?: string;
  implemented?: boolean;
  isAggregate?: boolean | null;
}

interface RawStatus {
  sourceKey?: string;
  state?: string;
  cbsId?: string | null;
  lastSuccessAt?: string;
  latestPastContentDate?: string;
  indexedDocuments?: number;
  coverage?: { ratio?: number | null };
  discontinuedAt?: string;
  succeededBy?: { label?: string; sourceKey?: string };
}

/** Aggregates (`all_<supplier>`, type "verzameling") are no council. */
export function reduceSources(raw: unknown): OrgSource[] {
  const list = (raw as { sources: RawSource[] }).sources;
  const out: OrgSource[] = [];
  for (const s of list) {
    if (s.isAggregate === true || s.organizationType === "verzameling" || !s.key) continue;
    out.push({ key: s.key, label: s.label ?? s.key, type: s.organizationType ?? "gemeente", supplier: s.supplier ?? null, implemented: s.implemented !== false });
  }
  return out;
}

function statusRow(s: RawStatus & { sourceKey: string }): StatusRow {
  const by = s.succeededBy;
  return {
    key: s.sourceKey,
    state: s.state ?? "unknown",
    cbsId: s.cbsId ?? null,
    laatsteImport: dayOfIso(s.lastSuccessAt),
    nieuwsteVergadering: dayOfIso(s.latestPastContentDate),
    documenten: s.indexedDocuments ?? null,
    volledigheid: s.coverage?.ratio ?? null,
    stopgezet: s.discontinuedAt ?? null,
    opvolger: by?.label ? { key: by.sourceKey ?? null, label: by.label } : null,
  };
}

export function reduceStatus(raw: unknown): StatusRow[] {
  const list = (raw as { sources: RawStatus[] }).sources;
  const out: StatusRow[] = [];
  for (const s of list) if (s.sourceKey) out.push(statusRow({ ...s, sourceKey: s.sourceKey }));
  return out;
}

interface Node {
  "@id"?: string;
  "@type"?: string[];
  "dct:temporal"?: { "@id"?: string };
  "dcat:startDate"?: { "@value"?: string };
}

/** JSON-LD: each Dataset (`…/api/dcat#<key>`) points to a PeriodOfTime node whose startDate is the oldest dated item. */
export function reduceDcat(raw: unknown): Since {
  const graph = (raw as { "@graph": Node[] })["@graph"];
  const starts = new Map<string, string>();
  for (const n of graph) {
    const start = n["dcat:startDate"]?.["@value"];
    if (n["@id"] && start) starts.set(n["@id"], start);
  }
  const out: Since = {};
  for (const n of graph) {
    const key = n["@type"]?.includes("dcat:Dataset") ? n["@id"]?.split("#")[1] : undefined;
    const start = starts.get(n["dct:temporal"]?.["@id"] ?? "");
    if (key && start) out[key] = start;
  }
  return out;
}

type OrgFn<A> = Effect.fn.Return<A, RaadError, Upstream | Cache>;

const DCAT_TIMEOUT_MS = 30_000;
const LONG_S = 30 * 86_400;

export const loadSources = Effect.fn("raad.loadSources")(function* (): OrgFn<OrgSource[]> {
  return yield* raadGet(`${API}/sources`, { key: "sources:v1", ttlSeconds: TTL.sources, staleSeconds: LONG_S, need: { rows: "sources" } }, reduceSources);
});

export const loadStatus = Effect.fn("raad.loadStatus")(function* (): OrgFn<StatusRow[]> {
  return yield* raadGet(`${API}/status`, { key: "status:v1", ttlSeconds: TTL.status, staleSeconds: STALE.status, need: { rows: "sources" } }, reduceStatus);
});

export const loadSince = Effect.fn("raad.loadSince")(function* (): OrgFn<Since> {
  return yield* raadGet(`${API}/dcat`, { key: "dcat:v1", ttlSeconds: TTL.dcat, staleSeconds: LONG_S, timeoutMs: DCAT_TIMEOUT_MS, need: { rows: "@graph" } }, reduceDcat);
});

export function statusByKey(rows: readonly StatusRow[]): Map<string, StatusRow> {
  return new Map(rows.map((r) => [r.key, r]));
}

// ---------------------------------------------------------------------------------------------------------------
// Resolution

const TYPE_PREFIX = /^(gemeenteraad|gemeente|raad|provinciale staten|staten|provincie|waterschap|hoogheemraadschap|wetterskip)\s+(?:van\s+)?(?:(?:de\s+)?(?:gemeente|provincie)\s+)?(\S.*)$/i;
/** What may stand before the type word: "de gemeente X", "het algemeen bestuur van waterschap X". */
const LEAD = /^(?:(?:het\s+)?(?:algemeen|dagelijks)\s+bestuur\s+van\s+)?(?:(?:de|het)\s+(?=(?:gemeenteraad|gemeente|raad|provinciale staten|staten|provincie|waterschap|hoogheemraadschap|wetterskip)\s))?/i;
/** The type behind the name: "Utrecht (provincie)", and "Utrecht (PV)" as CBS writes it. */
const TYPE_SUFFIX = /^(.*\S)\s*\((gemeente|provincie|waterschap|gm|pv|ws)\)$/i;
const TYPE_WORD = /^(?:provincie|waterschap|hoogheemraadschap|wetterskip)(?:\s+van)?\s+/i;
const ARTICLE = /^de\s+/i;
const GM_CODE = /^(GM|PV|WS)\d+$/i;
export const HINT_CODES = "Only gemeente codes (GM….) are known; give the name for a provincie or waterschap.";
const PREFIX_TYPE: Readonly<Record<string, string>> = {
  gemeente: "gemeente",
  gemeenteraad: "gemeente",
  raad: "gemeente",
  provincie: "provincie",
  staten: "provincie",
  "provinciale staten": "provincie",
  waterschap: "waterschap",
  hoogheemraadschap: "waterschap",
  wetterskip: "waterschap",
  gm: "gemeente",
  pv: "provincie",
  ws: "waterschap",
};
const TYPE_ORDER: Readonly<Record<string, number>> = { gemeente: 0, provincie: 1, waterschap: 2 };
const OTHER_TYPE = 3;
const MAX_ALSO = 3;

/** Official or common names the generated labels miss, by folded name (see `fold`). */
const ALIASES: ReadonlyMap<string, string> = new Map(Object.entries({
  capelleaandenijssel: "capelle_ad_ijssel",
  krimpenaandenijssel: "krimpen_ad_ijssel",
  bergennh: "bergen_nh",
  bergennoordholland: "bergen_nh",
  bergenl: "bergen",
  bergenlimburg: "bergen",
  kaagenbraassem: "kaag_en_brasssem",
  nuenengerwenennederwetten: "nuenen",
  hunzeenaas: "hunze-en-aa",
  hhnk: "hoogheemraadschap_hollands_noorderkwartier",
  hdsr: "stichtse_rijnlanden",
}));

/** Names two councils go by although only one label shows it: Bergen in Limburg and Bergen in Noord-Holland. */
const SHARED: ReadonlyMap<string, readonly string[]> = new Map([["bergen", ["bergen", "bergen_nh"]]]);

/** Every spelling of a source's name: label, label without "(iBabs)" and alias, key, and each without a type word. */
export function nameVariants(s: OrgSource): string[] {
  const label = s.label.replace(TYPE_WORD, "");
  return [...new Set([fold(s.label), fold(base(s.label)), fold(s.key), fold(label), fold(base(label))])].filter((v) => v !== "");
}

function indexNames(sources: readonly OrgSource[]): Map<string, OrgSource[]> {
  const index = new Map<string, OrgSource[]>();
  for (const s of sources) {
    for (const v of nameVariants(s)) {
      const hit = index.get(v);
      if (hit) hit.push(s);
      else index.set(v, [s]);
    }
  }
  return index;
}

interface Wanted {
  name: string;
  type: string | undefined;
}

/** The name and the type said with it, in front ("de gemeenteraad van X") or behind ("X (provincie)"). */
function splitType(input: string): Wanted {
  const behind = TYPE_SUFFIX.exec(input);
  const rest = (behind ? (behind[1] as string) : input).replace(LEAD, "");
  const front = TYPE_PREFIX.exec(rest);
  if (front) return { name: (front[2] as string).trim(), type: PREFIX_TYPE[(front[1] as string).toLowerCase()] };
  return { name: rest, type: behind ? PREFIX_TYPE[(behind[2] as string).toLowerCase()] : undefined };
}

/** The folded spellings to try, best first: as given, without the article, then the common name (no parentheses). */
function spellings(name: string): string[] {
  const bare = name.replace(ARTICLE, "");
  return [...new Set([fold(name), fold(bare), fold(base(name)), fold(base(bare))])].filter((v) => v !== "");
}

function byKeys(keys: readonly string[], sources: readonly OrgSource[]): OrgSource[] {
  return sources.filter((s) => keys.includes(s.key));
}

/** The sources one folded spelling stands for: an alias names one, a shared name two, else what the labels say. */
function bySpelling(v: string, sources: readonly OrgSource[], index: ReadonlyMap<string, OrgSource[]>): OrgSource[] {
  const alias = ALIASES.get(v);
  if (alias) return byKeys([alias], sources);
  return [...new Set([...(index.get(v) ?? []), ...byKeys(SHARED.get(v) ?? [], sources)])];
}

/**
 * The sources a name stands for (several when the label is shared), the type prefix applied. The first spelling that
 * matches wins, so the official "Bergen (NH.)" is not read as "Bergen".
 */
function matchName(w: Wanted, sources: readonly OrgSource[], index: ReadonlyMap<string, OrgSource[]>): OrgSource[] {
  for (const v of spellings(w.name)) {
    const found = bySpelling(v, sources, index).filter((s) => w.type === undefined || s.type === w.type);
    if (found.length > 0) return found;
  }
  return [];
}

function typeRank(s: OrgSource): number {
  return TYPE_ORDER[s.type] ?? OTHER_TYPE;
}

function statusRank(state: string | undefined): number {
  return state === "ok" ? 0 : 1;
}

/** Better first: still imported, then importing now, then the most documents, then the key. */
function byQuality(status: ReadonlyMap<string, StatusRow>): (a: OrgSource, b: OrgSource) => number {
  return (a, b) => {
    const sa = status.get(a.key);
    const sb = status.get(b.key);
    return Number(b.implemented) - Number(a.implemented) || statusRank(sa?.state) - statusRank(sb?.state) || (sb?.documenten ?? 0) - (sa?.documenten ?? 0) || a.key.localeCompare(b.key);
  };
}

/** The shortest key when every other key continues it ("amsterdam", "amsterdam_noord"): the council itself, not a part of it. */
function rootOf(pool: readonly OrgSource[]): OrgSource | undefined {
  let root: OrgSource | undefined;
  for (const s of pool) if (!root || s.key.length < root.key.length) root = s;
  const r = root;
  return r && pool.every((s) => s === r || s.key.startsWith(`${r.key}_`) || s.key.startsWith(`${r.key}-`)) ? r : undefined;
}

/** One source out of those that share a name or a code: the root's own systems first, then by quality. */
export function pickBest(pool: readonly OrgSource[], status: ReadonlyMap<string, StatusRow>): OrgSource {
  const root = rootOf(pool);
  const same = root ? pool.filter((s) => base(s.label) === base(root.label)) : [...pool];
  return same.sort(byQuality(status))[0] as OrgSource;
}

export interface Resolved {
  org: OrgSource;
  notes: string[];
}

function alsoNote(rest: readonly OrgSource[]): string[] {
  if (rest.length === 0) return [];
  const shown = rest.slice(0, MAX_ALSO).map((s) => `${s.label} (${s.key}, ${s.type})`);
  const more = rest.length > MAX_ALSO ? `, and ${rest.length - MAX_ALSO} more` : "";
  return [`Also matches: ${shown.join("; ")}${more}. Use organisatie with the key to choose.`];
}

function choose(pool: readonly OrgSource[], wantedType: string | undefined, status: ReadonlyMap<string, StatusRow>): Resolved {
  const best = Math.min(...pool.map(typeRank));
  const first = wantedType ? pool : pool.filter((s) => typeRank(s) === best);
  const org = pickBest(first, status);
  return { org, notes: alsoNote(pool.filter((s) => s !== org)) };
}

function resolveCode(code: string, sources: readonly OrgSource[], status: ReadonlyMap<string, StatusRow>): Resolved {
  if (status.size === 0) throw inputError(`cannot look up ${code} now`, "The status list is unavailable; give the name instead, e.g. 'Utrecht'.");
  const pool = sources.filter((s) => status.get(s.key)?.cbsId === code);
  if (pool.length === 0) throw inputError(`no council with code ${code}`, `${HINT_CODES} ${HINT_SOURCES}`);
  const org = pickBest(pool, status);
  return { org, notes: alsoNote(pool.filter((s) => s !== org)) };
}

/** The closest labels with their keys for a name that matches no council ("" when none is near). */
export function closestNames(input: string, sources: readonly OrgSource[]): string {
  const labels = new Map<string, OrgSource>();
  for (const s of sources) if (!labels.has(s.label)) labels.set(s.label, s);
  const near = closest(input, [...labels.keys()]).map((l) => `${l} (${(labels.get(l) as OrgSource).key})`);
  return near.length ? `Closest: ${near.join(", ")}. ` : "";
}

function notFound(input: string, sources: readonly OrgSource[]): ToolInputError {
  return inputError(`no council found under the name "${input}"`, `${closestNames(input, sources)}${HINT_SOURCES}`);
}

/**
 * `input` (a key, a GM code, or a name with an optional "gemeente "/"provincie "/"waterschap " in front) to one source.
 * Throws a ToolInputError (use `fromPure`). `status` carries the CBS codes and breaks ties between systems of one council.
 */
export function resolveOrg(input: string, sources: readonly OrgSource[], status: ReadonlyMap<string, StatusRow>): Resolved {
  const t = input.trim();
  const exact = sources.find((s) => s.key === t);
  // a lower-case name is often a key too ("groningen"): the others that go by that name are still worth a note
  if (exact) return { org: exact, notes: alsoNote(matchName({ name: t, type: undefined }, sources, indexNames(sources)).filter((s) => s !== exact)) };
  if (GM_CODE.test(t)) return resolveCode(t.toUpperCase(), sources, status);
  const wanted = splitType(t);
  const pool = matchName(wanted, sources, indexNames(sources));
  if (pool.length === 0) throw notFound(wanted.name, sources);
  return choose(pool, wanted.type, status);
}

export function isCode(input: string): boolean {
  return GM_CODE.test(input.trim());
}

/** For raad_sources: every source whose name contains `input` (folded), or whose code it is. */
export function filterByName(input: string, sources: readonly OrgSource[], status: ReadonlyMap<string, StatusRow>): OrgSource[] {
  const t = input.trim();
  if (GM_CODE.test(t)) return sources.filter((s) => status.get(s.key)?.cbsId === t.toUpperCase());
  const wanted = splitType(t);
  const needles = spellings(wanted.name);
  // an alias is a whole name ("Bergen (NH.)"): it lists that council, not everything that holds a part of it
  const alias = needles.map((n) => ALIASES.get(n)).find((k) => k !== undefined);
  const matches = (s: OrgSource): boolean => (alias ? s.key === alias : nameVariants(s).some((v) => needles.some((n) => v.includes(n))));
  return sources.filter((s) => (wanted.type === undefined || s.type === wanted.type) && matches(s));
}

export interface Organisation extends Resolved {
  status: StatusRow | undefined;
}

/** A name resolved against the cached source list and status (loaded together; without a status list a name still resolves). */
export const resolveOrganisation = Effect.fn("raad.resolveOrganisation")(function* (input: string): OrgFn<Organisation> {
  const [sources, rows] = yield* Effect.all([loadSources(), Effect.result(loadStatus())], { concurrency: 2 });
  const status = statusByKey(Result.isSuccess(rows) ? rows.success : []);
  const resolved = yield* fromPure(() => resolveOrg(input, sources, status));
  return { ...resolved, status: status.get(resolved.org.key) };
});
