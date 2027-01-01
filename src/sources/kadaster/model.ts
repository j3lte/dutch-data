/**
 * The replies of the BAG API, reduced to the facts an answer uses. The reduced form is what is cached: no geometry but
 * the one of the newest version of a pand, no links, no registration fields but the day.
 */
import { polygonsOf, type Geometry, type Position } from "../../lib/geo.ts";
import { round } from "../../lib/numbers.ts";

export type ObjectType = "verblijfsobject" | "ligplaats" | "standplaats";

export interface ObjectFacts {
  status: string;
  oppervlakteM2: number | null;
  gebruiksdoelen: string[];
  panden: string[];
  /** The nummeraanduiding of the main address. */
  hoofdadres: string;
}

export interface PandFacts {
  status: string;
  bouwjaar: number | null;
}

export interface AddressFacts {
  status: string;
  postcode: string | null;
  /** House number with its letter and toevoeging: "28A", "12-bis". */
  nummer: string;
  straatId: string;
}

export interface StreetFacts {
  status: string;
  naam: string;
}

/** What a version can differ in without a fact of the answer changing. */
export type Deel = "document" | "geometrie" | "woonplaats" | "nevenadres";

export interface Versie<F> {
  facts: F;
  /** First day it counts. */
  begin: string;
  /** The first day it no longer counts; null while open. */
  eind: string | null;
  versie: number;
  document: string;
  /** The day it was registered; "" when not said. */
  geregistreerd: string;
  /** The characteristics the municipality doubts. */
  inOnderzoek: string[];
  /** What differs from the version before that counted for a day, facts of the answer aside. */
  anders: Deel[];
}

export interface Historie<F> {
  id: string;
  /** Sorted by begin, then versie. */
  versies: Versie<F>[];
}

export interface PandHistorie extends Historie<PandFacts> {
  /** RD metres, 2 decimals, of the newest version. */
  geometrie: Geometry | null;
}

/** An object as a search returns it: one version, with its main address when the request asked for it. */
export interface ObjectHit {
  id: string;
  soort: ObjectType;
  facts: ObjectFacts;
  begin: string;
  eind: string | null;
  versie: number;
  document: string;
  /** "1234AB 28A"; null when the reply has no address. */
  adres: string | null;
}

export interface AddressHit {
  id: string;
  status: string;
  postcode: string | null;
  huisnummer: number;
  huisletter: string;
  toevoeging: string;
  straatId: string;
  begin: string;
  eind: string | null;
}

export interface StreetHit {
  id: string;
  naam: string;
  status: string;
  woonplaatsId: string;
  begin: string;
  eind: string | null;
}

export interface PandHit {
  id: string;
  status: string;
  bouwjaar: number | null;
  /** The day its state began. */
  sinds: string;
  geometrie: Geometry | null;
}

interface RawVoorkomen {
  versie: number;
  beginGeldigheid: string;
  eindGeldigheid?: string;
  tijdstipRegistratie?: string;
}

/** The fields of the five object types that are read. */
interface RawObject {
  identificatie?: string;
  status: string;
  documentnummer?: string;
  voorkomen: RawVoorkomen;
  geometrie?: unknown;
  oppervlakte?: number;
  gebruiksdoelen?: string[];
  maaktDeelUitVan?: string[];
  heeftAlsHoofdAdres?: string;
  heeftAlsNevenAdres?: string[];
  oorspronkelijkBouwjaar?: string;
  huisnummer?: number;
  huisletter?: string;
  huisnummertoevoeging?: string;
  postcode?: string;
  ligtAan?: string;
  ligtIn?: string;
  naam?: string;
}

interface RawResearch {
  kenmerk: string;
  inOnderzoek: string;
  historie?: { eindGeldigheid?: string };
}

/** One object in a reply: the object under the name of its type, beside it what is in research. */
type RawItem = Record<string, unknown> & { inonderzoek?: RawResearch[]; _embedded?: { heeftAlsHoofdAdres?: { nummeraanduiding?: RawObject } } };

export interface RawReply {
  _embedded?: Record<string, RawItem[]>;
  _links?: { next?: unknown };
}

const OBJECT_TYPES: readonly ObjectType[] = ["verblijfsobject", "ligplaats", "standplaats"];

const NO_AREA = 999999;
const NO_YEAR = 1005;

function itemsOf(raw: unknown, key: string): RawItem[] {
  return (raw as RawReply)._embedded?.[key] ?? [];
}

