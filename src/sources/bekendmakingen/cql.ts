/**
 * CQL for the KOOP SRU index of officiële bekendmakingen (live 2026-12-21): indexes `w.publicatienaam`, `dt.type` (the
 * rubriek), `dt.creator`, `w.organisatietype`, `w.activiteit`, `dt.date`, `dt.title`, `cql.textAndIndexes`,
 * `w.geometrielabel` and `w.locatiepunt within/etrs89 "lat lon km"`. `==` is exact and case-sensitive; `sortBy` goes last.
 */
import { fold } from "../../lib/closest.ts";
import { cqlQuote as q, termTokens } from "../shared/koop-sru.ts";

/** `blad` value → `w.publicatienaam`. */
export const BLADEN: ReadonlyMap<string, string> = new Map(Object.entries({
  gemeenteblad: "Gemeenteblad",
  provinciaalblad: "Provinciaal blad",
  waterschapsblad: "Waterschapsblad",
  gemeenschappelijkeregeling: "Blad gemeenschappelijke regeling",
  staatscourant: "Staatscourant",
  staatsblad: "Staatsblad",
  tractatenblad: "Tractatenblad",
}));
export const BLAD_VALUES = ["gemeenteblad", "provinciaalblad", "waterschapsblad", "gemeenschappelijkeregeling", "staatscourant", "staatsblad", "tractatenblad"] as const;
export const ORGANISATIETYPES = ["gemeente", "provincie", "waterschap", "ministerie"] as const;

/** `groepeerOp` value → facet index. */
export const GROUP_INDEX: ReadonlyMap<string, string> = new Map(Object.entries({
  blad: "w.publicatienaam",
  soort: "dt.type",
  organisatie: "dt.creator",
  organisatietype: "w.organisatietype",
  activiteit: "w.activiteit",
}));
export const GROUP_VALUES = ["blad", "soort", "organisatie", "organisatietype", "activiteit"] as const;

/**
 * Rubrieken whose notices name private persons (published by law, for a limited time). Every item list and every grouped
 * count leaves them out with a `NOT dt.type==…` clause.
 */
export const PERSON_RUBRIEKEN: readonly string[] = [
  "uitschrijving basisregistratie personen",
  "ondercuratelestelling of handlichting",
  "faillissement, surseance van betaling of schuldsanering",
  "deurwaardersexploot of betekening Belastingdienst",
  "echtscheiding of ontbinding",
  "schuldeisers of vereffening nalatenschap",
  "ongewenstverklaring vreemdeling",
  "gerechtelijke oproeping belanghebbenden",
  "tuchtrechtelijke uitspraak",
  "oproeping onbetaalde boetes",
  "register beroepsbeoefenaren individuele gezondheidszorg",
];

/**
 * Old Staatscourant labels (`Gerechtelijke aankondigingen | Faillissementen, …`; records up to ~2023 carry one next to the
 * rubriek, some only a generic rubriek such as "overige overheidsinformatie"). `NOT dt.type adj "<label>"` matches the
 * words in order anywhere in a type, so one clause covers every label with that start (live 2026-12-21).
 */
export const PERSON_LABELS: readonly string[] = [
  "Gerechtelijke aankondigingen",
  "Oproepingen",
  "Tuchtrecht",
  "Ongewenstverklaring vreemdelingen",
  "Registermutaties | Register beroepsbeoefenaren individuele gezondheidszorg",
];

/** Titles of judicial notices whose type is only "overige overheidsinformatie" (`gerechtelijke aankondiging | ontkenning vaderschap`). */
export const PERSON_TITLES: readonly string[] = ["gerechtelijke aankondiging"];

const RUBRIEK_FOLDS: ReadonlySet<string> = new Set(PERSON_RUBRIEKEN.map(fold));
const LABEL_FOLDS: readonly string[] = PERSON_LABELS.map(fold);
const TITLE_FOLDS: readonly string[] = PERSON_TITLES.map(fold);

/** A rubriek or an old label about private persons (same folding as verifyTerm: case, accents, spaces and punctuation). */
export function isPersonRubriek(soort: string): boolean {
  const f = fold(soort);
  return RUBRIEK_FOLDS.has(f) || LABEL_FOLDS.some((l) => f.startsWith(l));
}

/** A record the privacy clauses should have left out: any type, or the title, hits the lists. */
export function isPersonRecord(types: readonly string[], titel: string | null): boolean {
  if (types.some(isPersonRubriek)) return true;
  const t = titel ? fold(titel) : "";
  return TITLE_FOLDS.some((p) => t.includes(p));
}

/** The few `soort` shortcuts; anything else is an exact rubriek (see the facet list with groepeerOp=soort). */
const SOORT_SHORTCUTS: ReadonlyMap<string, string> = new Map(Object.entries({
  verkeersbesluit: "verkeersbesluit of -mededeling",
  verordening: "algemeen verbindend voorschrift (verordening)",
}));

/** Lower case (the rubrieken are), with the shortcuts applied. */
export function soortValue(input: string): string {
  const s = input.trim().toLowerCase();
  return SOORT_SHORTCUTS.get(s) ?? s;
}

