/**
 * Tool filter input → search parameters (court/area names resolved to URIs), plus an explanation (`filters` in the
 * output) of how every name was resolved, so the model can check it.
 */
import { ToolInputError } from "../../errors.ts";
import { dateRange } from "./dates.ts";
import { indexInstanties, instanties, matchInstantie, matchRechtsgebied, rechtsgebieden, type Instantie, type Rechtsgebied } from "./lists.ts";
import { count, type Zoek } from "./search.ts";
import { splitValues } from "./text.ts";

export interface FilterInput {
  court?: string[] | undefined;
  area?: string[] | undefined;
  type?: "uitspraak" | "conclusie" | undefined;
  date?: string | undefined;
  modified?: string | undefined;
  ljn?: string | undefined;
  includeWithoutText?: boolean | undefined;
  oldestFirst?: boolean | undefined;
}

export interface Filters {
  zoek: Zoek;
  uitleg: Record<string, unknown>;
}

const HR = "http://standaarden.overheid.nl/owms/terms/Hoge_Raad_der_Nederlanden";
const PHR = "http://standaarden.overheid.nl/owms/terms/Parket_bij_de_Hoge_Raad";

function courtLabel(i: Instantie): string {
  return `${i.naam}${i.afkorting ? ` (${i.afkorting})` : ""}${i.eind ? ` [opgeheven ${i.eind}]` : ""}`;
}

function areaLabel(r: Rechtsgebied): string {
  return r.ouder ? `${r.ouder} › ${r.naam}` : `${r.naam} (incl. subgebieden)`;
}

/** Court names → creator URIs (deduplicated); the labels list every match, in input order. */
function courtClause(f: Filters, list: Instantie[], courts: string[]): void {
  const idx = indexInstanties(list);
  const hits: Instantie[] = [];
  for (const q of courts) for (const i of matchInstantie(idx, q)) hits.push(i);
  if (!hits.length) throw new ToolInputError(`no current court for "${courts.join(", ")}"`, "See rechtspraak_values (list: \"courts\").");
  f.zoek.instanties = [...new Set(hits.map((i) => i.id))];
  f.uitleg.instanties = hits.map(courtLabel);
}

function areaClause(f: Filters, list: Rechtsgebied[], areas: string[]): void {
  const hits = areas.map((q) => matchRechtsgebied(list, q));
  f.zoek.rechtsgebieden = [...new Set(hits.map((r) => r.id))];
  f.uitleg.rechtsgebieden = hits.map(areaLabel);
}

function typeClause(f: Filters, input: FilterInput): void {
  if (!input.type) return;
  f.zoek.type = input.type === "uitspraak" ? "Uitspraak" : "Conclusie";
  f.uitleg.type = f.zoek.type;
}

/** Conclusies are written by the Parket bij de Hoge Raad (PHR), not the Hoge Raad itself. */
function parketClause(f: Filters): void {
  const z = f.zoek;
  if (z.type !== "Conclusie" || !z.instanties?.includes(HR)) return;
  z.instanties = [...new Set(z.instanties.map((u) => (u === HR ? PHR : u)))];
  f.uitleg.let = "conclusies bij de Hoge Raad komen van het Parket (PHR): instantie aangepast";
}

function dateClause(f: Filters, input: FilterInput): void {
  if (!input.date) return;
  f.zoek.datum = dateRange(input.date);
  f.uitleg.uitspraakdatum = f.zoek.datum.join(" t/m ");
}

/** Without `..` the value means "since": only the lower bound is sent (a modified date can lie in the future). */
function modifiedClause(f: Filters, input: FilterInput): void {
  const g = input.modified;
  if (!g) return;
  const gewijzigd: [string] | [string, string] = g.includes("..") ? dateRange(g) : [dateRange(g)[0]];
  f.zoek.gewijzigd = gewijzigd;
  f.uitleg.gewijzigd = gewijzigd.join(" t/m ") + (gewijzigd[1] ? "" : " t/m nu");
}

function ljnClause(f: Filters, input: FilterInput): void {
  if (!input.ljn) return;
  const ljn = input.ljn.trim().toUpperCase();
  f.zoek.ljn = ljn;
  f.uitleg.ljn = ljn;
}

/** The clauses that need no value list, in `uitleg` order (the parket clause needs the type and courts first). */
const INPUT_CLAUSES: readonly ((f: Filters, input: FilterInput) => void)[] = [typeClause, parketClause, dateClause, modifiedClause, ljnClause];

export async function buildFilters(input: FilterInput): Promise<Filters> {
  const f: Filters = { zoek: { alleenDoc: !input.includeWithoutText, sort: input.oldestFirst ? "ASC" : "DESC" }, uitleg: {} };
  const courts = splitValues(input.court);
  const areas = splitValues(input.area);
  // both lists are cached for 30 days; on a cold cache they load in parallel
  const [instList, rgList] = await Promise.all([courts.length ? instanties() : undefined, areas.length ? rechtsgebieden() : undefined]);
  if (instList) courtClause(f, instList, courts);
  if (rgList) areaClause(f, rgList, areas);
  for (const clause of INPUT_CLAUSES) clause(f, input);
  f.uitleg.alleenMetTekst = Boolean(f.zoek.alleenDoc);
  return f;
}

/**
 * 0 hits with return=DOC: count without it (1 request). Tuchtrecht, for one, is indexed without text here (the text
 * is on tuchtrecht.overheid.nl).
 */
export async function withoutTextNote(f: Filters, totaal: number): Promise<{ let?: string }> {
  if (totaal !== 0 || !f.zoek.alleenDoc) return {};
  const n = await count({ ...f.zoek, alleenDoc: false });
  return n
    ? { let: `${n} ECLI's zonder tekst op rechtspraak.nl (bv. tuchtrecht: tekst op tuchtrecht.overheid.nl, url in het document). Herhaal met includeWithoutText: true.` }
    : {};
}
