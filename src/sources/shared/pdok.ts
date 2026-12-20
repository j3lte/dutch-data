/**
 * PDOK Locatieserver, shared by the sources that place things on the map: address / postcode / place / CBS code /
 * coordinate → point + gemeente, wijk, buurt codes (`locate`), and an area name → its boundary (`locateArea`). The
 * caller names its source and breaker key, so the cache file, cutoff and stats stay with the source that asked.
 */
import { Effect, Option } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { Memo } from "../../core/memo.ts";
import { bboxOf, parseWkt, type Geometry } from "../../lib/geo.ts";
import { qs } from "../../lib/odata.ts";
import { norm, placeAlias } from "../../lib/text.ts";

/** Which source asks: its cache file and stats, and the breaker key PDOK failures count against. */
export interface PdokCaller {
  source: string;
  breakerKey: string;
}

type Params = Record<string, string | number | undefined>;
type PdokError = ToolInputError | UpstreamError | SourceUnavailable;
type Pdok<A> = Effect.Effect<A, PdokError, Upstream | Cache>;
type PdokFn<A> = Effect.fn.Return<A, PdokError, Upstream | Cache>;
const DAY_S = 86_400;

export const LOC = "https://api.pdok.nl/bzk/locatieserver/search/v3_1/free";
const REVERSE = "https://api.pdok.nl/bzk/locatieserver/search/v3_1/reverse";
/** Addresses and their wijk/buurt codes change rarely. */
const LOC_TTL = 7 * DAY_S;
const POINT = /POINT\(([-\d.]+) ([-\d.]+)\)/;
const LATLON = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/;
const BU_CODE = /^BU\d{4}\w{4}$/;
const WK_CODE = /^WK\d{4}\w{2}$/;
const GM_CODE = /^GM\d{4}$/;
const POSTCODE = /^(\d{4})\s?([A-Za-z]{2})(?:\s+(\d+)\s*\w*)?$/;
const POSTCODE_ONLY = /^\d{4}\s?[A-Z]{2}$/i;
const STREET_NUMBER = /^(.+?)\s+(\d+)\s*([a-z0-9-]*)$/i;
const QUOTES = /"/g;

export interface Loc {
  naam: string;
  type: string;
  lat: number;
  lon: number;
  gemeente?: string;
  wijk?: string;
  buurt?: string;
  /** A fuzzy fallback matched (not the exact street + number). */
  benadering?: boolean;
}

interface LocDoc {
  type?: string;
  weergavenaam: string;
  centroide_ll: string;
  gemeentecode?: string;
  wijkcode?: string;
  buurtcode?: string;
}

function point(s: string): { lat: number; lon: number } {
  const m = s.match(POINT);
  if (!m) throw inputError(`PDOK returned no coordinate (${s})`);
  return { lon: Number(m[1]), lat: Number(m[2]) };
}

function toLoc(d: LocDoc, approx = false): Loc {
  const l: Loc = { naam: d.weergavenaam, type: d.type ?? "adres", ...point(d.centroide_ll) };
  if (d.gemeentecode) l.gemeente = `GM${d.gemeentecode}`;
  if (d.wijkcode) l.wijk = d.wijkcode;
  if (d.buurtcode) l.buurt = d.buurtcode;
  if (approx) l.benadering = true;
  return l;
}

const FL = "type,weergavenaam,centroide_ll,gemeentecode,wijkcode,buurtcode";

const askAll = Effect.fn("shared.pdok.askAll")(function* (c: PdokCaller, p: Params, base = LOC): PdokFn<LocDoc[]> {
  const u = `${base}${qs({ fl: FL, rows: 1, ...p })}`;
  const up = yield* Upstream;
  const j = yield* up.json<{ response?: { docs?: LocDoc[] } }>({ source: c.source, url: u, breakerKey: c.breakerKey, cache: { key: `pdok:${u}`, ttlSeconds: LOC_TTL } });
  return j.response?.docs ?? [];
});

function ask(c: PdokCaller, p: Params, base = LOC): Pdok<LocDoc | undefined> {
  return Effect.map(askAll(c, p, base), (d) => d[0]);
}