function objectIn(item: RawItem, key: string): RawObject {
  return item[key] as RawObject;
}

export function addressText(postcode: string | null, nummer: string): string {
  return postcode ? `${postcode} ${nummer}` : nummer;
}

/** House number with its letter and toevoeging: "28A", "12-bis". */
export function houseNumber(huisnummer: number | undefined, huisletter: string | undefined, toevoeging: string | undefined): string {
  return `${huisnummer ?? ""}${huisletter ?? ""}${toevoeging ? `-${toevoeging}` : ""}`;
}

function numberText(o: RawObject): string {
  return houseNumber(o.huisnummer, o.huisletter, o.huisnummertoevoeging);
}

function yearOf(text: string | undefined): number | null {
  const year = Number(text);
  return Number.isInteger(year) && year !== NO_YEAR && year > 0 ? year : null;
}

function objectFacts(o: RawObject): ObjectFacts {
  return {
    status: o.status,
    oppervlakteM2: o.oppervlakte === undefined || o.oppervlakte === NO_AREA ? null : o.oppervlakte,
    gebruiksdoelen: [...(o.gebruiksdoelen ?? [])].sort(),
    panden: [...(o.maaktDeelUitVan ?? [])].sort(),
    hoofdadres: o.heeftAlsHoofdAdres ?? "",
  };
}

function pandFacts(o: RawObject): PandFacts {
  return { status: o.status, bouwjaar: yearOf(o.oorspronkelijkBouwjaar) };
}

function addressFacts(o: RawObject): AddressFacts {
  return { status: o.status, postcode: o.postcode ?? null, nummer: numberText(o), straatId: o.ligtAan ?? "" };
}

function streetFacts(o: RawObject): StreetFacts {
  return { status: o.status, naam: o.naam ?? "" };
}

function researched(item: RawItem): string[] {
  return (item.inonderzoek ?? []).filter((r) => r.inOnderzoek === "J" && !r.historie?.eindGeldigheid).map((r) => r.kenmerk);
}

const ADMIN: Readonly<Record<Deel, (o: RawObject) => string>> = {
  document: (o) => o.documentnummer ?? "",
  geometrie: (o) => JSON.stringify(o.geometrie ?? null),
  woonplaats: (o) => o.ligtIn ?? "",
  nevenadres: (o) => [...(o.heeftAlsNevenAdres ?? [])].sort().join(","),
};

function differs(a: RawObject, b: RawObject): Deel[] {
  return (Object.keys(ADMIN) as Deel[]).filter((deel) => ADMIN[deel](a) !== ADMIN[deel](b));
}

function byOrder(a: RawObject, b: RawObject): number {
  return a.voorkomen.beginGeldigheid.localeCompare(b.voorkomen.beginGeldigheid) || a.voorkomen.versie - b.voorkomen.versie;
}

function versionOf<F>(o: RawObject, item: RawItem, facts: F, anders: Deel[]): Versie<F> {
  const v = o.voorkomen;
  return {
    facts,
    begin: v.beginGeldigheid,
    eind: v.eindGeldigheid ?? null,
    versie: v.versie,
    document: o.documentnummer ?? "",
    geregistreerd: v.tijdstipRegistratie?.slice(0, 10) ?? "",
    inOnderzoek: researched(item),
    anders,
  };
}

/** The versions of an lvc reply in order, each compared with the last one before it that counted for a day. */
function versions<F>(raw: unknown, key: string, facts: (o: RawObject) => F): Versie<F>[] {
  const items = itemsOf(raw, "voorkomens").map((item) => ({ item, o: objectIn(item, key) }));
  items.sort((a, b) => byOrder(a.o, b.o));
  let counted: RawObject | undefined;
  return items.map(({ item, o }) => {
    const version = versionOf(o, item, facts(o), counted ? differs(counted, o) : []);
    if (version.eind === null || version.eind > version.begin) counted = o;
    return version;
  });
}

function flat(position: Position): Position {
  return [round(position[0] ?? 0, 2), round(position[1] ?? 0, 2)];
}

/** A (Multi)Polygon without heights, in centimetres. */
function shapeOf(geometry: unknown): Geometry | null {
  const polygons = geometry ? polygonsOf(geometry as Geometry).map((rings) => rings.map((ring) => ring.map(flat))) : [];
  const [first] = polygons;
  if (!first) return null;
  return polygons.length === 1 ? { type: "Polygon", coordinates: first } : { type: "MultiPolygon", coordinates: polygons };
}

