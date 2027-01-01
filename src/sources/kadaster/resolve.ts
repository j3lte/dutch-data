/**
 * What the input names: an object, a pand or a street in the BAG. An address goes to PDOK first (no key, fuzzy); the
 * BAG itself is asked for what PDOK does not know, such as a withdrawn address or an old street name.
 */
import { Effect } from "effect";
import { inputError, type ToolInputError } from "../../core/errors.ts";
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
import { addressesBy, objectsOfAddress, SOURCE, streetsNamed, type AddressSearch, type KadasterError, type KadasterServices } from "./client.ts";
import { houseNumber, type AddressHit, type ObjectHit, type ObjectType, type StreetHit } from "./model.ts";
import * as notes from "./notes.ts";

/** PDOK counts against its own cutoff: a stop of the one API does not stop the other. */
const PDOK: PdokCaller = { source: SOURCE, breakerKey: "kadaster-pdok" };
const ADDRESS_FL = "postcode,nummeraanduiding_id,adresseerbaarobject_id";
/** A day on which an old street name is found, measured; 2012 is before the woonplaats ids of today. */
const OLD_DAY = "2015-01-01";
const BAG_ID = /^\d{16}$/;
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
  notities: string[];
}

export type Target = ObjectTarget | OtherTarget<"pand"> | OtherTarget<"openbareruimte">;

type Resolve<A> = Effect.fn.Return<A, KadasterError, KadasterServices>;

/** The days to try in a search, one after the other: the asked day, now, and one on which old names were valid. */
export function daysToTry(datum: string | undefined): (string | undefined)[] {
  return [...new Set([datum, undefined, OLD_DAY])];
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
    const notities = objecten.length > 1 ? [notes.moreObjects(objecten.length)] : [];
    return { soort: found.soort, id: found.id, gevraagd: { nummeraanduiding }, notities };
  }
  return undefined;
});

function searchOf(parsed: AddressInput): AddressSearch | undefined {
  if (parsed.postcode) return { postcode: parsed.postcode };
  return parsed.plaats && parsed.straat ? { woonplaats: parsed.plaats, straat: parsed.straat } : undefined;
}

function matching(hits: readonly AddressHit[], parsed: AddressInput): AddressHit[] {
  return hits.filter((h) => sameSuffix({ huisletter: h.huisletter, huisnummertoevoeging: h.toevoeging }, parsed.suffix, parsed.loose));
}

/** The address in the BAG itself, which also knows a withdrawn one and, on a day, an old street name. */
const fromBag = Effect.fn("kadaster.fromBag")(function* (parsed: AddressInput, datum: string | undefined): Resolve<ObjectTarget | undefined> {
  const zoek = searchOf(parsed);
  if (!zoek) return undefined;
  const huisnummer = Number(parsed.nummer);
  for (const day of daysToTry(datum)) {
    const hit = preferred(matching((yield* addressesBy(zoek, huisnummer, day)).adressen, parsed));
    if (!hit) continue;
    const found = yield* objectAt(hit.id, [undefined, day]);
    if (!found) return undefined;
    const gevraagd = { nummeraanduiding: hit.id, zoek: hit.postcode ? { postcode: hit.postcode } : zoek, huisnummer, nummer: houseNumber(hit.huisnummer, hit.huisletter, hit.toevoeging) };
    return { ...found, gevraagd, notities: [...found.notities, notes.FROM_BAG] };
  }
  return undefined;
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

function withOldName(e: ToolInputError) {
  return inputError(e.message, `${e.hint ?? ""} ${OLD_NAME}`.trim());
}

/** "Plein 1944, Nijmegen": what reads as a house number can be the end of a street name. */
const numberedStreet = Effect.fn("kadaster.numberedStreet")(function* (input: string): Resolve<Target | undefined> {
  const { q, plaats } = splitPlace(input);
  const street = yield* findStreetDoc(PDOK, q, plaats);
  const id = street?.doc.openbareruimte_id;
  return id ? { soort: "openbareruimte", id, notities: [] } : undefined;
});

const byAddress = Effect.fn("kadaster.byAddress")(function* (input: string, parsed: AddressInput, datum: string | undefined): Resolve<Target> {
  const found = yield* findAddressDoc<AddressDoc>(PDOK, input, ADDRESS_FL).pipe(
    Effect.catchTag("ToolInputError", (e) => (e.message.startsWith(NOT_FOUND) ? Effect.succeed({ miss: e }) : Effect.fail(e))),
  );
  if ("doc" in found && !found.approx) return yield* fromDoc(found.doc, false);
  // an approximate hit may be another street: the exact name in the BAG goes first
  const bag = yield* fromBag(parsed, datum);
  if (bag) return bag;
  if ("doc" in found) return yield* fromDoc(found.doc, true);
  return (yield* numberedStreet(input)) ?? (yield* withOldName(found.miss));
});

/** A street by its old or present name in the BAG; only with a place. */
const oldStreet = Effect.fn("kadaster.oldStreet")(function* (naam: string, plaats: string, datum: string | undefined): Resolve<StreetHit | undefined> {
  for (const day of daysToTry(datum)) {
    const hit = preferred((yield* streetsNamed(plaats, naam, day)).straten);
    if (hit) return hit;
  }
  return undefined;
});

const byStreet = Effect.fn("kadaster.byStreet")(function* (input: string, datum: string | undefined): Resolve<Target> {
  const { q, plaats } = splitPlace(input);
  const street = yield* findStreetDoc(PDOK, q, plaats);
  const id = street?.doc.openbareruimte_id ?? (plaats ? (yield* oldStreet(q, plaats, datum))?.id : undefined);
  if (id) return { soort: "openbareruimte", id, notities: [] };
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

export const resolveInput = Effect.fn("kadaster.resolve")(function* (input: string, datum: string | undefined): Resolve<Target> {
  const s = input.trim();
  if (BAG_ID.test(s)) return yield* byId(s, datum);
  if (lacksLetters(s)) return yield* noLetters(input);
  const parsed = parseAddress(s);
  if (parsed) return yield* byAddress(s, parsed, datum);
  if (POSTCODE_ONLY.test(splitPlace(s).q)) return yield* inputError(`"${input}" is a postcode without a house number`, "Add the number: '3511AB 99'.");
  return yield* byStreet(s, datum);
});