function quote(s: string): string {
  return s.replace(QUOTES, "");
}

/** One Locatieserver query; `approx` marks a fuzzy fallback. */
interface Attempt {
  p: Params;
  approx: boolean;
  /** A place query: the best of AREA_ROWS docs (see placeOrStreet), not the first doc. */
  place?: boolean;
}

/** CBS codes the Locatieserver knows by field (a gemeentecode without its GM prefix). */
const CODE_FIELDS: readonly { re: RegExp; field: string; type: string; from: number }[] = [
  { re: BU_CODE, field: "buurtcode", type: "buurt", from: 0 },
  { re: WK_CODE, field: "wijkcode", type: "wijk", from: 0 },
  { re: GM_CODE, field: "gemeentecode", type: "gemeente", from: 2 },
];

/** "lat,lon": reverse geocode to the nearest address so the wijk/buurt codes come along. */
function nearestAddress(c: PdokCaller, s: string, lat: number, lon: number): Pdok<Loc> {
  return Effect.flatMap(ask(c, { lat, lon, type: "adres" }, REVERSE), (d) =>
    d ? Effect.map(fromLoc(d), (l) => ({ ...l, lat, lon, naam: `${s} (bij ${d.weergavenaam})` })) : Effect.succeed({ naam: s, type: "coördinaat", lat, lon }),
  );
}

/** toLoc as a step (a doc without a coordinate is an input error). */
function fromLoc(d: LocDoc, approx = false): Pdok<Loc> {
  return fromPure(() => toLoc(d, approx));
}

/** postcode [huisnummer] → an address in it (postcode docs carry no wijk/buurt codes). */
function postcodeAttempt(m: RegExpMatchArray): Attempt {
  const pc = `${m[1]}${(m[2] as string).toUpperCase()}`;
  return { p: { q: m[3] ? `postcode:${pc} AND huisnummer:${m[3]}` : `postcode:${pc}`, fq: "type:adres" }, approx: false };
}

/**
 * "straat 12[, Plaats]": exact street + number first; free text happily matches the same street elsewhere
 * ("Oudegracht 100 Utrecht" matched Alkmaar until straatnaam, huisnummer and woonplaats were constrained).
 */
function textAttempts(s: string): Attempt[] {
  const comma = s.lastIndexOf(",");
  const q = (comma >= 0 ? s.slice(0, comma) : s).trim();
  const plaats = comma >= 0 ? s.slice(comma + 1).trim() : undefined;
  const inPlaats = plaats && !POSTCODE_ONLY.test(plaats) ? ` AND (woonplaatsnaam:"${quote(plaats)}" OR gemeentenaam:"${quote(plaats)}")` : "";
  const text = `${q} ${plaats ?? ""}`.trim();
  const adr = q.match(STREET_NUMBER);
  if (adr)
    return [
      { p: { q: text, fq: `type:adres AND huisnummer:${adr[2]} AND straatnaam:"${quote(adr[1] as string)}"${inPlaats}` }, approx: false },
      { p: { q: text, fq: `type:adres${inPlaats}` }, approx: true },
    ];
  return [
    { p: { q: text, fq: `type:(gemeente OR woonplaats OR wijk OR buurt)${inPlaats}`, rows: AREA_ROWS }, approx: false, place: true },
    { p: { q: text, fq: `type:(weg OR postcode OR adres)${inPlaats}` }, approx: true },
  ];
}

