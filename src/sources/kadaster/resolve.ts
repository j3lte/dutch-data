/**
 * What the input names: an object, a pand or a street in the BAG. An address goes to PDOK first (no key, fuzzy); the
 * BAG itself is asked for what PDOK does not know, such as a withdrawn address or an old street name.
 */
import { Effect } from "effect";
import { inputError, SourceUnavailable, ToolInputError, UpstreamError } from "../../core/errors.ts";
import { norm, placeAlias } from "../../lib/text.ts";
import {
  findAddressDoc,
  findStreetDoc,
  lacksLetters,
  noLetters,
  parseAddress,
  POSTCODE_ONLY,
  sameSuffix,
  splitPlace,
  type AddressInput,
  type AdresDoc,
  type PdokCaller,
} from "../shared/pdok.ts";
import { ALIVE } from "./changes.ts";
import { addressesBy, getStreet, objectsOfAddress, SOURCE, streetsNamed, type AddressSearch, type KadasterError, type KadasterServices } from "./client.ts";
import { houseNumber, type AddressHit, type ObjectHit, type ObjectType, type StreetHit } from "./model.ts";
import * as notes from "./notes.ts";

/** PDOK counts against its own cutoff: a stop of the one API does not stop the other. */
const PDOK: PdokCaller = { source: SOURCE, breakerKey: "kadaster-pdok" };
const ADDRESS_FL = "postcode,nummeraanduiding_id,adresseerbaarobject_id";
/** A day on which an old street name is found, measured; 2012 is before the woonplaats ids of today. */
const OLD_DAY = "2015-01-01";
const BAG_ID = /^\d{16}$/;
const DIGITS = /^\d+$/;
/** A postcode among the words of a place. */
const POSTCODE_IN = /(?<![^\s,])([1-9]\d{3})\s?([a-z]{2})(?![^\s,])/i;
const LOOSE_COMMAS = /^[\s,]+|(?<![\s,])[\s,]+$/g;
/**
 * A number at one postcode is in one street as a rule, and a renamed street keeps its id: three covers a renumbering or
 * two, and a full page cannot cost a hundred histories.
 */
const MAX_NAMED_STREETS = 3;
const OBJECT_CODES: Readonly<Record<string, ObjectType>> = { "01": "verblijfsobject", "02": "ligplaats", "03": "standplaats" };
const NOT_FOUND = "address not found: ";
const OLD_NAME = "An old street name needs a datum on which it was valid.";
const ID_TYPES = "A BAG id here is of a verblijfsobject (01), ligplaats (02), standplaats (03), pand (10), nummeraanduiding (20) or street (30), in digits 5 and 6.";

/** The address that was asked: its nummeraanduiding, and how to search it on another day. */
export interface Gevraagd {
  nummeraanduiding: string;
  zoek?: AddressSearch;
  huisnummer?: number;
  /** "28A", as the BAG writes it. */
  nummer?: string;
}

export interface ObjectTarget {
  soort: ObjectType;
  id: string;
  /** The address as PDOK writes it. */
  naam?: string;
  gevraagd?: Gevraagd;
  benadering?: true;
  notities: string[];
}

export interface OtherTarget<S extends "pand" | "openbareruimte" = "pand" | "openbareruimte"> {
  soort: S;
  id: string;
  /** A street as PDOK writes it, with its place. */
  naam?: string;
  notities: string[];
}

export type Target = ObjectTarget | OtherTarget<"pand"> | OtherTarget<"openbareruimte">;

type Resolve<A> = Effect.fn.Return<A, KadasterError, KadasterServices>;

/** The days to try in a search, one after the other: the asked day, now, and one on which old names were valid. */
export function daysToTry(datum: string | undefined): (string | undefined)[] {
  return [...new Set([datum, undefined, OLD_DAY])];
}