export interface Geo {
  point?: { lat: number; lon: number };
  /** Radius of the point clause. */
  km: number;
  street?: { straat: string; woonplaats: string };
}

export interface Filters {
  zoek?: string;
  alleenTitel?: boolean;
  blad?: string;
  organisatietype?: string;
  /** The published creator name (resolved). */
  creator?: string;
  /** The exact rubriek. */
  soort?: string;
  activiteit?: string;
  van?: string;
  tot?: string;
  geo?: Geo;
}

export interface CqlOptions {
  /** Leave the person rubrieken, old labels and judicial-notice titles out (every search and count; false only in tests). */
  privacy: boolean;
  /** `datum` newest first (default), `relevantie` the server's order, `none` for counts. */
  sort: "datum" | "relevantie" | "none";
}

const SORT = " sortBy dt.date/sort.descending";

export function bladClause(blad: string | undefined): string {
  const names = blad ? [BLADEN.get(blad) ?? blad] : [...BLADEN.values()];
  const parts = names.map((n) => `w.publicatienaam==${q(n)}`);
  return parts.length === 1 ? (parts[0] as string) : `(${parts.join(" OR ")})`;
}

/** Words match all together (`all`), a "quoted phrase" matches in order (`adj`). */
function titleClauses(tokens: readonly string[]): string[] {
  const words = tokens.filter((t) => !/\s/.test(t));
  const phrases = tokens.filter((t) => /\s/.test(t));
  const out = phrases.map((p) => `dt.title adj ${q(p)}`);
  if (words.length) out.unshift(`dt.title all ${q(words.join(" "))}`);
  return out;
}

function textClauses(zoek: string | undefined, alleenTitel: boolean | undefined): string[] {
  const tokens = termTokens(zoek ?? "");
  return alleenTitel ? titleClauses(tokens) : tokens.map((t) => `cql.textAndIndexes=${q(t)}`);
}

/** A word is a plain match, several words must stand next to each other. */
function labelClause(value: string): string {
  return /\s/.test(value.trim()) ? `w.geometrielabel adj ${q(value.trim())}` : `w.geometrielabel=${q(value.trim())}`;
}

/** Near a point (records with a `Punt`) or on the street named in the label (records that mark an area or address). */
export function geoClause(g: Geo): string {
  const parts: string[] = [];
  if (g.point) parts.push(`w.locatiepunt within/etrs89 ${q(`${g.point.lat} ${g.point.lon} ${g.km}`)}`);
  if (g.street) parts.push(`(${labelClause(g.street.straat)} AND ${labelClause(g.street.woonplaats)})`);
  return parts.length === 2 ? `(${parts.join(" OR ")})` : (parts[0] ?? "");
}

/** One `index<op>value` clause per given filter, in a fixed order. */
function fieldClauses(f: Filters): string[] {
  const clauses: [string, string | undefined][] = [
    ["dt.creator==", f.creator && q(f.creator)],
    ["w.organisatietype==", f.organisatietype && q(f.organisatietype)],
    ["dt.type==", f.soort && q(f.soort)],
    ["w.activiteit==", f.activiteit && q(f.activiteit)],
    ["dt.date>=", f.van],
    ["dt.date<=", f.tot],
  ];
  const out: string[] = [];
  for (const [index, value] of clauses) if (value) out.push(index + value);
  return out;
}

/** The `NOT …` clauses that keep notices about private persons out. */
export function privacyClauses(): string {
  return [
    ...PERSON_RUBRIEKEN.map((r) => ` NOT dt.type==${q(r)}`),
    ...PERSON_LABELS.map((l) => ` NOT dt.type adj ${q(l)}`),
    ...PERSON_TITLES.map((t) => ` NOT dt.title adj ${q(t)}`),
  ].join("");
}

export function buildCql(f: Filters, o: CqlOptions): string {
  const parts = [bladClause(f.blad), ...textClauses(f.zoek, f.alleenTitel), ...fieldClauses(f)];
  if (f.geo) parts.push(geoClause(f.geo));
  return parts.join(" AND ") + (o.privacy ? privacyClauses() : "") + (o.sort === "datum" ? SORT : "");
}

const POSTCODE_PLACE = /^\d{4}\s?[A-Za-z]{2}\s+(.+)$/;
const HOUSE_NUMBER = /\s+\d+\s*[A-Za-z0-9\-/]*$/;

/**
 * Street and woonplaats out of a PDOK weergavenaam: "Oudegracht 119, 3511AH Utrecht" (adres) or "Oudegracht, Utrecht"
 * (weg). undefined when the name has no street part.
 */
export function streetOf(naam: string): { straat: string; woonplaats: string } | undefined {
  const i = naam.indexOf(",");
  if (i < 0) return undefined;
  const straat = naam.slice(0, i).replace(HOUSE_NUMBER, "").trim();
  const rest = naam.slice(i + 1).trim();
  const woonplaats = (POSTCODE_PLACE.exec(rest)?.[1] ?? rest).trim();
  return straat && woonplaats ? { straat, woonplaats } : undefined;
}
