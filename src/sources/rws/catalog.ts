/**
 * The DD-API catalog as a location index: which location (code, name, place) measures which quantity. Location codes
 * are not short names (Lobith is `lobith.bovenrijn.tolkamer`), so tools resolve a name here, narrowed to the wanted
 * grootheid first: a place name usually covers several stations, of which one measures the water level.
 */
import { inputError } from "../../core/errors.ts";

export interface RwsLocation {
  code: string;
  naam: string;
  lat: number;
  lon: number;
  /** "<compartiment>:<grootheid>", e.g. "OW:WATHTE". */
  grootheden: string[];
}

/** A location's search keys, normalised once when the index is built. */
interface SearchKey {
  loc: RwsLocation;
  code: string;
  tokens: string[];
}

export interface CatalogIndex {
  byCode: Map<string, RwsLocation>;
  all: RwsLocation[];
  /** normalised name → its locations */
  byName: Map<string, RwsLocation[]>;
  keys: SearchKey[];
  /** lower case grootheid code → the catalogue's spelling */
  grootheden: Map<string, string>;
}

export interface Wanted {
  grootheid: string;
  compartiment: string;
}

interface RawLocation {
  Locatie_MessageID: number;
  Code: string;
  Naam?: string;
  Lat?: number;
  Lon?: number;
}
interface RawMeta {
  AquoMetadata_MessageID: number;
  Compartiment?: { Code?: string };
  Grootheid?: { Code?: string };
}
interface RawLink {
  AquoMetaData_MessageID: number;
  Locatie_MessageID: number;
}
interface RawCatalog {
  LocatieLijst?: RawLocation[];
  AquoMetadataLijst?: RawMeta[];
  AquoMetadataLocatieLijst?: RawLink[];
}

const MAX_CANDIDATES = 8;
const COMBINING = /[\u0300-\u036f]/g;
const NON_ALNUM = /[^a-z0-9]+/g;

/** Lowercase, accents stripped, anything else one space. */
// Not lib/text `norm`: every non-alphanumeric run becomes one space ("a-b" → "a b"), `norm` keeps punctuation.
export function normalise(s: string): string {
  return s.normalize("NFD").replace(COMBINING, "").toLowerCase().replace(NON_ALNUM, " ").trim();
}

function metaKeys(raw: RawCatalog): Map<number, string> {
  const out = new Map<number, string>();
  for (const m of raw.AquoMetadataLijst ?? []) {
    const g = m.Grootheid?.Code;
    if (g) out.set(m.AquoMetadata_MessageID, `${m.Compartiment?.Code ?? "?"}:${g}`);
  }
  return out;
}

/** The raw DD-API catalog → its locations with the grootheden they measure (the part of it the tools use). */
export function parseLocations(raw: unknown): RwsLocation[] {
  const cat = (raw ?? {}) as RawCatalog;
  const metas = metaKeys(cat);
  const byId = new Map<number, RwsLocation>();
  const byCode = new Map<string, RwsLocation>();
  for (const l of cat.LocatieLijst ?? []) {
    const loc: RwsLocation = { code: l.Code, naam: l.Naam ?? l.Code, lat: l.Lat ?? 0, lon: l.Lon ?? 0, grootheden: [] };
    byId.set(l.Locatie_MessageID, loc);
    byCode.set(l.Code, loc);
  }
  for (const link of cat.AquoMetadataLocatieLijst ?? []) {
    const key = metas.get(link.AquoMetaData_MessageID);
    const loc = byId.get(link.Locatie_MessageID);
    if (key && loc && !loc.grootheden.includes(key)) loc.grootheden.push(key); // a handful per location
  }
  return [...byCode.values()];
}

/** The search structures of a location list (what `catalog:v2` stores). */
export function indexOf(locations: readonly RwsLocation[]): CatalogIndex {
  const byCode = new Map(locations.map((l) => [l.code, l]));
  const all = [...byCode.values()];
  const byName = new Map<string, RwsLocation[]>();
  const keys: SearchKey[] = [];
  const grootheden = new Map<string, string>();
  for (const loc of all) {
    // a handful per location
    for (const g of loc.grootheden) {
      const code = g.slice(g.indexOf(":") + 1);
      grootheden.set(code.toLowerCase(), code);
    }
    const name = normalise(loc.naam);
    const same = byName.get(name);
    if (same) same.push(loc);
    else byName.set(name, [loc]);
    keys.push({ loc, code: loc.code.toLowerCase(), tokens: name.split(" ") });
  }
  return { byCode, all, byName, keys, grootheden };
}