export function objectHistory(type: ObjectType, id: string, raw: unknown): Historie<ObjectFacts> {
  return { id, versies: versions(raw, type, objectFacts) };
}

export function pandHistory(id: string, raw: unknown): PandHistorie {
  const newest = itemsOf(raw, "voorkomens")
    .map((item) => objectIn(item, "pand"))
    .sort(byOrder)
    .at(-1);
  return { id, versies: versions(raw, "pand", pandFacts), geometrie: shapeOf(newest?.geometrie) };
}

export function addressHistory(id: string, raw: unknown): Historie<AddressFacts> {
  return { id, versies: versions(raw, "nummeraanduiding", addressFacts) };
}

export function streetHistory(id: string, raw: unknown): Historie<StreetFacts> {
  return { id, versies: versions(raw, "openbareRuimte", streetFacts) };
}

function hasMore(raw: unknown): boolean {
  return (raw as RawReply)._links?.next !== undefined;
}

function hitOf(soort: ObjectType, o: RawObject, address: RawObject | undefined): ObjectHit {
  const v = o.voorkomen;
  return {
    id: o.identificatie ?? "",
    soort,
    facts: objectFacts(o),
    begin: v.beginGeldigheid,
    eind: v.eindGeldigheid ?? null,
    versie: v.versie,
    document: o.documentnummer ?? "",
    adres: address ? addressText(address.postcode ?? null, numberText(address)) : null,
  };
}

/** The verblijfsobjecten of a pand. `meer`: there is a next page. */
export function objectsInPand(raw: unknown): { objecten: ObjectHit[]; meer: boolean } {
  const objecten = itemsOf(raw, "verblijfsobjecten").map((item) => hitOf("verblijfsobject", objectIn(item, "verblijfsobject"), item._embedded?.heeftAlsHoofdAdres?.nummeraanduiding));
  return { objecten, meer: hasMore(raw) };
}

/** The objects at an address. Here each entry wraps the usual item once more, under its type. */
export function objectsAtAddress(raw: unknown): { objecten: ObjectHit[] } {
  const objecten = itemsOf(raw, "adresseerbareObjecten").flatMap((entry) =>
    OBJECT_TYPES.flatMap((type) => {
      const item = entry[type] as RawItem | undefined;
      return item ? [hitOf(type, objectIn(item, type), undefined)] : [];
    }),
  );
  return { objecten };
}

function addressHit(o: RawObject): AddressHit {
  return {
    id: o.identificatie ?? "",
    status: o.status,
    postcode: o.postcode ?? null,
    huisnummer: o.huisnummer ?? 0,
    huisletter: o.huisletter ?? "",
    toevoeging: o.huisnummertoevoeging ?? "",
    straatId: o.ligtAan ?? "",
    begin: o.voorkomen.beginGeldigheid,
    eind: o.voorkomen.eindGeldigheid ?? null,
  };
}

export function addressHits(raw: unknown): { adressen: AddressHit[]; meer: boolean } {
  return { adressen: itemsOf(raw, "nummeraanduidingen").map((item) => addressHit(objectIn(item, "nummeraanduiding"))), meer: hasMore(raw) };
}

function streetHit(o: RawObject): StreetHit {
  return { id: o.identificatie ?? "", naam: o.naam ?? "", status: o.status, woonplaatsId: o.ligtIn ?? "", begin: o.voorkomen.beginGeldigheid, eind: o.voorkomen.eindGeldigheid ?? null };
}

export function streetHits(raw: unknown): { straten: StreetHit[]; meer: boolean } {
  return { straten: itemsOf(raw, "openbareruimten").map((item) => streetHit(objectIn(item, "openbareRuimte"))), meer: hasMore(raw) };
}

function pandHit(o: RawObject): PandHit {
  return { id: o.identificatie ?? "", status: o.status, bouwjaar: yearOf(o.oorspronkelijkBouwjaar), sinds: o.voorkomen.beginGeldigheid, geometrie: shapeOf(o.geometrie) };
}

export function pandHits(raw: unknown): { panden: PandHit[]; meer: boolean } {
  return { panden: itemsOf(raw, "panden").map((item) => pandHit(objectIn(item, "pand"))), meer: hasMore(raw) };
}
