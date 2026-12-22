/** The register's identifiers, organisation types and dates of existence. Pure. */

export const ID_BASE = "https://identifier.overheid.nl/tooi/id/";
export const PAGES = "https://organisaties.overheid.nl";
export const BRON = "Register van Overheidsorganisaties (Logius), publiek domein";

/** Code prefix → path segment of the TOOI URI. */
const SEGMENT: Readonly<Record<string, string>> = { gm: "gemeente", pv: "provincie", ws: "waterschap", mnre: "ministerie", oorg: "oorg", so: "so", zb: "zbo", col: "col" };

export const CODE = /^(gm|pv|ws|mnre|oorg|so|zb|col)\d+$/;

/** The path segment of a code, which also starts the ids of its change events: "gm0153" → "gemeente". */
export function segmentOf(code: string): string {
  return SEGMENT[code.replace(/\d+$/, "")] ?? "";
}

export function uriOf(code: string): string {
  return `${ID_BASE}${segmentOf(code)}/${code}`;
}

/** The last segment of a URI: "…/gemeente/gm0153" → "gm0153". */
export function codeOf(uri: string): string {
  return uri.slice(uri.lastIndexOf("/") + 1);
}

/** The organisation's page. Only the number is read by the site; the name makes the link readable. */
export function pageUrl(systeemId: string, naam: string): string {
  return `${PAGES}/${systeemId}/${naam.trim().replace(/[\s/?#]+/g, "_")}/`;
}

export const TYPES = ["gemeente", "provincie", "waterschap", "ministerie", "zbo", "samenwerkingsorganisatie", "overig"] as const;
export type OrgType = (typeof TYPES)[number];

/** The register's other types (Overheidsorganisatie, ZboCluster, Rijk, CaribischOpenbaarLichaam) are all "overig". */
const TYPE_OF: Readonly<Record<string, OrgType>> = { Gemeente: "gemeente", Provincie: "provincie", Waterschap: "waterschap", Ministerie: "ministerie", Zbo: "zbo", Samenwerkingsorganisatie: "samenwerkingsorganisatie" };

export function typeFromUri(typeUri: string): OrgType {
  return TYPE_OF[codeOf(typeUri)] ?? "overig";
}

export interface Life {
  status: "bestaat" | "opgeheven" | "nog niet opgericht";
  sinds?: string;
  /** The last day. */
  tot?: string;
}

export interface Dates {
  begindatum?: string;
  einddatum?: string;
}

/** Whether the organisation is there on `today` (YYYY-MM-DD). */
export function lifeOf(d: Dates, today: string): Life {
  const sinds = d.begindatum === undefined ? {} : { sinds: d.begindatum };
  const tot = d.einddatum === undefined ? {} : { tot: d.einddatum };
  if (d.einddatum !== undefined && d.einddatum < today) return { status: "opgeheven", ...sinds, ...tot };
  if (d.begindatum !== undefined && d.begindatum > today) return { status: "nog niet opgericht", ...sinds, ...tot };
  return { status: "bestaat", ...sinds, ...tot };
}
