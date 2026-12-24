/**
 * The planobjecten of one old plan (Ruimtelijke plannen v4) at a place. For an address the API is asked three times:
 * what touches any point of the parcel (`any`), what contains all of them (`all`) and what contains the address point
 * (`atPoint`). A coordinate is asked once, and then there is no parcel to compare with.
 */
import { items } from "../../lib/items.ts";
import { str } from "./json.ts";

export type Op = "adres" | "heel perceel" | "deel van perceel";

export interface Bestemming {
  soort: string;
  naam: string;
  artikel?: string;
  op?: Op;
}

/** One maatvoering: its values belong together, such as the goot and bouwhoogte of one bouwvlak. */
export interface Maat {
  waarden: { naam: string; waarde: string }[];
  op?: Op;
}

export interface Aanduiding {
  soort: string;
  naam: string;
  artikel?: string;
  op?: Op;
}

export interface Zoning {
  bestemmingen: Bestemming[];
  bouwvlak?: { op?: Op };
  maten: Maat[];
  aanduidingen: Aanduiding[];
  /** The area of a plan without bestemmingen, such as a beheersverordening. */
  besluitvlakken: { naam: string; op?: Op }[];
  /** Nothing was returned, as for a plan that is only a PDF: not "no bestemming". */
  geenObjecten: boolean;
  geenBestemming: boolean;
  /** No bouwhoogte in the maatvoering at the address point, or anywhere for a coordinate: the rules can still limit it. */
  geenBouwhoogteOpPunt: boolean;
}

export interface ObjectReplies {
  any: unknown;
  /** For a parcel only, and both or neither: one without the other would mark objects as lying on a part of it. */
  perceel?: { all: NonNullable<unknown>; atPoint: NonNullable<unknown> };
}

interface RawObject {
  id?: string;
  type?: string;
  naam?: string;
  artikelnummer?: string;
  omvang?: unknown;
  _embedded?: { artikelen?: unknown };
}

const DESIGNATIONS: ReadonlyArray<readonly [key: string, soort: string]> = [
  ["functieaanduidingen", "functieaanduiding"],
  ["bouwaanduidingen", "bouwaanduiding"],
  ["gebiedsaanduidingen", "gebiedsaanduiding"],
  ["lettertekenaanduidingen", "lettertekenaanduiding"],
  ["figuren", "figuur"],
  ["besluitsubvlakken", "besluitsubvlak"],
  ["structuurvisiegebieden", "structuurvisiegebied"],
  ["structuurvisieverklaringen", "structuurvisieverklaring"],
];
/** IMRO prefixes a name that is not on its value list. */
const OTHER = /^other:\s*/;
const HEIGHT = /bouwhoogte/i;
const ARTICLE = /^artikel\s+(\d[\w.:-]*)/i;
/** The whole parcel says more than the address point, and that more than a part somewhere. */
const RANK: Record<Op, number> = { "heel perceel": 2, adres: 1, "deel van perceel": 0 };

type Reply = { _embedded?: Record<string, unknown> } | undefined;

interface Found {
  object: RawObject;
  op?: Op;
}

function slimObject({ id, type, naam, artikelnummer, omvang, _embedded }: RawObject): RawObject {
  const artikelen = items<{ titel?: string }>(_embedded?.artikelen).map(({ titel }) => ({ titel }));
  return { id, type, naam, artikelnummer, omvang, ...(artikelen.length ? { _embedded: { artikelen } } : {}) };
}

/**
 * A planobjecten reply cut to what `mergeObjects` reads, for the cache. The API sends every list, also when empty: a
 * reply without them is none.
 */
export function slimObjects(reply: unknown): object | undefined {
  const lists = (reply as Reply)?._embedded;
  if (!Array.isArray(lists?.bestemmingsvlakken)) return undefined;
  return { _embedded: Object.fromEntries(Object.entries(lists).map(([key, list]) => [key, items<RawObject>(list).map(slimObject)])) };
}

function listOf(reply: unknown, key: string): RawObject[] {
  return items<RawObject>((reply as Reply)?._embedded?.[key]);
}

/** The id, or the whole object when it has none: two of those must not become one. */
function idOf(o: RawObject): string {
  return str(o.id) || JSON.stringify(o);
}

