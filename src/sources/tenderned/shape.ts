/**
 * Row shapes: the API's list rows, details, documents and related notices → the tools' uniform output. Every field
 * is optional upstream (they come and go per form), so every output key is a value or null.
 */
import { amsterdamStamp, day } from "../../lib/dates.ts";
import { absolute, ORIGIN } from "./client.ts";
import { maskContact } from "./notice.ts";

type Obj = Record<string, unknown>;

export interface Coded {
  code?: string;
  omschrijving?: string;
}

export const DESCRIPTION_CHARS = 300;
const WS = /\s+/g;
const COMPACT_OFFSET = /([+-]\d{2})(\d{2})$/;
const QUOTED = /^"(.*)"$/s;
const KEYWORD = /^trefwoord(\d+)$/;

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

function bool(v: unknown): boolean | null {
  return typeof v === "boolean" ? v : null;
}

function obj(v: unknown): Obj {
  return v !== null && typeof v === "object" ? (v as Obj) : {};
}

/** Public page of a publication. */
export function publicationUrl(id: string | number): string {
  return `${ORIGIN}/aankondigingen/overzicht/${id}`;
}

/** `2026-12-20T16:15:56.421553` → `2026-12-20`. */
export function dayOf(v: unknown): string | null {
  const s = str(v);
  return s ? day(s) : null;
}

/** A local wall-clock closing time ("2027-02-02T10:00:00") with its Amsterdam offset ("…+01:00"); null when absent. */
export function closing(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  const stamp = amsterdamStamp(s.length > 19 ? s.slice(0, 19) : s);
  return stamp.replace(COMPACT_OFFSET, "$1:$2");
}

/** Whitespace collapsed, cut at `max` characters with an ellipsis. */
export function brief(v: unknown, max: number): string | null {
  const s = str(v)?.replace(WS, " ").trim();
  if (!s) return null;
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** A description as `brief` shows it, with e-mail addresses and phone numbers masked first (before the cut, so none is left half). */
function description(v: unknown, max: number): string | null {
  const s = str(v)?.replace(WS, " ").trim();
  return s ? brief(maskContact(s), max) : null;
}

function label(v: unknown): string | null {
  return str(obj(v).omschrijving);
}

function code(v: unknown): string | null {
  return str(obj(v).code);
}

function idOf(v: unknown): string | null {
  return typeof v === "number" ? String(v) : str(v);
}

/** One row of /publicaties. */
export function listRow(r: Obj): Obj {
  const id = idOf(r.publicatieId);
  return {
    publicatieId: id,
    kenmerk: r.kenmerk ?? null,
    publicatieDatum: str(r.publicatieDatum),
    type: label(r.typePublicatie),
    typeCode: code(r.typePublicatie),
    naam: str(r.aanbestedingNaam),
    opdrachtgever: str(r.opdrachtgeverNaam),
    procedure: label(r.procedure),
    typeOpdracht: label(r.typeOpdracht),
    europees: bool(r.europees),
    sluitingsDatum: closing(r.sluitingsDatum),
    url: id ? publicationUrl(id) : null,
    beschrijving: description(r.opdrachtBeschrijving, DESCRIPTION_CHARS),
  };
}

function keywords(d: Obj): string[] {
  const found: [number, string][] = [];
  for (const [k, v] of Object.entries(d)) {
    const n = KEYWORD.exec(k)?.[1];
    const s = str(v);
    if (n && s) found.push([Number(n), s.replace(QUOTED, "$1")]);
  }
  return found.sort((a, b) => a[0] - b[0]).map((f) => f[1]);
}

function cpvList(v: unknown): Obj[] {
  return (Array.isArray(v) ? v : []).map((c) => ({ code: str(obj(c).code), omschrijving: str(obj(c).omschrijving), hoofd: obj(c).isHoofdOpdracht === true }));
}

function placeList(v: unknown): Obj[] {
  return (Array.isArray(v) ? v : []).map((c) => ({ code: str(obj(c).code), omschrijving: str(obj(c).omschrijving) }));
}

/** Detail fields that flatten a `{code, omschrijving}` into `x` and `xCode`. */
const CODED: readonly (readonly [out: string, from: string])[] = [
  ["niveau", "nationaalOfEuropeesCode"],
  ["typeOpdracht", "typeOpdrachtCode"],
  ["procedure", "procedureCode"],
  ["aard", "opdrachtAardCode"],
  ["juridischKader", "juridischKaderCode"],
];

/** The detail of one publication, normalised (no amounts: they are not in the JSON). */
export function detail(d: Obj): Obj {
  const id = idOf(d.publicatieId);
  const out: Obj = {
    publicatieId: id,
    kenmerk: d.kenmerk ?? null,
    naam: str(d.aanbestedingNaam),
    opdrachtgever: str(d.opdrachtgeverNaam),
    publicatieDatum: dayOf(d.publicatieDatum),
    sluitingsDatum: closing(d.sluitingsDatum),
    aanvang: dayOf(d.aanvangOpdrachtDatum),
    voltooiing: dayOf(d.voltooiingOpdrachtDatum),
    type: str(d.typePublicatie),
    typeCode: code(d.aankondigingCode),
    formulier: str(d.publicatieCode),
  };
  for (const [name, from] of CODED) {
    out[name] = label(d[from]);
    out[`${name}Code`] = code(d[from]);
  }
  Object.assign(out, {
    gegund: bool(d.isGegund),
    vroegtijdigBeeindigd: bool(d.isVroegtijdigBeeindigd),
    geimporteerd: bool(d.isGeimporteerd),
    referentie: str(d.referentieNummer),
    platform: str(d.urlDigitaalSysteem),
    beschrijving: description(d.opdrachtBeschrijving, 4_000),
    cpv: cpvList(d.cpvCodes),
    plaats: placeList(d.nutsCodes),
    trefwoorden: keywords(d),
    url: id ? publicationUrl(id) : null,
    pdf: absolute(str(obj(obj(d.links).pdf).href)),
  });
  return out;
}

/** One row of /publicaties/{id}/documenten. */
export function documentRow(d: Obj): Obj {
  return {
    naam: str(d.documentNaam),
    type: code(d.typeDocument),
    categorie: label(d.publicatieCategorie),
    datum: str(d.datumPublicatie),
    bytes: typeof d.grootte === "number" ? d.grootte : null,
    url: absolute(str(obj(obj(d.links).download).href)),
  };
}

/** The newest related notice published after `main`, or undefined. The list's dates are full local timestamps. */
export function newerRelated(main: Obj, related: readonly Obj[]): string | undefined {
  let at = str(main.publicatieDatum) ?? "";
  let newest: string | undefined;
  for (const r of related) {
    const when = str(r.publicatieDatum) ?? "";
    const id = idOf(r.publicatieId);
    if (id && when > at) {
      at = when;
      newest = id;
    }
  }
  return newest;
}

/** A later notice of the procedure, from its detail: what it is and the closing date it states. */
export function currentState(d: Obj): Obj {
  const id = idOf(d.publicatieId);
  const type = obj(d.aankondigingCode);
  return {
    publicatieId: id,
    publicatieDatum: dayOf(d.publicatieDatum),
    typeCode: str(type.code),
    type: str(type.omschrijving) ?? str(d.typePublicatie),
    sluitingsDatum: closing(d.sluitingsDatum),
    url: id ? publicationUrl(id) : null,
  };
}

/** One row of /publicaties/{id}/gerelateerd. */
export function relatedRow(r: Obj): Obj {
  return { publicatieId: idOf(r.publicatieId), publicatieDatum: dayOf(r.publicatieDatum), type: str(r.typePublicatie) };
}