/** For a point: the town before the gemeente of the same name (the gemeente centroid can lie far outside it). */
const PLACE_RANK: Record<string, number> = { woonplaats: 0, gemeente: 1, wijk: 2, buurt: 3 };
const MARKS = /\p{M}/gu;
const CURLY = /[\u2018\u2019]/g;
/** Abbreviations in place names: "St. Michielsgestel" is Sint-Michielsgestel. */
const ABBREV: Record<string, string> = { st: "sint" };
const NAME_SPLIT = /[\s,\-()/]+/;
const EDGE_PUNCT = /^[^\p{L}\p{N}']+|[^\p{L}\p{N}]+$/gu;

/** Lower case without accents, with straight apostrophes: "Súdwest-Fryslân" and "sudwest-fryslan" compare equal. */
// Not lib/text `norm`/rws `normalise`: keeps punctuation and spacing (word splitting follows), maps curly quotes to '.
function fold(s: string): string {
  return s.normalize("NFD").replace(MARKS, "").replace(CURLY, "'").toLowerCase();
}

/** The words of a text, folded, without edge punctuation ("St." → "st", "Sint-Michielsgestel" → "sint", "michielsgestel"). */
function wordsOf(s: string): string[] {
  return fold(quote(s))
    .split(NAME_SPLIT)
    .map((w) => ABBREV[w.replace(EDGE_PUNCT, "")] ?? w.replace(EDGE_PUNCT, ""))
    .filter(Boolean);
}

/** The input words that start no word of the name ("den" starts no word of "De Wolden"). */
function missing(name: string, words: readonly string[]): string[] {
  const n = wordsOf(name);
  return words.filter((w) => !n.some((x) => x.startsWith(w)));
}

/** The gemeente's own town: same gemeentecode and bare name ("Gemeente 's-Gravenhage" → woonplaats 's-Gravenhage). */
function townOf(top: LocDoc, docs: readonly LocDoc[]): LocDoc {
  if (top.type !== "gemeente") return top;
  const name = fold(bareName(top));
  return docs.find((d) => d.type === "woonplaats" && d.gemeentecode === top.gemeentecode && fold(bareName(d)) === name) ?? top;
}

/**
 * The best place doc and the input words its name lacks. A doc holding every word wins (exact name, PLACE_RANK, server
 * order); else the server's top doc stands, as it also matches synonyms ("Den Haag" is 's-Gravenhage), as its town.
 */
function pickPlace(docs: readonly LocDoc[], text: string): { doc: LocDoc; rest: string[] } | undefined {
  const top = docs[0];
  if (!top) return undefined;
  const words = wordsOf(text);
  const q = words.join(" ");
  const full = docs
    .map((d, i) => ({ d, i }))
    .filter((x) => missing(x.d.weergavenaam, words).length === 0)
    .map((x) => ({ d: x.d, k: [wordsOf(bareName(x.d)).join(" ") === q ? 0 : 1, PLACE_RANK[x.d.type ?? ""] ?? 5, x.i] }));
  full.sort((a, b) => compareKeys(a.k, b.k));
  if (full[0]) return { doc: full[0].d, rest: [] };
  return { doc: townOf(top, docs), rest: missing(top.weergavenaam, words) };
}

/** The street part of a weg/adres name: "Coolsingel, Rotterdam" → "Coolsingel". */
function streetPart(d: LocDoc): string {
  return d.weergavenaam.split(",")[0] ?? "";
}

/**
 * A place query: the place whose name holds every word; else, when the leftover words name the street the next
 * attempt finds ("Coolsingel Rotterdam"), that street; else the best place anyway, as PDOK also matches synonyms
 * ("Den Haag" is 's-Gravenhage) and the street query then finds only look-alikes ("De Haag, Brakel").
 */
const placeOrStreet = Effect.fn("shared.pdok.placeOrStreet")(function* (c: PdokCaller, a: Attempt, next: Attempt | undefined): PdokFn<Loc | undefined> {
  const best = pickPlace(yield* askAll(c, a.p), String(a.p.q));
  if (!best) return undefined;
  if (best.rest.length && next) {
    const st = yield* ask(c, next.p);
    if (st && missing(streetPart(st), best.rest).length === 0) return yield* fromLoc(st, next.approx);
  }
  return yield* fromLoc(best.doc, a.approx);
});

/** The queries to try for an input, best first: a CBS code, a postcode, else an address or place. */
export function attemptsFor(s: string): Attempt[] {
  const code = s.toUpperCase();
  for (const c of CODE_FIELDS) if (c.re.test(code)) return [{ p: { q: `${c.field}:${code.slice(c.from)}`, fq: `type:${c.type}` }, approx: false }];
  const m = s.match(POSTCODE);
  return m ? [postcodeAttempt(m)] : textAttempts(s);
}

/** Address, postcode [+ huisnummer], plaats, gemeente, CBS code (GM/WK/BU) or "lat,lon" → point + CBS codes. Usually 1 call. */
export const locate = Effect.fn("shared.pdok.locate")(function* (c: PdokCaller, input: string): PdokFn<Loc> {
  const s = input.trim();
  if (!s) return yield* inputError("location is empty", "Give an address ('Dam 1, Amsterdam'), postcode ('3511AB'), plaats, gemeente, wijk/buurt code or 'lat,lon'.");
  const m = s.match(LATLON);
  if (m) return yield* nearestAddress(c, s, Number(m[1]), Number(m[2]));
  // fallbacks depend on the previous answer: sequential
  const attempts = attemptsFor(s);
  for (const [i, a] of attempts.entries()) {
    if (a.place) {
      const l = yield* placeOrStreet(c, a, attempts[i + 1]);
      if (l) return l;
      continue;
    }
    const d = yield* ask(c, a.p);
    if (d) return yield* fromLoc(d, a.approx);
  }
  return yield* inputError(`location not found: ${input}`, "Try 'Straat 12, Plaats', a postcode with huisnummer ('3511AB 99') or a gemeente/wijk/buurt code.");
});

/** An area: its display name, Locatieserver type and boundary, plus the envelope for a server-side bbox. */
export interface Area {
  naam: string;
  type: string;
  geometry: Geometry;
  bbox: [number, number, number, number];
}

interface AreaDoc {
  type?: string;
  weergavenaam: string;
  geometrie_ll?: string;
}

const AREA_TYPES = "type:(provincie OR gemeente OR woonplaats OR wijk OR buurt)";
const AREA_FL = "type,weergavenaam,geometrie_ll";
/** "provincie Utrecht", "gemeente Bergen": the first word picks the type (Utrecht is a gemeente, woonplaats and provincie). */
const TYPE_PREFIX = /^(provincie|gemeente|woonplaats|wijk|buurt)\s+(.+)$/i;
const AREA_HINT = "Give a gemeente, woonplaats, wijk, buurt or provincie (e.g. 'Utrecht', 'provincie Gelderland', 'Lombok Utrecht'), or pass bbox.";

/** Candidates per lookup: the Locatieserver ranks "Provincie Utrecht" above "Lombok-Oost Utrecht" for "Lombok Utrecht". */
const AREA_ROWS = 10;
const AREA_MEMO_MS = 3_600_000;
/** Which type an ambiguous name means: "Utrecht" is the gemeente before the woonplaats, wijk, buurt or provincie. */
const TYPE_RANK: Record<string, number> = { gemeente: 0, woonplaats: 1, wijk: 2, buurt: 3, provincie: 4 };
const WORDS = /[\s,]+/;
const TYPE_WORD = /^(provincie|gemeente|wijk)\s+/i;

const askArea = Effect.fn("shared.pdok.askArea")(function* (c: PdokCaller, q: string, fq: string | undefined, rows: number): PdokFn<AreaDoc[]> {
  const u = `${LOC}${qs({ q, fq, fl: AREA_FL, rows })}`;
  const up = yield* Upstream;
  const j = yield* up.json<{ response?: { docs?: AreaDoc[] } }>({ source: c.source, url: u, breakerKey: c.breakerKey, cache: { key: `pdok-area:${u}`, ttlSeconds: LOC_TTL } });
  return j.response?.docs ?? [];
});

/** The display name without its type word and its ", gemeente, provincie" tail, folded: "Gemeente Súdwest-Fryslân" → "sudwest-fryslan". */
function bareName(d: AreaDoc): string {
  return norm((d.weergavenaam.split(",")[0] ?? "").replace(TYPE_WORD, ""));
}

/** Rank key of a doc for query words (lower first): misses a word, not the exact name, type, server order. */
function rankKey(d: AreaDoc, words: readonly string[], q: string, i: number): number[] {
  const name = norm(d.weergavenaam);
  const misses = words.some((w) => !name.includes(w)) ? 1 : 0;
  return [misses, bareName(d) === q ? 0 : 1, TYPE_RANK[d.type ?? ""] ?? 5, i];
}

function compareKeys(a: number[], b: number[]): number {
  for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) return (a[k] as number) - (b[k] as number);
  return 0;
}

