/**
 * From the register's answers to what a tool may show. Pure. Everything is picked field by field, never copied: the
 * answers can hold contact persons (wooContactpersonen, terAttentieVan, a named e-mail address or mobile number), and
 * a new field upstream must not come through by itself.
 */
import { codeOf, typeFromUri, type OrgType } from "./model.ts";

export interface Detail {
  code: string;
  soort: OrgType;
  naam: string;
  afkorting?: string;
  begindatum?: string;
  einddatum?: string;
  /** Code of the provincie (gemeenten only). */
  provincie?: string;
}

interface RawDetail {
  uri: string;
  type: string;
  label: string;
  afkorting?: string;
  begindatum?: string;
  einddatum?: string;
  ligtInProvincie?: string;
}

export function detail(r: RawDetail): Detail {
  return {
    code: codeOf(r.uri),
    soort: typeFromUri(r.type),
    naam: r.label,
    ...(r.afkorting === undefined ? {} : { afkorting: r.afkorting }),
    ...(r.begindatum === undefined ? {} : { begindatum: r.begindatum }),
    ...(r.einddatum === undefined ? {} : { einddatum: r.einddatum }),
    ...(r.ligtInProvincie === undefined ? {} : { provincie: codeOf(r.ligtInProvincie) }),
  };
}

const GENERAL = /^algemeen$/i;
/** A local part with a separator and no word for a desk reads as a person: "j.jansen", "piet_de_vries". */
const DESK = /info|gemeente|provincie|waterschap|post|contact|secretariaat|griffie|communicatie|loket|klant|service|algemeen|mail|bestuur|receptie|woo|publiek/i;
const MOBILE = /^(?:\+31|0031|0)\s?-?\s?6[\s-]?\d/;

export function isPersonalEmail(email: string): boolean {
  const local = email.split("@")[0] ?? "";
  return /[._]/.test(local) && !DESK.test(local);
}

interface RawContact {
  contactformulieren?: { url?: string }[];
  emailadressen?: { email?: string; label?: string }[];
  internetadressen?: { url?: string; label?: string }[];
  telefoonnummers?: { nummer?: string; label?: string }[];
}

export interface Contact {
  telefoon?: string;
  email?: string;
  website?: string;
  contactformulier?: string;
}

/** Only what is labelled "algemeen": other labels can be a person or a desk for one. */
export function contact(r: RawContact): Contact {
  const telefoon = r.telefoonnummers?.find((t) => GENERAL.test(t.label ?? "") && !MOBILE.test(t.nummer ?? ""))?.nummer;
  const email = r.emailadressen?.find((e) => GENERAL.test(e.label ?? "") && e.email !== undefined && !isPersonalEmail(e.email))?.email;
  const sites = r.internetadressen ?? [];
  const website = (sites.find((s) => GENERAL.test(s.label ?? "")) ?? sites[0])?.url;
  const form = r.contactformulieren?.[0]?.url;
  return {
    ...(telefoon === undefined ? {} : { telefoon }),
    ...(email === undefined ? {} : { email }),
    ...(website === undefined ? {} : { website }),
    ...(form === undefined ? {} : { contactformulier: form }),
  };
}

interface RawAddress {
  adresType?: string;
  openbareRuimte?: string;
  huisnummer?: string;
  toevoeging?: string;
  postbus?: string;
  antwoordnummer?: string;
  postcode?: string;
  woonplaats?: string;
}

/** A house-number addition is a few characters; longer free text can name a person and is left out. */
const ADDITION = /^[a-z0-9 -]{1,6}$/i;

function street(a: RawAddress): string {
  const add = a.toevoeging !== undefined && ADDITION.test(a.toevoeging) ? a.toevoeging : "";
  return [a.openbareRuimte?.trim(), a.huisnummer, add].filter((x) => x).join(" ");
}

function addressLine(a: RawAddress): string {
  const box = a.postbus ? `Postbus ${a.postbus}` : a.antwoordnummer ? `Antwoordnummer ${a.antwoordnummer}` : "";
  const place = [a.postcode, a.woonplaats].filter((x) => x).join(" ");
  return [street(a) || box, place].filter((x) => x).join(", ");
}

export interface Addresses {
  bezoekadres?: string;
  postadres?: string;
}

export function addresses(rows: RawAddress[]): Addresses {
  const of = (type: string) => rows.find((a) => a.adresType === type);
  const visit = of("Bezoekadres");
  const post = of("Postadres");
  return { ...(visit === undefined ? {} : { bezoekadres: addressLine(visit) }), ...(post === undefined ? {} : { postadres: addressLine(post) }) };
}

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const MOBILE_IN_TEXT = /(?:\+31|0031|\b0)[\s-]?6(?:[\s-]?\d){8}/g;
const DESCRIPTION_MAX = 600;

export function description(r: { beschrijving?: string }): string {
  const clean = (r.beschrijving ?? "").replace(EMAIL, "[e-mail]").replace(MOBILE_IN_TEXT, "[telefoon]").replace(/\s+/g, " ").trim();
  return clean.length > DESCRIPTION_MAX ? `${clean.slice(0, DESCRIPTION_MAX).trimEnd()}… (ingekort, zie de pagina)` : clean;
}

export interface Identifiers {
  kvk?: string;
  oin?: string;
  rsin?: string;
  systeemId?: string;
  /** The register's name in the identification record, for the page link. */
  naam?: string;
}

export function identifiers(r: { kvkNummer?: string; oin?: string; rsin?: string; systeemId?: string; label?: string }): Identifiers {
  return {
    ...(r.kvkNummer === undefined ? {} : { kvk: r.kvkNummer }),
    ...(r.oin === undefined ? {} : { oin: r.oin }),
    ...(r.rsin === undefined ? {} : { rsin: r.rsin }),
    ...(r.systeemId === undefined ? {} : { systeemId: r.systeemId }),
    ...(r.label === undefined ? {} : { naam: r.label }),
  };
}

interface RawWoo {
  wooInformatie?: { url?: string; overzichtUrl?: string };
  wooIndex?: { informatiecategorie?: string; url?: string }[];
}

export interface Woo {
  verzoek: string | null;
  overzicht: string | null;
  index: { categorie: string; url: string | null }[];
}

export function woo(r: RawWoo): Woo {
  return {
    verzoek: r.wooInformatie?.url ?? null,
    overzicht: r.wooInformatie?.overzichtUrl ?? null,
    index: (r.wooIndex ?? []).map((i) => ({ categorie: i.informatiecategorie ?? "", url: i.url ?? null })),
  };
}

export interface Arrangement {
  naam: string;
  /** The body the arrangement set up, if it has one: "Omgevingsdienst Twente (so0892)". */
  orgaan: string | null;
}

export function arrangements(rows: { label?: string; bijbehorendRegionaalSamenwerkingsorgaan?: { label?: string; uri?: string } }[]): Arrangement[] {
  return rows.map((r) => {
    const body = r.bijbehorendRegionaalSamenwerkingsorgaan;
    return { naam: r.label ?? "", orgaan: body?.uri === undefined ? null : `${body.label} (${codeOf(body.uri)})` };
  });
}

export function classifications(rows: { type?: string; startDatum?: string }[]): { type: string; sinds: string | null }[] {
  return rows.map((r) => ({ type: r.type ?? "", sinds: r.startDatum ?? null }));
}

export function domains(rows: { domein?: string; gebruiksdoel?: string }[]): { domein: string; gebruik: string | null }[] {
  return rows.map((r) => ({ domein: r.domein ?? "", gebruik: r.gebruiksdoel ?? null }));
}