function ids(reply: unknown, key: string): Set<string> {
  return new Set(listOf(reply, key).map(idOf));
}

/** Every object of one kind from the three replies, once, with where it lies. */
function found({ any, perceel }: ObjectReplies, key: string): Found[] {
  const byId = new Map<string, RawObject>();
  for (const reply of [any, perceel?.all, perceel?.atPoint]) for (const o of listOf(reply, key)) byId.set(idOf(o), o);
  if (!perceel) return [...byId.values()].map((object) => ({ object }));
  const whole = ids(perceel.all, key);
  const point = ids(perceel.atPoint, key);
  return [...byId].map(([id, object]) => ({ object, op: whole.has(id) ? "heel perceel" : point.has(id) ? "adres" : "deel van perceel" }));
}

/** Rows that read the same are one row, with the widest of their marks. */
function merged<T extends { op?: Op }>(rows: readonly T[]): T[] {
  const out = new Map<string, T>();
  for (const row of rows) {
    const key = JSON.stringify({ ...row, op: undefined });
    const seen = out.get(key);
    if (!seen || RANK[row.op ?? "deel van perceel"] > RANK[seen.op ?? "deel van perceel"]) out.set(key, row);
  }
  return [...out.values()];
}

function marked(op: Op | undefined): { op?: Op } {
  return op ? { op } : {};
}

function nameOf(o: { naam?: string }): string {
  return str(o.naam).replace(OTHER, "");
}

function bestemmingOf({ object, op }: Found): Bestemming {
  const artikel = str(object.artikelnummer);
  return { soort: str(object.type), naam: nameOf(object), ...(artikel ? { artikel } : {}), ...marked(op) };
}

function articleOf(o: RawObject): string | undefined {
  return items<{ titel?: string }>(o._embedded?.artikelen)
    .map((a) => ARTICLE.exec(str(a.titel))?.[1])
    .find((n) => n !== undefined);
}

function designationsOf(replies: ObjectReplies): Aanduiding[] {
  return DESIGNATIONS.flatMap(([key, soort]) =>
    found(replies, key).map(({ object, op }) => {
      const artikel = articleOf(object);
      return { soort, naam: nameOf(object), ...(artikel ? { artikel } : {}), ...marked(op) };
    }),
  );
}

function valuesOf(object: RawObject): Maat["waarden"] {
  const values = items<{ naam?: string; waarde?: string }>(object.omvang);
  // a maatvoering without a value still says that there is one
  const rows = values.length > 0 ? values : [{ naam: object.naam, waarde: "" }];
  return rows.map((v) => ({ naam: nameOf(v), waarde: str(v.waarde) })).sort((a, b) => a.naam.localeCompare(b.naam));
}

function measureOf({ object, op }: Found): Maat {
  return { waarden: valuesOf(object), ...marked(op) };
}

function hasHeight(objects: readonly RawObject[]): boolean {
  return objects.some((o) => valuesOf(o).some((v) => HEIGHT.test(v.naam) && v.waarde !== ""));
}

export function mergeObjects(replies: ObjectReplies): Zoning {
  const bestemmingen = merged(found(replies, "bestemmingsvlakken").map(bestemmingOf));
  const [bouwvlak] = merged(found(replies, "bouwvlakken").map(({ op }) => marked(op)));
  const maten = merged(found(replies, "maatvoeringen").map(measureOf));
  const aanduidingen = merged(designationsOf(replies));
  const besluitvlakken = merged(found(replies, "besluitvlakken").map(({ object, op }) => ({ naam: nameOf(object), ...marked(op) })));
  const count = bestemmingen.length + maten.length + aanduidingen.length + besluitvlakken.length + (bouwvlak ? 1 : 0);
  return {
    bestemmingen,
    ...(bouwvlak ? { bouwvlak } : {}),
    maten,
    aanduidingen,
    besluitvlakken,
    geenObjecten: count === 0,
    geenBestemming: bestemmingen.length === 0,
    geenBouwhoogteOpPunt: !hasHeight(listOf(replies.perceel ? replies.perceel.atPoint : replies.any, "maatvoeringen")),
  };
}
