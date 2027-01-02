// A fake BAG API and Locatieserver for the handler tests: small builders for the replies, and a route over them.
import type { Route } from "../../support/effect.ts";
import { json, text } from "../../support/effect.ts";

export const BASE = "https://api.bag.kadaster.nl/lvbag/individuelebevragingen/v2";
export const KEY = "fake-key-0123456789";

export interface Voor {
  begin: string;
  end?: string;
  versie?: number;
  doc?: string;
  /** Registration day. */
  reg?: string;
}

function base(id: string, status: string, v: Voor) {
  return {
    identificatie: id,
    status,
    documentnummer: v.doc ?? "DOC-1",
    voorkomen: { versie: v.versie ?? 1, beginGeldigheid: v.begin, ...(v.end ? { eindGeldigheid: v.end } : {}), tijdstipRegistratie: `${v.reg ?? "2010-11-01"}T12:00:00` },
  };
}

export interface Vbo extends Voor {
  area?: number;
  use?: string[];
  pand?: string;
  adres?: string;
}

export function vbo(id: string, status: string, v: Vbo) {
  return {
    verblijfsobject: {
      ...base(id, status, v),
      oppervlakte: v.area ?? 100,
      gebruiksdoelen: v.use ?? ["woonfunctie"],
      ...(v.pand ? { maaktDeelUitVan: [v.pand] } : {}),
      ...(v.adres ? { heeftAlsHoofdAdres: v.adres } : {}),
    },
  };
}

export function square(x: number, y: number, side = 10) {
  return { type: "Polygon", coordinates: [[[x, y], [x + side, y], [x + side, y + side], [x, y + side], [x, y]]] };
}

export function pand(id: string, status: string, v: Voor & { year?: number; geometry?: unknown }) {
  return { pand: { ...base(id, status, v), oorspronkelijkBouwjaar: String(v.year ?? 1900), ...(v.geometry ? { geometrie: v.geometry } : {}) } };
}

export interface Num extends Voor {
  nr?: number;
  letter?: string;
  toevoeging?: string;
  postcode?: string;
  street: string;
}

export function num(id: string, status: string, v: Num) {
  return {
    nummeraanduiding: {
      ...base(id, status, v),
      huisnummer: v.nr ?? 28,
      ...(v.letter ? { huisletter: v.letter } : {}),
      ...(v.toevoeging ? { huisnummertoevoeging: v.toevoeging } : {}),
      postcode: v.postcode ?? "3512HJ",
      ligtAan: v.street,
    },
  };
}

export function opr(id: string, naam: string, v: Voor, status = "Naamgeving uitgegeven") {
  return { openbareRuimte: { ...base(id, status, v), naam, ligtIn: "3295" } };
}

export function embedded(key: string, items: unknown[], next = false) {
  return { _embedded: { [key]: items }, ...(next ? { _links: { next: { href: "x" } } } : {}) };
}

export function lvc(...items: unknown[]) {
  return embedded("voorkomens", items);
}

/** A hit of the search by pand: the object with the expanded main address. */
export function inPand(item: ReturnType<typeof vbo>, nr?: ReturnType<typeof num>) {
  return { ...item, ...(nr ? { _embedded: { heeftAlsHoofdAdres: nr } } : {}) };
}

export function atAddress(...items: ReturnType<typeof vbo>[]) {
  return embedded("adresseerbareObjecten", items.map((item) => ({ verblijfsobject: item })));
}

export function notFound(what: string) {
  return json({ code: "notFound", detail: `Geen ${what}` }, 404);
}

/** An empty search: the links and nothing else. */
export const EMPTY = { _links: { self: { href: "x" } } };

type Reply = unknown;

export interface Doc {
  weergavenaam: string;
  [field: string]: unknown;
}

export interface Fake {
  /** Path and query after the base; a Response as it is, anything else as JSON. */
  bag: Record<string, Reply>;
  /** The docs a Locatieserver request gets, by the request. */
  pdok?: (url: URL) => Doc[];
}

export function route({ bag, pdok }: Fake): Route {
  return (url) => {
    if (url.hostname === "api.pdok.nl") {
      const docs = pdok?.(url) ?? [];
      return json({ response: { numFound: docs.length, docs } });
    }
    const reply = bag[url.href.slice(BASE.length + 1)];
    if (reply === undefined) return text(`no fake reply for ${url.href}`, 500);
    return reply instanceof Response ? (reply.clone() as unknown as Response) : json(reply);
  };
}
