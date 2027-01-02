/**
 * PDOK Locatieserver, shared by the sources that place things on the map: address / postcode / place / CBS code /
 * coordinate → point + gemeente, wijk, buurt codes (`locate`), and an area name → its boundary (`locateArea`). The
 * caller names its source and breaker key, so the cache file, cutoff and stats stay with the source that asked.
 */
import { Effect, Option } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import { holding, holds } from "../../core/http/count.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { Memo } from "../../core/memo.ts";
import { bboxOf, parseWkt, wktPoint, type Geometry } from "../../lib/geo.ts";
import { round } from "../../lib/numbers.ts";
import { qs } from "../../lib/odata.ts";
import { inNetherlands, parsePoint, rdToWgs84, type ParsedPoint } from "../../lib/rd.ts";
import { closest } from "../../lib/closest.ts";
import { officialProvince, PROVINCIES } from "../../lib/provinces.ts";
import { aliasPhrases, nameKey, norm, placeAlias, spellings } from "../../lib/text.ts";

/** Which source asks: its cache file and stats, and the breaker key PDOK failures count against. */
export interface PdokCaller {
  source: string;
  breakerKey: string;
}

export type Params = Record<string, string | number | undefined>;
type PdokError = ToolInputError | UpstreamError | SourceUnavailable;
type Pdok<A> = Effect.Effect<A, PdokError, Upstream | Cache>;
type PdokFn<A> = Effect.fn.Return<A, PdokError, Upstream | Cache>;
const DAY_S = 86_400;