/** The docs, most likely meant first (at most AREA_ROWS docs, a few words: the inner loops are tiny). */
function rankAreas(docs: readonly AreaDoc[], name: string): AreaDoc[] {
  // folded like the names: "Fryslan" must equal "Fryslân"
  const q = norm(name);
  const words = q.split(WORDS).filter(Boolean);
  const keyed = docs.map((d, i) => ({ d, k: rankKey(d, words, q, i) }));
  keyed.sort((a, b) => compareKeys(a.k, b.k));
  return keyed.map((x) => x.d);
}

/** The first ranked doc with a polygon (a doc can carry a point or no geometry). */
function firstArea(docs: readonly AreaDoc[]): Area | undefined {
  for (const d of docs) {
    const a = toArea(d);
    if (a) return a;
  }
  return undefined;
}

/** An area doc → Area, or undefined when its geometry is no polygon (a point or a line is no area). */
function toArea(d: AreaDoc): Area | undefined {
  const g = d.geometrie_ll ? parseWkt(d.geometrie_ll) : null;
  if (!g || (g.type !== "Polygon" && g.type !== "MultiPolygon")) return undefined;
  const bbox = bboxOf(g);
  return bbox ? { naam: d.weergavenaam, type: d.type ?? "gebied", geometry: g, bbox } : undefined;
}