/** The place as the BAG writes it: "Den Haag" is 's-Gravenhage there. */
function bagPlace(plaats: string): string {
  const alias = placeAlias(plaats);
  return alias ? alias.replace(/^('s-)?(\p{L})/u, (_, s: string | undefined, letter: string) => `${s ?? ""}${letter.toUpperCase()}`) : plaats;
}

/** An issued name before a withdrawn one, then the most recent. */
function preferred<H extends { status: string; begin: string }>(hits: readonly H[]): H | undefined {
  const rank = (h: H) => (h.status === "Naamgeving uitgegeven" ? 0 : 1);
  return [...hits].sort((a, b) => rank(a) - rank(b) || b.begin.localeCompare(a.begin))[0];
}

/** The one in use among the objects of an address, else a planned one, else the first. */
export function pickObject(objecten: readonly ObjectHit[]): ObjectHit | undefined {
  return objecten.find((o) => ALIVE.has(o.facts.status)) ?? objecten.find((o) => o.facts.status === "Verblijfsobject gevormd") ?? objecten[0];
}

/** The objects of a nummeraanduiding, on the first day that has one. */
const objectAt = Effect.fn("kadaster.objectAt")(function* (nummeraanduiding: string, days: readonly (string | undefined)[]): Resolve<ObjectTarget | undefined> {
  for (const day of new Set(days)) {
    const { objecten } = yield* objectsOfAddress(nummeraanduiding, day);
    const found = pickObject(objecten);
    if (!found) continue;
    const others = objecten.filter((o) => o.id !== found.id).map((o) => o.id);
    const notities = others.length ? [notes.moreObjects(found.id, found.facts.status, others)] : [];
    return { soort: found.soort, id: found.id, gevraagd: { nummeraanduiding }, notities };
  }
  return undefined;
});

interface BagSearch {
  zoek: AddressSearch;
  days: (string | undefined)[];
  /** A hit counts only when its street ever had this name. */
  street?: string;
}

/** The parser leaves a postcode that follows the number in the place: it is no woonplaats. */
function splitPostcode(plaats: string | undefined): { postcode?: string; plaats?: string } {
  const found = plaats?.match(POSTCODE_IN);
  if (!plaats || !found) return plaats ? { plaats } : {};
  const rest = plaats.replace(found[0], "").replace(LOOSE_COMMAS, "");
  return { postcode: `${found[1]}${found[2]?.toUpperCase()}`, ...(rest ? { plaats: rest } : {}) };
}

/** The postcode finds a withdrawn address on any day; an old street name needs the day on which it was valid. */
function searchesOf(parsed: AddressInput, datum: string | undefined): BagSearch[] {
  const { straat } = parsed;
  const after = splitPostcode(parsed.plaats);
  const postcode = parsed.postcode ?? after.postcode;
  const out: BagSearch[] = [];
  if (postcode) out.push({ zoek: { postcode }, days: [...new Set([datum, undefined])], ...(straat ? { street: straat } : {}) });
  if (after.plaats && straat) out.push({ zoek: { woonplaats: bagPlace(after.plaats), straat }, days: daysToTry(datum) });
  return out;
}

function matching(hits: readonly AddressHit[], parsed: AddressInput): AddressHit[] {
  return hits.filter((h) => sameSuffix({ huisletter: h.huisletter, huisnummertoevoeging: h.toevoeging }, parsed.suffix, parsed.loose));
}

const hadName = Effect.fn("kadaster.hadName")(function* (straatId: string, name: string): Resolve<boolean> {
  const { versies } = yield* getStreet(straatId);
  return versies.some((v) => norm(v.facts.naam) === norm(name));
});

/** The hits whose street ever had this name, a withdrawn one too: the choice between them comes after. */
const inStreet = Effect.fn("kadaster.inStreet")(function* (hits: readonly AddressHit[], name: string): Resolve<AddressHit[]> {
  const ids = [...new Set(hits.map((h) => h.straatId))].slice(0, MAX_NAMED_STREETS);
  const had = yield* Effect.forEach(ids, (id) => hadName(id, name), { concurrency: MAX_NAMED_STREETS });
  const named = new Set(ids.filter((_, i) => had[i]));
  return hits.filter((h) => named.has(h.straatId));
});

/** What is at the searched postcode in place of the typed street. */
const elsewhereNote = Effect.fn("kadaster.elsewhere")(function* (hits: readonly AddressHit[], postcode: string): Resolve<string | undefined> {
  const hit = preferred(hits);
  if (!hit) return undefined;
  const name = (yield* getStreet(hit.straatId)).versies.at(-1)?.facts.naam;
  return name ? notes.atPostcode(name, houseNumber(hit.huisnummer, hit.huisletter, hit.toevoeging), postcode) : undefined;
});

function bagTarget(found: ObjectTarget, hit: AddressHit, searched: AddressSearch): ObjectTarget {
  const zoek = hit.postcode ? { postcode: hit.postcode } : searched;
  const gevraagd = { nummeraanduiding: hit.id, zoek, huisnummer: hit.huisnummer, nummer: houseNumber(hit.huisnummer, hit.huisletter, hit.toevoeging) };
  return { ...found, gevraagd };
}

interface FromBag {
  target?: ObjectTarget;
  /** A search had more hits than one page, and none on it was the asked one. */
  teVeel: boolean;
  /** Another street has the number at the typed postcode. */
  elsewhere?: string;
}

interface Searched {
  target?: ObjectTarget;
  teVeel: boolean;
  /** Hits of the number and letter that are in another street than the typed one. */
  other: AddressHit[];
}

const searchDay = Effect.fn("kadaster.searchDay")(function* ({ zoek, street }: BagSearch, parsed: AddressInput, day: string | undefined): Resolve<Searched> {
  const { adressen, meer } = yield* addressesBy(zoek, Number(parsed.nummer), day);
  const hits = matching(adressen, parsed);
  const named = street ? yield* inStreet(hits, street) : hits;
  const hit = preferred(named);
  if (!hit) return { teVeel: meer, other: hits };
  const found = yield* objectAt(hit.id, [undefined, day]);
  return { ...(found ? { target: bagTarget(found, hit, zoek) } : {}), teVeel: false, other: [] };
});

/** The address in the BAG itself, which also knows a withdrawn one and, on a day, an old street name. */
const fromBag = Effect.fn("kadaster.fromBag")(function* (parsed: AddressInput, datum: string | undefined): Resolve<FromBag> {
  let teVeel = false;
  let elsewhere: string | undefined;
  for (const search of searchesOf(parsed, datum)) {
    for (const day of search.days) {
      const got = yield* searchDay(search, parsed, day);
      if (got.target) return { target: got.target, teVeel };
      teVeel ||= got.teVeel;
      if ("postcode" in search.zoek) elsewhere ??= yield* elsewhereNote(got.other, search.zoek.postcode);
    }
  }
  return { teVeel, ...(elsewhere ? { elsewhere } : {}) };
});

interface AddressDoc extends AdresDoc {
  postcode?: string;
  nummeraanduiding_id?: string;
  adresseerbaarobject_id?: string;
}

function gevraagdOf(doc: AddressDoc): Gevraagd | undefined {
  if (!doc.nummeraanduiding_id) return undefined;
  const street = doc.straatnaam && doc.woonplaatsnaam ? { woonplaats: doc.woonplaatsnaam, straat: doc.straatnaam } : undefined;
  const zoek = doc.postcode ? { postcode: doc.postcode } : street;
  return { nummeraanduiding: doc.nummeraanduiding_id, ...(zoek ? { zoek } : {}), huisnummer: Number(doc.huisnummer), nummer: houseNumber(doc.huisnummer, doc.huisletter, doc.huisnummertoevoeging) };
}

const fromDoc = Effect.fn("kadaster.fromDoc")(function* (doc: AddressDoc, approx: boolean): Resolve<ObjectTarget> {
  const id = doc.adresseerbaarobject_id;
  const soort = id ? OBJECT_CODES[id.slice(4, 6)] : undefined;
  if (!id || !soort) return yield* inputError(`PDOK has no BAG object for ${doc.weergavenaam}`, "The address is linked to no verblijfsobject, ligplaats or standplaats.");
  const gevraagd = gevraagdOf(doc);
  return { soort, id, naam: doc.weergavenaam, ...(gevraagd ? { gevraagd } : {}), ...(approx ? { benadering: true as const } : {}), notities: approx ? [notes.BENADERING] : [] };
});

function withHint(e: ToolInputError, elsewhere: string | undefined) {
  return inputError(e.message, [e.hint, OLD_NAME, elsewhere].filter(Boolean).join(" "));
}

type Down = UpstreamError | SourceUnavailable;

/** The failure of PDOK, which counts against its own cutoff, said as one of PDOK and not of the BAG. */
function ofPdok(e: Down): Down {
  if (e instanceof SourceUnavailable) return new SourceUnavailable({ source: `PDOK address search (${SOURCE})`, until: e.until });
  const { source, status, url, reason } = e;
  return new UpstreamError({ source, status, reason, message: `PDOK address search: ${e.message}`, ...(url === undefined ? {} : { url }) });
}

function isDown(e: unknown): e is Down {
  return e instanceof UpstreamError || e instanceof SourceUnavailable;
}

type Asked<A> = { got: A } | { down: Down };

/** A PDOK request whose failure is a value: the BAG itself can be searched then. */
function orDown<A, R>(request: Effect.Effect<A, ToolInputError | Down, R>): Effect.Effect<Asked<A>, ToolInputError, R> {
  return request.pipe(
    Effect.map((got): Asked<A> => ({ got })),
    Effect.catch((e) => (isDown(e) ? Effect.succeed<Asked<A>>({ down: ofPdok(e) }) : Effect.fail(e))),
  );
}

function withNote(target: ObjectTarget, note: string): ObjectTarget {
  return { ...target, notities: [...target.notities, note] };
}

type Street = Effect.Success<ReturnType<typeof findStreetDoc>>;

function streetTarget(found: Street): OtherTarget<"openbareruimte"> | undefined {
  const id = found?.doc.openbareruimte_id;
  if (!found || !id) return undefined;
  const naam = found.doc.weergavenaam;
  return { soort: "openbareruimte", id, naam, notities: found.others.length ? [notes.otherPlaces(naam, found.others)] : [] };
}

/** "Plein 1944, Nijmegen": what reads as a house number can be the end of a street name. */
const numberedStreet = Effect.fn("kadaster.numberedStreet")(function* (input: string): Resolve<Target | undefined> {
  const { q, plaats } = splitPlace(input);
  return streetTarget(yield* findStreetDoc(PDOK, q, plaats).pipe(Effect.mapError((e) => (isDown(e) ? ofPdok(e) : e))));
});

/** Only the error that says there is no such address is a miss; any other is the answer. */
function askAddress(input: string) {
  return findAddressDoc<AddressDoc>(PDOK, input, ADDRESS_FL).pipe(
    Effect.catchIf(
      (e) => e instanceof ToolInputError && e.message.startsWith(NOT_FOUND),
      (e) => Effect.succeed({ miss: e as ToolInputError }),
    ),
  );
}

function tooMany(input: string) {
  return inputError(`more than 100 addresses share the number of ${input}`, "Give the BAG id of the address or the object: the search reads the first 100.");
}

const byAddress = Effect.fn("kadaster.byAddress")(function* (input: string, parsed: AddressInput, datum: string | undefined): Resolve<Target> {
  const asked = yield* orDown(askAddress(input));
  const found = "got" in asked ? asked.got : undefined;
  if (found && "doc" in found && !found.approx) return yield* fromDoc(found.doc, false);
  // an approximate hit may be another street: the exact name in the BAG goes first
  const bag = yield* fromBag(parsed, datum);
  if (bag.target) return withNote(bag.target, found ? notes.FROM_BAG : notes.PDOK_DOWN);
  if ("down" in asked) return yield* asked.down;
  if ("doc" in asked.got) return yield* fromDoc(asked.got.doc, true);
  const street = yield* numberedStreet(input);
  if (street) return street;
  return yield* (bag.teVeel ? tooMany(input) : withHint(asked.got.miss, bag.elsewhere));
});

/** A street by its old or present name in the BAG; only with a place. */
const oldStreet = Effect.fn("kadaster.oldStreet")(function* (naam: string, plaats: string, datum: string | undefined): Resolve<OtherTarget<"openbareruimte"> | undefined> {
  for (const day of daysToTry(datum)) {
    const { straten } = yield* streetsNamed(bagPlace(plaats), naam, day);
    const hit = preferred(straten);
    if (!hit) continue;
    // two places of one name, or a name that was given twice
    const others = [...new Set(straten.map((s) => s.id))].filter((id) => id !== hit.id);
    return { soort: "openbareruimte", id: hit.id, notities: others.length ? [notes.sameName(hit.id, others)] : [] };
  }
  return undefined;
});

const byStreet = Effect.fn("kadaster.byStreet")(function* (input: string, datum: string | undefined): Resolve<Target> {
  const { q, plaats } = splitPlace(input);
  const asked = yield* orDown(findStreetDoc(PDOK, q, plaats));
  const known = "got" in asked ? streetTarget(asked.got) : undefined;
  if (known) return known;
  const woonplaats = splitPostcode(plaats).plaats;
  const old = woonplaats ? yield* oldStreet(q, woonplaats, datum) : undefined;
  if (old) return "down" in asked ? { ...old, notities: [...old.notities, notes.PDOK_DOWN] } : old;
  if ("down" in asked) return yield* asked.down;
  return yield* inputError(`no street found: ${input}`, `Give street and place ('Dam, Amsterdam'), or an address with its number. ${OLD_NAME} It also needs the place.`);
});

const byId = Effect.fn("kadaster.byId")(function* (id: string, datum: string | undefined): Resolve<Target> {
  const code = id.slice(4, 6);
  const soort = OBJECT_CODES[code];
  if (soort) return { soort, id, notities: [] };
  if (code === "10") return { soort: "pand", id, notities: [] };
  if (code === "30") return { soort: "openbareruimte", id, notities: [] };
  if (code !== "20") return yield* inputError(`${id} is not a BAG id this tool reads`, ID_TYPES);
  const found = yield* objectAt(id, [undefined, datum]);
  return found ?? (yield* inputError(`the BAG has no object at nummeraanduiding ${id}`, "Check the id, or give the address."));
});

function notAnId(digits: string) {
  const hint = digits.length === 15 ? "A leading zero may be lost: try with a 0 in front." : "Give all 16 digits, or an address.";
  return inputError(`a BAG id has 16 digits; this has ${digits.length}`, hint);
}

export const resolveInput = Effect.fn("kadaster.resolve")(function* (input: string, datum: string | undefined): Resolve<Target> {
  const s = input.trim();
  if (BAG_ID.test(s)) return yield* byId(s, datum);
  // four digits are left to the street search: they are most likely a postcode without its letters
  if (DIGITS.test(s) && s.length !== 4) return yield* notAnId(s);
  if (lacksLetters(s)) return yield* noLetters(input);
  const parsed = parseAddress(s);
  if (parsed) return yield* byAddress(s, parsed, datum);
  if (POSTCODE_ONLY.test(splitPlace(s).q)) return yield* inputError(`"${input}" is a postcode without a house number`, "Add the number: '3511AB 99'.");
  return yield* byStreet(s, datum);
});
