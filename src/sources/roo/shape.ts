/**
 * From the register's answers to what a tool may show. Pure. Everything is picked field by field, never copied: the
 * answers can hold contact persons (wooContactpersonen, terAttentieVan, a named e-mail address or mobile number), and
 * a new field upstream must not come through by itself.
 */
import { codeOf, typeFromUri, type OrgType } from "./model.ts";
import { clean, isDeskMailbox, isMobile, type Owner } from "./personal.ts";

export interface Detail {
  code: string;
  soort: OrgType;
  naam: string;
  afkorting?: string;
  begindatum?: string;
  einddatum?: string;
  /** Code of the provincie (gemeenten only). */
  provincie?: string;
  /** Code of the responsible ministry (zbo's and other bodies that have one). */
  ministerie?: string;
  /** "ja" or "nee": whether the Kaderwet zelfstandige bestuursorganen applies. */
  kaderwetZbo?: string;
}

interface RawDetail {
  uri: string;
  type: string;
  label: string;
  afkorting?: string;
  begindatum?: string;
  einddatum?: string;
  ligtInProvincie?: string;
  verantwoordelijkMinisterie?: string;
  kaderwetVanToepassing?: string;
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
    ...(r.verantwoordelijkMinisterie === undefined ? {} : { ministerie: codeOf(r.verantwoordelijkMinisterie) }),
    ...(r.kaderwetVanToepassing === undefined ? {} : { kaderwetZbo: r.kaderwetVanToepassing }),
  };
}

/** "algemeen", "algemene vraag", "algemeen (helpdesk)". */
const GENERAL = /^algeme(?:en|ne)/i;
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
  /** An address labelled "algemeen" was left out: it may be a person's. */
  achtergehouden?: true;
  /** The only general phone number was a mobile one. */
  mobielWeggelaten?: true;
}

/** Only what is labelled "algemeen": other labels can be a person or a desk for one. */
export function contact(r: RawContact, owner: Owner): Contact {
  const phones = (r.telefoonnummers ?? []).flatMap((t) => (GENERAL.test(t.label ?? "") && t.nummer !== undefined ? [t.nummer] : []));
  const telefoon = phones.find((n) => !isMobile(n));
  const sites = r.internetadressen ?? [];
  const website = (sites.find((s) => GENERAL.test(s.label ?? "")) ?? sites[0])?.url;
  const urls = sites.map((s) => s.url ?? "");
  const general = (r.emailadressen ?? []).flatMap((e) => (GENERAL.test(e.label ?? "") && e.email !== undefined ? [e.email] : []));
  const email = general.find((e) => isDeskMailbox(e, owner, urls));
  const form = r.contactformulieren?.[0]?.url;
  return {
    ...(telefoon === undefined ? {} : { telefoon }),
    ...(email === undefined ? {} : { email }),
    ...(website === undefined ? {} : { website }),
    ...(form === undefined ? {} : { contactformulier: form }),
    ...(general.some((e) => !isDeskMailbox(e, owner, urls)) ? { achtergehouden: true as const } : {}),
    ...(telefoon === undefined && phones.length > 0 ? { mobielWeggelaten: true as const } : {}),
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
  const of = (type: string) => {
    const found = rows.find((a) => a.adresType === type);
    return found === undefined ? "" : addressLine(found);
  };
  const visit = of("Bezoekadres");
  const post = of("Postadres");
  return { ...(visit === "" ? {} : { bezoekadres: visit }), ...(post === "" ? {} : { postadres: post }) };
}

const DESCRIPTION_MAX = 600;

export function description(r: { beschrijving?: string }): string {
  const text = clean(r.beschrijving ?? "");
  return text.length > DESCRIPTION_MAX ? `${text.slice(0, DESCRIPTION_MAX).trimEnd()}… (ingekort, zie de pagina)` : text;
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

/** The last day of a registration that has one. */
const until = (eindDatum: string | undefined) => (eindDatum === undefined ? {} : { tot: eindDatum });

export interface Classification {
  type: string;
  sinds: string | null;
  tot?: string;
}

export function classifications(rows: { type?: string; startDatum?: string; eindDatum?: string }[]): Classification[] {
  return rows.map((r) => ({ type: r.type ?? "", sinds: r.startDatum ?? null, ...until(r.eindDatum) }));
}

export interface Domain {
  domein: string;
  gebruik: string | null;
  tot?: string;
}

export function domains(rows: { domein?: string; gebruiksdoel?: string; eindDatum?: string }[]): Domain[] {
  return rows.map((r) => ({ domein: r.domein ?? "", gebruik: r.gebruiksdoel ?? null, ...until(r.eindDatum) }));
}