export const LOC = "https://api.pdok.nl/bzk/locatieserver/search/v3_1/free";
export const REVERSE = "https://api.pdok.nl/bzk/locatieserver/search/v3_1/reverse";
/** Addresses and their wijk/buurt codes change rarely. */
const LOC_TTL = 7 * DAY_S;
const BU_CODE = /^BU\d{4}\w{4}$/;
const WK_CODE = /^WK\d{4}\w{2}$/;
const GM_CODE = /^GM\d{4}$/;
const POSTCODE = /^(\d{4})\s?([A-Za-z]{2})(?:\s+(\d+)(.*))?$/i;
export const POSTCODE_ONLY = /^\d{4}\s?[A-Z]{2}$/i;
const STREET_NUMBER = /^(.+)\s+(\d+)(.*)$/;
/** A street that ends in "99 B": that is a number and a letter, so the real number comes later ("Oudegracht 99 B 2"). */
const ENDS_NUMBER_LETTER = /\s\d+[\s-]*[a-z]$/i;
const SUFFIX_LETTER = /^([-\s]*)([a-z])(?![a-z])/i;
const PLAATS_POSTCODE = /^(\d{4})\s?([A-Za-z]{2})\s+(.+)$/;
const LETTER = /\p{L}/u;
const ALL_DIGITS = /^\d+$/;
/** A toevoeging is one token of at most 4 characters (BAG): after "-", a space or the number or letter itself. */
const SUFFIX_TOEVOEGING = /^(?:\s*-\s*|\s+|)([a-z0-9]{1,4})(?![a-z0-9])/i;
const DIGIT = /\d/;
const JUNK_LEAD = /^[\s,-]+/;
const BAG_ID = /^\d{16}$/;
const QUOTES = /["\\]/g;

export interface Loc {
  naam: string;
  type: string;
  lat: number;
  lon: number;
  gemeente?: string;
  wijk?: string;
  buurt?: string;
  /** A fuzzy fallback matched (not the exact street + number), or the name lacks words of the query. */
  benadering?: boolean;
}

/** What an answer to a `bij` or near question says about the place it used. */
export function placeUsed(l: Loc): { naam: string; benadering?: true } {
  return { naam: l.naam, ...approximate(l) };
}

/** `benadering: true` for an answer when the place found may not be the one asked for, else nothing. */
export function approximate(l: { benadering?: boolean }): { benadering?: true } {
  return l.benadering ? { benadering: true } : {};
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
  const p = wktPoint(s);
  if (!p) throw inputError(`PDOK returned no coordinate (${s})`);
  return { lon: p[0], lat: p[1] };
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

/** The docs of one Locatieserver answer, how many matched in all, and the URL that was asked (to cite as source). */
export interface DocsPage<D> {
  url: string;
  docs: D[];
  numFound: number;
}

/** What the Locatieserver sends; a search without hits has 0 and an empty list. */
type Answer<D> = { response?: { docs?: D[]; numFound?: number } } | null;
const DOCS = { rows: "docs" } as const;
const COUNTED_DOCS = { ...DOCS, count: "numFound" } as const;

/** One cached Locatieserver request. */
function getPage<D>(c: PdokCaller, url: string): Pdok<DocsPage<D>> {
  return Effect.flatMap(Upstream, (up) =>
    up.json<Answer<D>>({ source: c.source, url, breakerKey: c.breakerKey, cache: { key: `pdok:${url}`, ttlSeconds: LOC_TTL, valid: (j) => holds(j?.response, COUNTED_DOCS) } }).pipe(
      Effect.flatMap((j) => holding(j?.response, COUNTED_DOCS, url, c.source)),
      Effect.map(({ docs, numFound }) => ({ url, docs, numFound })),
    ),
  );
}

function getDocs<D>(c: PdokCaller, url: string): Pdok<D[]> {
  return Effect.map(getPage<D>(c, url), (r) => r.docs);
}

/** A free-text search request with the caller's own query parameters (q, fq, fl, rows). */
export function searchFree<D = PdokDoc>(c: PdokCaller, p: Params): Pdok<DocsPage<D>> {
  return getPage<D>(c, `${LOC}${qs(p)}`);
}

function askAll(c: PdokCaller, p: Params, base = LOC): Pdok<LocDoc[]> {
  return getDocs<LocDoc>(c, `${base}${qs({ fl: FL, rows: 1, ...p })}`);
}

function ask(c: PdokCaller, p: Params, base = LOC): Pdok<LocDoc | undefined> {
  return Effect.map(askAll(c, p, base), (d) => d[0]);
}

/** A value inside a Locatieserver "…" phrase: without quotes and backslashes (a trailing `\` makes the server answer 400). */
export function quote(s: string): string {
  return s.replace(QUOTES, "");
}

/** The clause that asks for a whole name in one of `fields`, in each spelling a register may have. */
export function nameFq(fields: readonly string[], name: string): string {
  const clauses = fields.flatMap((field) => spellings(name).map((s) => `${field}:"${quote(s)}"`));
  return clauses.length > 1 ? `(${clauses.join(" OR ")})` : clauses.join("");
}

/** One Locatieserver query; `approx` marks a fuzzy fallback. */
interface Attempt {
  p: Params;
  approx: boolean;
  /** The exact number without the asked letter or toevoeging. */
  retry?: boolean;
  /** A place query: the best of AREA_ROWS docs (see placeOrStreet), not the first doc. */
  place?: boolean;
}

/** CBS codes the Locatieserver knows by field (a gemeentecode without its GM prefix). */
const CODE_FIELDS: readonly { re: RegExp; field: string; type: string; from: number }[] = [
  { re: BU_CODE, field: "buurtcode", type: "buurt", from: 0 },
  { re: WK_CODE, field: "wijkcode", type: "wijk", from: 0 },
  { re: GM_CODE, field: "gemeentecode", type: "gemeente", from: 2 },
];

/** A coordinate: reverse geocode to the nearest address so the wijk/buurt codes come along. */
function nearestAddress(c: PdokCaller, s: string, p: ParsedPoint): Pdok<Loc> {
  const at = p.kind === "rd" ? rdToWgs84(p.x, p.y) : p;
  const query = p.kind === "rd" ? { x: p.x, y: p.y } : { lat: p.lat, lon: p.lon };
  return Effect.flatMap(reverseAt<LocDoc>(c, query, ["adres"], { rows: 1, fl: FL }), (docs) => {
    const d = docs[0];
    return d ? Effect.map(fromLoc(d), (l) => ({ ...l, lat: at.lat, lon: at.lon, naam: `${s} (bij ${d.weergavenaam})` })) : Effect.succeed({ naam: s, type: "coördinaat", lat: at.lat, lon: at.lon });
  });
}

/** A point for the reverse geocoder: WGS84 or RD (x, y in metres). */
export type ReversePoint = { lat: number; lon: number } | { x: number; y: number };

export interface ReverseOptions {
  /** Radius in metres; 0 = only areas that contain the point. */
  distance?: number;
  /** Docs over all types together (the Locatieserver cuts the whole answer, not each type). */
  rows?: number;
  fl: string;
}

/** A Locatieserver doc as far as every type shares it. */
export interface PdokDoc {
  type?: string;
  weergavenaam?: string;
  /** Reverse only: metres from the asked point. */
  afstand?: number;
  [field: string]: unknown;
}

/** Near-identical points share one cache row: 6 decimals of a degree is 0.1 m, 2 decimals of a metre 1 cm. */
export function reverseUrl(point: ReversePoint, types: readonly string[], o: ReverseOptions): string {
  const where = "lat" in point ? [`lat=${round(point.lat, 6)}`, `lon=${round(point.lon, 6)}`] : [`X=${round(point.x, 2)}`, `Y=${round(point.y, 2)}`];
  const parts = [...where, ...types.map((t) => `type=${encodeURIComponent(t)}`), `fl=${encodeURIComponent(o.fl)}`, `rows=${o.rows ?? 10}`];
  if (o.distance !== undefined) parts.push(`distance=${o.distance}`);
  return `${REVERSE}?${parts.join("&")}`;
}

/**
 * One reverse request for a point: the docs of every asked type within `distance` (the containing area of each area
 * type with distance 0), each with its `afstand`. Types are repeated `type=` params, so one request serves them all.
 */
export function reverseAt<D = PdokDoc>(c: PdokCaller, point: ReversePoint, types: readonly string[], o: ReverseOptions): Pdok<D[]> {
  return getDocs<D>(c, reverseUrl(point, types, o));
}

/** Like `reverseAt`, with the URL that was asked. */
export function reversePage<D = PdokDoc>(c: PdokCaller, point: ReversePoint, types: readonly string[], o: ReverseOptions): Pdok<DocsPage<D>> {
  return getPage<D>(c, reverseUrl(point, types, o));
}

/** toLoc as a step (a doc without a coordinate is an input error). */
function fromLoc(d: LocDoc, approx = false): Pdok<Loc> {
  return fromPure(() => toLoc(d, approx));
}

function flagged(l: Loc, approx: boolean): Loc {
  return approx ? { ...l, benadering: true } : l;
}

/** postcode → an address in it (postcode docs carry no wijk/buurt codes). */
function postcodeAttempt(m: RegExpMatchArray): Attempt {
  return { p: { q: `postcode:${postcodeOf(m)}`, fq: "type:adres" }, approx: false };
}

function postcodeOf(m: RegExpMatchArray): string {
  return `${m[1]}${(m[2] as string).toUpperCase()}`;
}

/** The letter and the toevoeging after a huisnummer. */
export interface HouseSuffix {
  letter?: string;
  toevoeging?: string;
}

/**
 * What follows the huisnummer, as at most one letter, then at most one toevoeging (a token of up to 4 characters, after
 * "-", a space or the letter), then the rest (place words). A toevoeging that is a word after a space ("Dam 1 Goes")
 * counts only when `wordToevoeging` says so (a ", plaats" follows): else it is a place word.
 */
function splitTail(tail: string, wordToevoeging: boolean): { suffix: HouseSuffix; rest: string; loose: boolean } {
  let t = tail;
  const suffix: HouseSuffix = {};
  const l = t.match(SUFFIX_LETTER);
  const separated = !!l?.[1];
  if (l) {
    suffix.letter = (l[2] as string).toUpperCase();
    t = t.slice(l[0].length);
  }
  const v = t.match(SUFFIX_TOEVOEGING);
  const spaced = v && /^\s+[^-\s]/.test(t);
  if (v && (!spaced || wordToevoeging || DIGIT.test(v[1] as string))) {
    suffix.toevoeging = v[1] as string;
    t = t.slice(v[0].length);
  }
  // a lone letter after "-" or a space is a huisletter or a toevoeging: BAG stores both ("1-H", "56C-1")
  return { suffix, rest: t.replace(JUNK_LEAD, "").trim(), loose: separated && !!suffix.letter && !suffix.toevoeging };
}

/**
 * The suffix after a huisnummer: "A" (letter), "-1" or " 1" (toevoeging), "bis" (a word: toevoeging, not letter "b"),
 * "A-2" and "A 2" (letter, then toevoeging). Anything after that one token is not part of it.
 */
export function parseSuffix(tail: string): HouseSuffix {
  return splitTail(tail, true).suffix;
}

/** An address as typed: street or postcode, huisnummer, letter, toevoeging, place. */
export interface AddressInput {
  /** The input without its ", plaats" comma, for the free-text query. */
  text: string;
  nummer: string;
  suffix: HouseSuffix;
  /** The lone letter may be a toevoeging ("1-H"): both readings count. */
  loose?: boolean;
  /** straat: the street name; postcode: undefined. */
  straat?: string;
  postcode?: string;
  plaats?: string;
}

const COUNTRY = /,\s*(?:nederland|netherlands|nl)\s*$/i;
const ADAM = /\ba['\u2018\u2019]dam\b/gi;
const SNITS = /\bsnits\b/gi;
const LJOUWERT = /\bljouwert\b/gi;
/** Not "Rotterdam The Hague Airport", nor the street "Rotterdam The Hague". */
const THE_HAGUE = /(?<!rotterdam )\bthe hague\b(?! airport)/gi;

/**
 * The query as the Locatieserver understands it: without a trailing country (it would read "Nederland" as the village
 * of that name) and with "A'dam", "The Hague" and the Frisian "Snits" and "Ljouwert" written out (it knows none of them).
 */
function tidy(s: string): string {
  return s.replace(COUNTRY, "").replace(ADAM, "Amsterdam").replace(SNITS, "Sneek").replace(LJOUWERT, "Leeuwarden").replace(THE_HAGUE, "Den Haag");
}

/** Text before and after the last comma: "straat 12, Plaats". */
export function splitPlace(input: string): { q: string; plaats?: string } {
  const s = tidy(input);
  const comma = s.lastIndexOf(",");
  return comma >= 0 ? { q: s.slice(0, comma).trim(), plaats: s.slice(comma + 1).trim() } : { q: s.trim() };
}

/** Street, number and the text after it: the street is the longest one ("Plein 1944 5" is street "Plein 1944", number 5). */
function splitNumber(q: string): { straat: string; nummer: string; tail: string } | undefined {
  const m = q.match(STREET_NUMBER);
  if (!m) return undefined;
  const straat = m[1] as string;
  if (!ENDS_NUMBER_LETTER.test(straat)) return { straat, nummer: m[2] as string, tail: m[3] as string };
  // "Oudegracht 99 B 2": the last number is the toevoeging; split again before it
  const inner = splitNumber(straat);
  return inner ? { ...inner, tail: `${inner.tail}${q.slice(straat.length)}` } : { straat, nummer: m[2] as string, tail: m[3] as string };
}

/** "straat 12[A][-1][ plaats][, Plaats]" or "postcode 12[A]": undefined when no huisnummer is given (a place, a street, a postcode). */
export function parseAddress(s: string): AddressInput | undefined {
  const { q, plaats } = splitPlace(s);
  const pc = q.match(POSTCODE);
  if (pc?.[3]) {
    const t = splitTail(pc[4] ?? "", plaats !== undefined);
    return { text: s, nummer: pc[3], suffix: t.suffix, ...(t.loose ? { loose: true } : {}), postcode: postcodeOf(pc) };
  }
  const adr = splitNumber(q);
  if (!adr || !LETTER.test(adr.straat)) return undefined;
  const t = splitTail(adr.tail, plaats !== undefined);
  const text = `${q} ${plaats ?? ""}`.trim();
  const base = { text, nummer: adr.nummer, suffix: t.suffix, ...(t.loose ? { loose: true } : {}), straat: adr.straat };
  // the tools' own output "Dam 1, 1012JS Amsterdam": the postcode finds the address, the rest is the place
  const inPostcode = plaats?.match(PLAATS_POSTCODE);
  if (inPostcode) return { ...base, postcode: postcodeOf(inPostcode), plaats: inPostcode[3] as string };
  const where = plaats ?? (t.rest || undefined);
  return { ...base, ...(where ? { plaats: where } : {}) };
}

/** "3511 99": a postcode without its two letters is no address (and no place); the fuzzy search would answer anyway. */
export function lacksLetters(s: string): boolean {
  const adr = splitNumber(splitPlace(s).q);
  return !!adr && !LETTER.test(adr.straat);
}

export function noLetters(input: string) {
  return inputError(`"${input}" is no address: a postcode needs its two letters ('3511AB 99')`, "Or give street + number + place ('Dam 1, Amsterdam').");
}

/** A toevoeging as a filter; a number also as its zero-padded form ("1" is stored as "01" in some complexes, as "1" in others). */
function toevoegingFq(t: string): string {
  const n = ALL_DIGITS.test(t) ? String(Number(t)) : t;
  const forms = ALL_DIGITS.test(t) ? [...new Set([t, n, n.padStart(2, "0")])] : [t];
  return forms.length > 1 ? `huisnummertoevoeging:(${forms.map((f) => `"${quote(f)}"`).join(" OR ")})` : `huisnummertoevoeging:"${quote(t)}"`;
}

function suffixFq(x: HouseSuffix, loose = false): string {
  if (loose && x.letter) return ` AND (huisletter:"${quote(x.letter)}" OR ${toevoegingFq(x.letter)})`;
  return `${x.letter ? ` AND huisletter:"${quote(x.letter)}"` : ""}${x.toevoeging ? ` AND ${toevoegingFq(x.toevoeging)}` : ""}`;
}

/** The base of an exact query: the postcode + number as `q`, or the street + number as a filter. */
function exactQuery(a: AddressInput): { q: string; fq: string } {
  // "Dam 1, 1012JS Amsterdam": the street must be the one of the postcode
  if (a.postcode) return { q: `postcode:${a.postcode} AND huisnummer:${a.nummer}`, fq: `type:adres${a.straat ? ` AND straatnaam:"${quote(a.straat)}"` : ""}` };
  return { q: a.text, fq: `type:adres AND huisnummer:${a.nummer} AND straatnaam:"${quote(a.straat ?? "")}"` };
}

/**
 * The queries for an address with a huisnummer: the exact street (or postcode) + number first; free text happily
 * matches the same street elsewhere ("Oudegracht 100 Utrecht" matched Alkmaar until straatnaam, huisnummer and
 * woonplaats were constrained). With a letter or toevoeging that does not exist, the number alone comes next
 * (`retry`: the letter and toevoeging are a preference); a street then also gets a free-text fallback, flagged approximate.
 */
function addressAttempts(a: AddressInput): Attempt[] {
  const inPlaats = a.postcode ? "" : inPlaatsFq(a.plaats);
  const { q, fq } = exactQuery(a);
  const suffix = suffixFq(a.suffix, a.loose);
  const exact: Attempt = { p: { q, fq: `${fq}${suffix}${inPlaats}` }, approx: false };
  const retry: Attempt[] = suffix ? [{ p: { q, fq: `${fq}${inPlaats}` }, approx: true, retry: true }] : [];
  if (a.postcode) return [exact, ...retry];
  return [exact, ...retry, { p: { q: fuzzyText(a), fq: `type:adres AND huisnummer:${a.nummer}${inPlaats}` }, approx: true }];
}

/** Words of at least this many letters tolerate a typo in the free-text fallback ("Oudegrach~" finds Oudegracht). */
const FUZZY_MIN = 4;
const SOLR_SPECIAL = /[+\-&|!(){}[\]^"~*?:\\/]/g;

/** The free text with `~` on each street word of FUZZY_MIN letters or more; the number and place stay as typed. */
function fuzzyText(a: AddressInput): string {
  const street = a.straat ?? "";
  const words = street.split(/\s+/).map((w) => (w.replace(SOLR_SPECIAL, "").length >= FUZZY_MIN && /^\p{L}+$/u.test(w) ? `${w}~` : w));
  return `${words.join(" ")}${a.text.slice(street.length)}`;
}

function inPlaatsFq(plaats: string | undefined): string {
  return plaats && !POSTCODE_ONLY.test(plaats) ? ` AND ${nameFq(["woonplaatsnaam", "gemeentenaam"], plaats)}` : "";
}

/** The filter for a place: "Amersfoort, Utrecht" names the province, "Lombok, Utrecht" the town of the same name. */
function placeFq(plaats: string | undefined, inPlaats: string): string {
  return plaats && inPlaats && PROVINCE_AND_PLACE.has(norm(plaats)) ? inPlaats.replace(/\)$/, ` OR provincienaam:"${quote(plaats)}")`) : inPlaats;
}

/** No huisnummer: a place (gemeente, woonplaats, wijk, buurt) first, then a street or postcode. */
function placeAttempts(s: string): Attempt[] {
  const { q, plaats } = splitPlace(s);
  const inPlaats = plaats && isProvince(plaats) ? "" : inPlaatsFq(plaats);
  const text = `${q} ${plaats ?? ""}`.trim();
  return [
    { p: { q: text, fq: `type:(gemeente OR woonplaats OR wijk OR buurt)${placeFq(plaats, inPlaats)}`, rows: AREA_ROWS }, approx: false, place: true },
    { p: { q: text, fq: `type:(weg OR postcode OR adres)${inPlaats}` }, approx: true },
  ];
}

/** For a point: the town before the gemeente of the same name (the gemeente centroid can lie far outside it). */
const PLACE_RANK: Record<string, number> = { woonplaats: 0, gemeente: 1, wijk: 2, buurt: 3 };
const MARKS = /\p{M}/gu;
const CURLY = /[\u2018\u2019]/g;
/** Other ways to write a word of a place name: "St. Michielsgestel", "Hengelo Gld", "1e Jan Steenstraat". */
const ABBREV: Record<string, string> = {
  st: "sint",
  gld: "gelderland",
  ov: "overijssel",
  nh: "noord holland",
  zh: "zuid holland",
  lb: "limburg",
  // as CBS writes "Bergen (L)" from 2027
  li: "l",
  nb: "noord brabant",
  "1e": "eerste",
  "2e": "tweede",
  "3e": "derde",
};
/** Words that say what kind of thing is meant, not its name. */
const TYPE_WORDS: ReadonlySet<string> = new Set(["gemeente", "stad", "plaats"]);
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
    .flatMap((w) => {
      const bare = w.replace(EDGE_PUNCT, "");
      return ABBREV[bare]?.split(" ") ?? bare;
    })
    .filter(Boolean);
}

const POSTCODE_IN_TEXT = /\b\d{4}\s?[a-z]{2}\b/gi;
const APOSTROPHES = /'/g;

/** Provinces whose name is a woonplaats too. */
const PROVINCE_AND_PLACE: ReadonlySet<string> = new Set(["Groningen", "Utrecht", "Zeeland"].map(norm));
/** The other provinces: no woonplaats or gemeente has their name. */
const ONLY_PROVINCE: ReadonlySet<string> = new Set(
  PROVINCIES.filter((p) => !PROVINCE_AND_PLACE.has(norm(p))).flatMap((p) => [p, officialProvince(p)].map((n) => wordsOf(n).join(" "))),
);

/** "Zuidlaren, Drenthe", "Hengelo, Gld": a province is no woonplaatsnaam, so it only belongs in the text. */
function isProvince(plaats: string): boolean {
  return ONLY_PROVINCE.has(wordsOf(plaats).join(" "));
}

/** The words of a query or name for `unnamed`, without apostrophes. */
function bareWords(s: string): string[] {
  return wordsOf(s).map((w) => w.replace(APOSTROPHES, ""));
}

/** The words the name should hold: type words say nothing about the name, unless they are all there is. */
function named(words: string[]): string[] {
  const rest = words.filter((w) => !TYPE_WORDS.has(w));
  return rest.length ? rest : words;
}

/** A word the name holds as a prefix ("a/d" for "aan den"); a query of one word needs a whole word ("Hout" is not Houten). */
function lacks(own: readonly string[], words: readonly string[]): boolean {
  const whole = words.length === 1;
  return words.some((w) => !own.some((x) => (whole ? x === w : x.startsWith(w))));
}

/**
 * True when the name lacks a word of the query: PDOK answered with something else (a town for an unknown street).
 * `strict` counts type words too: a street must hold them before it may answer instead of the place.
 */
function unnamed(name: string, query: string, strict = false): boolean {
  const own = bareWords(name);
  const asked = fold(tidy(query).replace(POSTCODE_IN_TEXT, " "));
  // with aliases ("Den Haag" is 's-Gravenhage), unless the street itself carries the typed word ("Friesland, Amsterdam"):
  // then as typed counts too
  const street = fold(name.split(",")[0] ?? "");
  const forms = aliasPhrases(street) === street ? [aliasPhrases(asked)] : [asked, aliasPhrases(asked)];
  return forms.every((q) => lacks(own, strict ? bareWords(q) : named(bareWords(q))));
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

/**
 * A place query: the place whose name holds every word; else, when the next attempt finds a street whose name
 * holds every word of the query ("Coolsingel Rotterdam"), that street; else the best place anyway, as PDOK also matches
 * synonyms ("Den Haag" is 's-Gravenhage) and the street query then finds only look-alikes ("De Haag, Brakel").
 */
const placeOrStreet = Effect.fn("shared.pdok.placeOrStreet")(function* (c: PdokCaller, a: Attempt, next: Attempt | undefined): PdokFn<Loc | undefined> {
  const best = pickPlace(yield* askAll(c, a.p), String(a.p.q));
  if (!best) return undefined;
  if (best.rest.length && next) {
    const st = yield* ask(c, next.p);
    if (st && !unnamed(st.weergavenaam, String(a.p.q), true)) return yield* fromLoc(st);
  }
  return yield* fromLoc(best.doc);
});

/** The queries to try for an input, best first: a CBS code, a postcode, else an address or place. */
export function attemptsFor(s: string): Attempt[] {
  const code = s.toUpperCase();
  for (const c of CODE_FIELDS) if (c.re.test(code)) return [{ p: { q: `${c.field}:${code.slice(c.from)}`, fq: `type:${c.type}` }, approx: false }];
  const a = parseAddress(s);
  if (a) return addressAttempts(a);
  const m = s.match(POSTCODE);
  return m ? [postcodeAttempt(m)] : placeAttempts(s);
}

/** Address, postcode [+ huisnummer], plaats, gemeente, CBS code (GM/WK/BU) or a coordinate (WGS84 "lat,lon", RD "x,y") → point + CBS codes. Usually 1 call. */
export const locate = Effect.fn("shared.pdok.locate")(function* (c: PdokCaller, input: string): PdokFn<Loc> {
  const s = input.trim();
  if (!s) return yield* inputError("location is empty", "Give an address ('Dam 1, Amsterdam'), postcode ('3511AB'), plaats, gemeente, wijk/buurt code or a coordinate ('52.37,4.89' or RD '121000,487000').");
  // "3511 99" parses as two numbers but lies outside the country: not a point, and no address either (below)
  const pt = parsePoint(s);
  if (pt && inNetherlands(pt)) return yield* nearestAddress(c, s, pt);
  if (lacksLetters(s)) return yield* noLetters(input);
  // fallbacks depend on the previous answer: sequential
  const attempts = attemptsFor(s);
  // a place or street query is judged by its words; an address query by which attempt answered
  const byName = attempts.some((a) => a.place);
  for (const [i, a] of attempts.entries()) {
    if (a.place) {
      const l = yield* placeOrStreet(c, a, attempts[i + 1]);
      if (l) return flagged(l, unnamed(l.naam, s));
      continue;
    }
    const d = yield* ask(c, a.p);
    // no huisnummer asked: an address can only stand in for the place, whatever its name holds
    if (d) return yield* fromLoc(d, byName ? d.type === "adres" || unnamed(d.weergavenaam, s) : a.approx);
  }
  return yield* inputError(`location not found: ${input}`, "Try 'Straat 12, Plaats', a postcode with huisnummer ('3511AB 99') or a gemeente/wijk/buurt code.");
});

/** An address doc of the Locatieserver; the caller's `fl` decides which more fields it carries. */
export interface AdresDoc extends PdokDoc {
  weergavenaam: string;
  huisnummer?: number;
  huisletter?: string;
  huisnummertoevoeging?: string;
  adrestype?: string;
  straatnaam?: string;
  woonplaatsnaam?: string;
  gemeentenaam?: string;
}

export interface FoundAddress<D> {
  doc: D;
  /** The Locatieserver URL that answered. */
  url: string;
  /** A fuzzy fallback matched, not the exact street + number. */
  approx: boolean;
}

/** BAG ids are 16 digits: gemeente (4), object type (2), serial. Type 20 is a nummeraanduiding. */
const BAG_ID_FIELDS: Record<string, string> = { "20": "nummeraanduiding_id", "01": "adresseerbaarobject_id", "02": "adresseerbaarobject_id", "03": "adresseerbaarobject_id" };
const ADRES_FL = "weergavenaam,huisnummer,huisletter,huisnummertoevoeging,adrestype,straatnaam,woonplaatsnaam,gemeentenaam";
const ADDRESS_HINT = "Give street + number + place ('Dam 1, Amsterdam'), postcode + number ('1012JS 1'), or a 16-digit BAG id of a nummeraanduiding, verblijfsobject, ligplaats or standplaats.";
const CANDIDATES = 10;
/** The messages callers recognise (see pdok/client `plainMiss`): built here, so a rewording cannot go unnoticed. */
export const DID_YOU_MEAN = "Did you mean ";
export function notFoundMessage(input: string): string {
  return `address not found: ${input}`;
}
export function noHuisnummerMessage(input: string): string {
  return `"${input}" has no huisnummer: it is a place, street or postcode, not an address`;
}
const NO_LETTER = " AND -huisletter:[* TO *]";
const NO_TOEVOEGING = " AND -huisnummertoevoeging:[* TO *]";

function upper(v: string | undefined): string {
  return (v ?? "").toUpperCase();
}

/** Toevoegingen are equal as text, or as numbers when both are digits ("1" and "01"). */
function sameToevoeging(a: string | undefined, b: string | undefined): boolean {
  const x = upper(a);
  const y = upper(b);
  return x === y || (ALL_DIGITS.test(x) && ALL_DIGITS.test(y) && Number(x) === Number(y));
}

/** The doc's letter and toevoeging are the asked ones; `loose`: a lone asked letter may also be the toevoeging. */
export function sameSuffix(d: Pick<AdresDoc, "huisletter" | "huisnummertoevoeging">, x: HouseSuffix, loose = false): boolean {
  if (upper(d.huisletter) === upper(x.letter) && sameToevoeging(d.huisnummertoevoeging, x.toevoeging)) return true;
  return loose && !d.huisletter && sameToevoeging(d.huisnummertoevoeging, x.letter);
}

/** The doc that is exactly the asked letter and toevoeging; else the only doc; else none (ambiguous). */
function pickExact(docs: readonly AdresDoc[], x: HouseSuffix, loose: boolean): AdresDoc | undefined {
  const same = docs.filter((d) => sameSuffix(d, x, loose));
  return same.length === 1 ? same[0] : docs.length === 1 ? docs[0] : undefined;
}

/** An address by BAG id: its hoofdadres when an object has several. */
function pickById(docs: readonly AdresDoc[]): AdresDoc | undefined {
  return docs.find((d) => d.adrestype === "hoofdadres") ?? docs[0];
}

const addressById = Effect.fn("shared.pdok.addressById")(function* (c: PdokCaller, id: string, fl: string): PdokFn<FoundAddress<AdresDoc>> {
  const field = BAG_ID_FIELDS[id.slice(4, 6)];
  if (!field) return yield* inputError(`BAG id ${id} is not an address id`, "Use a nummeraanduiding id (type 20), or a verblijfsobject (01), ligplaats (02) or standplaats (03) id. A pand id has no single address.");
  const page = yield* getPage<AdresDoc>(c, `${LOC}${qs({ q: "*:*", fq: `${field}:${id}`, fl, rows: CANDIDATES })}`);
  const doc = pickById(page.docs);
  return doc ? { doc, url: page.url, approx: false } : yield* inputError(`BAG id not found: ${id}`, ADDRESS_HINT);
});

/** Distinct addresses to name in an error, at most CANDIDATES, with how many there are in all. */
function listed(docs: readonly AdresDoc[], numFound: number): string {
  const names = [...new Set(docs.map((d) => d.weergavenaam))];
  const shown = names.slice(0, CANDIDATES).join("; ");
  return numFound > Math.min(names.length, CANDIDATES) ? `${shown} (${numFound} in all)` : shown;
}

/** The addresses to name in an error: one per street, number and place (a complex has dozens of "Dam 1B-01"). */
function candidates(docs: readonly AdresDoc[]): string[] {
  const seen = new Map<string, string>();
  for (const d of docs) {
    const key = d.straatnaam && d.woonplaatsnaam ? `${d.straatnaam}|${d.huisnummer ?? ""}|${d.woonplaatsnaam}` : d.weergavenaam;
    seen.set(key, seen.get(key) ?? d.weergavenaam);
  }
  return [...seen.values()].slice(0, CANDIDATES);
}

/** The exact query for an address with no suffix asked: only the plain number, not "1B-01" (those come second). */
function plainOnly(a: Attempt, x: HouseSuffix): Attempt {
  return { ...a, p: { ...a.p, fq: `${a.p.fq}${x.letter ? "" : NO_LETTER}${x.toevoeging ? "" : NO_TOEVOEGING}` } };
}

interface Asked {
  input: string;
  parsed: AddressInput;
  fl: string;
}

/** One exact attempt: the plain number first when no letter/toevoeging was asked, then the asked suffix as it is. */
const exactDoc = Effect.fn("shared.pdok.exactDoc")(function* (c: PdokCaller, a: Attempt, q: Asked): PdokFn<FoundAddress<AdresDoc> | undefined> {
  const { suffix } = q.parsed;
  // a lone letter that may be a toevoeging ("1-H") asks both readings at once
  const tries = (suffix.letter && suffix.toevoeging) || q.parsed.loose ? [a] : [plainOnly(a, suffix), a];
  for (const t of tries) {
    const page = yield* getPage<AdresDoc>(c, `${LOC}${qs({ ...t.p, fl: q.fl, rows: CANDIDATES })}`);
    if (!page.docs.length) continue;
    const doc = pickExact(page.docs, suffix, !!q.parsed.loose);
    if (doc) return { doc, url: page.url, approx: false };
    return yield* inputError(`"${q.input}" matches several addresses (${page.numFound} in all)`, `Add the place or the letter/toevoeging: ${candidates(page.docs).join("; ")}`);
  }
  return undefined;
});

/** The asked number without its letter/toevoeging exists, the letter/toevoeging does not: say what does. */
const missingSuffix = Effect.fn("shared.pdok.missingSuffix")(function* (c: PdokCaller, a: Attempt, q: Asked): PdokFn<undefined> {
  const page = yield* getPage<AdresDoc>(c, `${LOC}${qs({ ...a.p, fl: q.fl, rows: CANDIDATES })}`);
  if (!page.docs.length) return undefined;
  const { letter, toevoeging } = q.parsed.suffix;
  const asked = `${q.parsed.nummer}${letter ?? ""}${toevoeging ? `-${toevoeging}` : ""}`;
  return yield* inputError(`address not found: ${q.input} (there is no ${asked}, only the number)`, `Existing: ${listed(page.docs, page.numFound)}`);
});

/** The asked number and suffix, whatever the street. */
function sameNumber(d: AdresDoc | undefined, x: AddressInput): d is AdresDoc {
  return !!d && String(d.huisnummer) === String(Number(x.nummer)) && sameSuffix(d, x.suffix, x.loose);
}

/** The same name or a near spelling of it ("Oudegrach" for "Oudegracht", "Dam" for "Damstraat"). */
function nearName(asked: string, name: string | undefined): boolean {
  return !!name && closest(asked, [name], { max: 1 }).length > 0;
}

/** The hit lies in the asked street and, when one was given, the asked place (woonplaats or gemeente). */
function sameStreetAndPlace(d: AdresDoc, x: AddressInput): boolean {
  if (x.straat && !nearName(x.straat, d.straatnaam)) return false;
  return !x.plaats || x.postcode !== undefined || nearName(x.plaats, d.woonplaatsnaam) || nearName(x.plaats, d.gemeentenaam);
}

/**
 * One adres doc for an address: "straat 12[A][-1], Plaats", "postcode 12[A]", or a BAG id (16 digits). Asks up to 10
 * docs of the exact query (the plain number first when no letter or toevoeging was asked); more than one without a
 * way to tell them apart is an input error that lists them. A letter or toevoeging that does not exist is an input
 * error that names the number without it. The free-text fallback answers (flagged approximate) only with a doc of
 * the same huisnummer and suffix, never another object. A place, street or postcode without a number is no address
 * (input error; `placeHint` says where a place goes instead). `fl` are the doc fields the caller needs; the
 * letter, toevoeging and adrestype fields are always asked.
 */
const findAddress = Effect.fn("shared.pdok.findAddress")(function* (c: PdokCaller, input: string, fl: string, placeHint: string): PdokFn<FoundAddress<AdresDoc>> {
  const s = input.trim();
  const flAll = `${ADRES_FL},${fl}`;
  if (BAG_ID.test(s)) return yield* addressById(c, s, flAll);
  if (!s) return yield* inputError("address is empty", ADDRESS_HINT);
  if (lacksLetters(s)) return yield* noLetters(input);
  const parsed = parseAddress(s);
  if (!parsed) return yield* inputError(noHuisnummerMessage(input), `${ADDRESS_HINT} ${placeHint}`.trim());
  const asked: Asked = { input, parsed, fl: flAll };
  let near: string | undefined;
  for (const a of addressAttempts(parsed)) {
    if (a.retry) {
      yield* missingSuffix(c, a, asked);
    } else if (a.approx) {
      const { docs, url } = yield* getPage<AdresDoc>(c, `${LOC}${qs({ ...a.p, fl: flAll, rows: 1 })}`);
      const hit = docs[0];
      // the same number in another street or place is another object: only offered
      if (sameNumber(hit, parsed)) {
        if (sameStreetAndPlace(hit, parsed)) return { doc: hit, url, approx: true };
        // offered only when it is the asked street (in another place): another street is no hint
        if (nearName(parsed.straat ?? "", hit.straatnaam)) near = hit.weergavenaam;
      }
    } else {
      const found = yield* exactDoc(c, a, asked);
      if (found) return found;
    }
  }
  return yield* inputError(notFoundMessage(input), near ? `${DID_YOU_MEAN}${near}? ${ADDRESS_HINT}` : ADDRESS_HINT);
});

/** See `findAddress`: the doc typed as the caller's own field list. */
export function findAddressDoc<D extends AdresDoc = AdresDoc>(c: PdokCaller, input: string, fl: string, placeHint = ""): Pdok<FoundAddress<D>> {
  return findAddress(c, input, fl, placeHint) as Pdok<FoundAddress<D>>;
}

/** A street doc of the Locatieserver (`type:weg`). */
export interface StreetDoc extends PdokDoc {
  weergavenaam: string;
  straatnaam?: string;
  woonplaatsnaam?: string;
  gemeentenaam?: string;
  openbareruimte_id?: string;
  woonplaatscode?: string;
}

const STREET_FL = "weergavenaam,straatnaam,woonplaatsnaam,woonplaatscode,gemeentenaam,openbareruimte_id";
/** "Beek (gemeente Berg en Dal)": how the list of several places tells places of one name apart. */
const WITH_GEMEENTE = /^(.*?)\s*\(gemeente (.+)\)$/i;

/** The street and then a place, also when a common name of the place was typed: "Spui Den Haag". */
function isNameIn(asked: string, street: string, place: string | undefined): boolean {
  return !!place && aliasPhrases(`${street} ${nameKey(place)}`) === aliasPhrases(asked);
}

/** Without a place, the name may be followed by the woonplaats or gemeente: "Coolsingel Rotterdam". */
function isAskedStreet(d: StreetDoc, asked: string, placed: boolean): boolean {
  const name = nameKey(d.straatnaam ?? "");
  if (name === asked) return true;
  return !placed && [d.woonplaatsnaam, d.gemeentenaam].some((place) => isNameIn(asked, name, place));
}

/** The asked place is the woonplaats of the doc, not only its gemeente. */
function inWoonplaats(d: StreetDoc, asked: string, plaats: string | undefined): boolean {
  if (plaats === undefined) return isNameIn(asked, nameKey(d.straatnaam ?? ""), d.woonplaatsnaam);
  return nameKey(d.woonplaatsnaam ?? "") === nameKey(placeAlias(plaats) ?? plaats);
}

/** One line for each woonplaats, by its code: names are not unique. */
function severalPlaces(docs: readonly StreetDoc[]): string[] {
  const places = new Map(docs.map((d) => [d.woonplaatscode ?? d.woonplaatsnaam, `${d.straatnaam}, ${d.woonplaatsnaam}${d.gemeentenaam ? ` (gemeente ${d.gemeentenaam})` : ""}`]));
  return [...places.values()];
}

/**
 * The street with exactly this name (after `nameKey`) in the place, which is a woonplaats or a gemeente; undefined when
 * the Locatieserver has none. A woonplaats of that name goes before the other places that were found, which are in
 * `others`. Several woonplaatsen left over are an input error that lists them, each as a place that this function
 * accepts.
 */
export const findStreetDoc = Effect.fn("shared.pdok.findStreetDoc")(function* (c: PdokCaller, street: string, plaats: string | undefined): PdokFn<{ doc: StreetDoc; url: string; others: string[] } | undefined> {
  const [, woonplaats = plaats, gemeente] = plaats?.match(WITH_GEMEENTE) ?? [];
  const q = woonplaats ? `${street} ${woonplaats}` : street;
  const page = yield* getPage<StreetDoc>(c, `${LOC}${qs({ q: quote(q), fq: `type:weg${inPlaatsFq(woonplaats)}`, fl: STREET_FL, rows: CANDIDATES })}`);
  const asked = nameKey(street);
  const named = page.docs.filter((d) => d.openbareruimte_id && isAskedStreet(d, asked, woonplaats !== undefined) && (!gemeente || nameKey(d.gemeentenaam ?? "") === nameKey(gemeente)));
  const own = named.filter((d) => inWoonplaats(d, asked, woonplaats));
  const docs = own.length ? own : named;
  const places = severalPlaces(docs);
  if (places.length > 1) return yield* inputError(`"${q}" is a street in several places`, `Add the place: ${places.join("; ")}`);
  const [doc] = docs;
  return doc ? { doc, url: page.url, others: severalPlaces(named.filter((d) => !docs.includes(d))) } : undefined;
});

/** A parcel doc as far as the link needs it; the caller's `fl` decides which more fields it carries. */
export interface ParcelDoc extends PdokDoc {
  identificatie?: string;
}

export interface LinkedParcels<A, D> {
  address: A;
  /** A fuzzy fallback matched the address, not the exact street + number. */
  approx: boolean;
  /** The linked parcels the Locatieserver has, in the address's order (main parcel first), at most `max`. */
  parcels: D[];
  /** How many parcel ids the address links, asked or not. */
  linked: number;
  /** Ids that were asked and not returned. */
  missing: number;
  bron: string[];
}

/** The address of `input` and the parcels its doc links (`gekoppeld_perceel`): one request each. */
export const linkedParcels = Effect.fn("shared.pdok.linkedParcels")(function* <A extends AdresDoc, D extends ParcelDoc>(
  c: PdokCaller,
  input: string,
  o: { fl: string; addressFields?: readonly string[]; max: number; placeHint: string },
): PdokFn<LinkedParcels<A, D>> {
  const fields = ["gekoppeld_perceel", ...(o.addressFields ?? [])].join(",");
  const { doc, url, approx } = yield* findAddressDoc<A>(c, input, fields, o.placeHint);
  const ids = ((doc.gekoppeld_perceel ?? []) as string[]).filter(Boolean);
  const found = { address: doc, approx, linked: ids.length };
  if (!ids.length) return { ...found, parcels: [], missing: 0, bron: [url] };
  const shown = ids.slice(0, o.max);
  const list = shown.map((i) => `"${quote(i)}"`).join(" OR ");
  const page = yield* searchFree<D>(c, { q: "*:*", fq: `type:perceel AND identificatie:(${list})`, fl: o.fl, rows: o.max });
  const order = new Map(shown.map((id, i) => [id, i]));
  const parcels = [...page.docs].sort((x, y) => (order.get(x.identificatie ?? "") ?? 0) - (order.get(y.identificatie ?? "") ?? 0));
  return { ...found, parcels, missing: shown.length - parcels.length, bron: [url, page.url] };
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
  const j = yield* up.json<Answer<AreaDoc>>({ source: c.source, url: u, breakerKey: c.breakerKey, cache: { key: `pdok-area:${u}`, ttlSeconds: LOC_TTL, valid: (v) => holds(v?.response, DOCS) } });
  return (yield* holding(j?.response, DOCS, u, c.source)).docs;
});

/** The display name without its type word and its ", gemeente, provincie" tail, folded: "Gemeente Súdwest-Fryslân" → "sudwest-fryslan". */
function bareName(d: AreaDoc): string {
  return norm((d.weergavenaam.split(",")[0] ?? "").replace(TYPE_WORD, ""));
}

/** Rank key of a doc for query words (lower first): misses a word, not the exact name, type, server order. */
function rankKey(d: AreaDoc, words: readonly string[], q: string, i: number): number[] {
  const name = nameKey(d.weergavenaam);
  const misses = words.some((w) => !name.includes(w)) ? 1 : 0;
  return [misses, nameKey(bareName(d)) === q ? 0 : 1, TYPE_RANK[d.type ?? ""] ?? 5, i];
}

function compareKeys(a: number[], b: number[]): number {
  for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) return (a[k] as number) - (b[k] as number);
  return 0;
}

/** The docs, most likely meant first (at most AREA_ROWS docs, a few words: the inner loops are tiny). */
function rankAreas(docs: readonly AreaDoc[], name: string): AreaDoc[] {
  // folded like the names: "Fryslan" must equal "Fryslân"
  const q = nameKey(name);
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