export function buildIndex(raw: unknown): CatalogIndex {
  return indexOf(parseLocations(raw));
}

/** `want` with the grootheid as the catalogue spells it ("wathte" is WATHTE): the DD-API matches case. */
export function spelled(ix: CatalogIndex, want: Wanted): Wanted {
  return { ...want, grootheid: ix.grootheden.get(want.grootheid.toLowerCase()) ?? want.grootheid };
}

function measures(l: RwsLocation, w: Wanted): boolean {
  return l.grootheden.includes(`${w.compartiment}:${w.grootheid}`);
}

function hasGrootheid(l: RwsLocation, grootheid: string): boolean {
  const suffix = `:${grootheid}`.toLowerCase();
  return l.grootheden.some((g) => g.toLowerCase().endsWith(suffix));
}

/** Every query token is a prefix of a name token, or part of the code (a name has a handful of tokens). */
function tokensMatch(k: SearchKey, tokens: readonly string[]): boolean {
  return tokens.every((t) => k.code.includes(t) || k.tokens.some((n) => n.startsWith(t)));
}

function byCode(a: RwsLocation, b: RwsLocation): number {
  return a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
}

export function searchLocations(ix: CatalogIndex, query: string, grootheid?: string, limit = 20): RwsLocation[] {
  const tokens = normalise(query).split(" ").filter(Boolean);
  const hits: RwsLocation[] = [];
  for (const k of ix.keys) if (tokensMatch(k, tokens) && (!grootheid || hasGrootheid(k.loc, grootheid))) hits.push(k.loc);
  return hits.sort(byCode).slice(0, limit);
}

function candidates(ls: readonly RwsLocation[]): string {
  return ls
    .slice(0, MAX_CANDIDATES)
    .map((l) => `${l.code} (${l.naam})`)
    .join(", ");
}

/** Exact normalised name, else all tokens; narrowed to `want` when given. */
function nameHits(ix: CatalogIndex, query: string): RwsLocation[] {
  return ix.byName.get(normalise(query)) ?? searchLocations(ix, query, undefined, ix.all.length);
}

function pick(query: string, hits: readonly RwsLocation[], want: Wanted | undefined): RwsLocation {
  const narrowed = want ? hits.filter((l) => measures(l, want)) : hits;
  const [first] = narrowed;
  if (narrowed.length === 1 && first) return first;
  if (narrowed.length > 1)
    throw inputError(`'${query}' matches ${narrowed.length} locations`, `Use one code: ${candidates([...narrowed].sort(byCode))}.`);
  const what = want ? `${want.compartiment}:${want.grootheid}` : "";
  throw inputError(
    `no location '${query}' that measures ${what}`,
    `Locations by that name measure other things: ${candidates(hits)}. Find codes with rws_locations (grootheid filter).`,
  );
}

/** An exact code: it still has to measure what is asked, the DD-API would answer an empty list. */
function pickCode(l: RwsLocation, want: Wanted | undefined): RwsLocation {
  if (!want || measures(l, want)) return l;
  throw inputError(
    `location ${l.code} does not measure ${want.compartiment}:${want.grootheid}`,
    `${l.code} measures ${l.grootheden.join(", ") || "nothing listed"}. Find other locations with rws_locations (grootheid filter).`,
  );
}

/** A location code or name → one location; ambiguous or unknown input is a ToolInputError with candidates. */
export function resolveLocation(ix: CatalogIndex, query: string, want?: Wanted): RwsLocation {
  const exact = ix.byCode.get(query.trim()) ?? ix.byCode.get(query.trim().toLowerCase());
  if (exact) return pickCode(exact, want);
  const hits = nameHits(ix, query);
  if (hits.length === 0) throw inputError(`no DD-API location '${query}'`, "Find the location code by name with rws_locations.");
  return pick(query, hits, want);
}