/** The memo hands one Area to every caller for an hour: frozen all the way down (polygon, bbox), so none can alter it. */
function deepFreeze<T>(v: T): T {
  if (typeof v === "object" && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.values(v)) deepFreeze(k);
  }
  return v;
}

/**
 * Area name → boundary: provincie, gemeente, woonplaats, wijk or buurt (one request, cached a week; a leading type
 * word narrows it). When no area matches, a second lookup says what the name is instead (a postcode, a street).
 */
const lookupArea = Effect.fn("shared.pdok.lookupArea")(function* (c: PdokCaller, name: string): Effect.fn.Return<Area, PdokError, Upstream | Cache> {
  const s = name.trim();
  if (!s) return yield* inputError("gebied is empty", AREA_HINT);
  const m = s.match(TYPE_PREFIX);
  const asked = m ? (m[2] as string) : s;
  // a regional or common name the Locatieserver does not know ("Ljouwert", "Friesland") is asked for under its target
  const q = placeAlias(asked) ?? asked;
  const area = firstArea(rankAreas(yield* askArea(c, q, m ? `type:${(m[1] as string).toLowerCase()}` : AREA_TYPES, AREA_ROWS), q));
  if (area) return deepFreeze(area);
  const other = (yield* askArea(c, q, undefined, 1))[0];
  if (other) return yield* inputError(`"${name}" is a ${other.type ?? "location"} (${other.weergavenaam}), not an area`, AREA_HINT);
  return yield* inputError(`area not found: ${name}`, AREA_HINT);
});

/**
 * Area name → boundary: provincie, gemeente, woonplaats, wijk or buurt (one request, cached a week; a leading type
 * word narrows it). When no area matches, a second lookup says what the name is instead (a postcode, a street).
 * The parsed area (polygon and bbox, ~1.5 ms a province) is kept an hour per process: the Cache holds only the text.
 */
export const locateArea = Effect.fn("shared.pdok.locateArea")(function* (c: PdokCaller, name: string): Effect.fn.Return<Area, PdokError, Upstream | Cache> {
  // Memo is optional on purpose: overheid (not ours to edit) calls this under a declared `Upstream | Cache`, so a
  // required Memo would not compile there. Every tool run provides it; without it the lookup just goes uncached.
  const memo = yield* Effect.serviceOption(Memo);
  const look = lookupArea(c, name);
  return yield* (Option.isSome(memo) ? memo.value.get(`pdok-area:${c.source}:${name.trim().toLowerCase()}`, AREA_MEMO_MS, look) : look);
});
