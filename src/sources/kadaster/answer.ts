/**
 * The tables and notes of an answer, made of the timelines. Pure. Rows are flat, so that TOON makes real tables of
 * them: a list in a row is one string.
 */
import { addressText, type AddressFacts, type ObjectFacts, type PandFacts, type StreetFacts } from "./model.ts";
import * as notes from "./notes.ts";
import { rowOn, type Row, type Tijdlijn } from "./timeline.ts";

/** One thing with its timeline. */
export interface Timed<F> {
  id: string;
  rows: Row<F>[];
}

/** What the register holds of the streets and addresses that were read. */
export interface Names {
  adressen: ReadonlyMap<string, Row<AddressFacts>[]>;
  straten: ReadonlyMap<string, Row<StreetFacts>[]>;
}

/** The register was filled before this day: an earlier registration says nothing about the start. */
const FILLED = "2012-01-01";

function period<F>(row: Row<F>) {
  return { vanaf: row.vanaf, tot: row.tot, nu: row.nu };
}

function changeOf<F>(row: Row<F>) {
  return { gewijzigd: row.gewijzigd, document: row.document };
}

function objectValues(f: ObjectFacts) {
  return { status: f.status, oppervlakteM2: f.oppervlakteM2, gebruiksdoelen: f.gebruiksdoelen.join(", ") };
}

function varies<F>(rows: readonly Row<F>[], value: (f: F) => string): boolean {
  return new Set(rows.map((r) => value(r.facts))).size > 1;
}

/** The pand and the main address are columns only when they differ between rows. */
export function objectRows(rows: readonly Row<ObjectFacts>[]) {
  const panden = varies(rows, (f) => f.panden.join(", "));
  const adres = varies(rows, (f) => f.hoofdadres);
  return rows.map((row) => ({
    ...period(row),
    ...objectValues(row.facts),
    ...(panden ? { panden: row.facts.panden.join(", ") } : {}),
    ...(adres ? { hoofdadres: row.facts.hoofdadres } : {}),
    ...changeOf(row),
  }));
}

export function pandRows(panden: readonly Timed<PandFacts>[]) {
  return panden.flatMap(({ id, rows }) => rows.map((row) => ({ identificatie: id, ...period(row), status: row.facts.status, bouwjaar: row.facts.bouwjaar, ...changeOf(row) })));
}

export function addressRows(adressen: Names["adressen"]) {
  return [...adressen].flatMap(([id, rows]) =>
    rows.map((row) => ({ identificatie: id, ...period(row), status: row.facts.status, postcode: row.facts.postcode, nummer: row.facts.nummer, straatId: row.facts.straatId, ...changeOf(row) })),
  );
}

export function streetRows(straten: Names["straten"]) {
  return [...straten].flatMap(([id, rows]) => rows.map((row) => ({ identificatie: id, ...period(row), status: row.facts.status, naam: row.facts.naam, ...changeOf(row) })));
}

/** The row of the day, else the last one: a thing that is gone keeps its last name. */
function nearest<F>(rows: readonly Row<F>[], day: string): Row<F> | undefined {
  return rowOn(rows, day) ?? rows.at(-1);
}

function written(names: Names, address: AddressFacts, street: StreetFacts | undefined): string {
  return street ? [`${street.naam} ${address.nummer}`, address.postcode].filter(Boolean).join(", ") : addressText(address.postcode, address.nummer);
}

/** The address as it was on `day`, with the street name of that day. */
export function addressOn(names: Names, nummeraanduiding: string, day: string): string | null {
  const address = rowOn(names.adressen.get(nummeraanduiding) ?? [], day);
  if (!address) return null;
  return written(names, address.facts, rowOn(names.straten.get(address.facts.straatId) ?? [], day)?.facts);
}

/** The address as the answer names the object: of today, or the last one there was. */
export function addressName(names: Names, nummeraanduiding: string, today: string): string | null {
  const address = nearest(names.adressen.get(nummeraanduiding) ?? [], today);
  if (!address) return null;
  return written(names, address.facts, nearest(names.straten.get(address.facts.straatId) ?? [], today)?.facts);
}

export function administratief({ aantal, anders }: Tijdlijn<unknown>["administratief"]): string | undefined {
  if (!aantal) return undefined;
  const head = `${aantal} version${aantal === 1 ? "" : "s"} left out`;
  const parts = anders.filter((deel) => deel !== "zelfde dag");
  const noDay = anders.length > parts.length;
  if (noDay && !parts.length) return `${head}: valid for no day`;
  return `${head}: differing in ${parts.join(", ") || "the registration"} only${noDay ? ", or valid for no day" : ""}`;
}

export function objectOn(id: string, rows: readonly Row<ObjectFacts>[], datum: string) {
  const row = rowOn(rows, datum);
  return row ? { identificatie: id, vanaf: row.vanaf, tot: row.tot, ...objectValues(row.facts) } : null;
}

export function pandsOn(panden: readonly Timed<PandFacts>[], datum: string) {
  return panden.flatMap(({ id, rows }) => {
    const row = rowOn(rows, datum);
    return row ? [{ identificatie: id, status: row.facts.status, bouwjaar: row.facts.bouwjaar }] : [];
  });
}

/** What holds for any timeline: the dates are the register's, and it started late. */
export function registerNotes(rows: readonly Row<unknown>[]): string[] {
  const out: string[] = [];
  if (rows.length > 1) out.push(notes.REGISTER_DATES);
  const first = rows[0]?.geregistreerd;
  if (first && first < FILLED) out.push(notes.FILLED_2009);
  if (rows.some((r) => r.vanaf === null)) out.push(notes.UNKNOWN_DATE);
  return out;
}

export function areaNotes(soort: string, rows: readonly Row<ObjectFacts>[]): string[] {
  const out: string[] = [];
  // a ligplaats and a standplaats have no area at all
  if (soort === "verblijfsobject" && rows.some((r) => r.facts.oppervlakteM2 === null || r.facts.oppervlakteM2 === 1)) out.push(notes.PLACEHOLDER_AREA);
  if (rows.some((r) => r.facts.gebruiksdoelen.length)) out.push(notes.USE_IS_NOT_PERMISSION);
  return out;
}

export function yearNotes(panden: readonly Timed<PandFacts>[]): string[] {
  return panden.some((p) => p.rows.some((r) => r.facts.bouwjaar === null)) ? [notes.UNKNOWN_BOUWJAAR] : [];
}

/** The end of a thing on the days asked, and what the municipality doubts of it today. */
export function stateNotes<F extends { status: string }>(soort: string, { id, rows }: Timed<F>, days: readonly string[]): string[] {
  const out: string[] = [];
  for (const day of days) {
    const row = rowOn(rows, day);
    const text = row ? notes.ended(soort, id, row.facts.status, row.vanaf, row.tot) : undefined;
    if (text) out.push(text);
  }
  const doubted = rows.find((r) => r.nu)?.inOnderzoek;
  if (doubted?.length) out.push(notes.inResearch(soort, id, doubted));
  return out;
}

/** What the answer on a date cannot be read without. */
export function dateNotes<F extends { status: string }>(rows: readonly Row<F>[], datum: string): string[] {
  const start = rows[0]?.vanaf;
  if (start && datum < start) return [notes.beforeHistory(start, datum)];
  const row = rowOn(rows, datum);
  if (!row) return rows.length ? [notes.noVersion(datum)] : [];
  const { status } = row.facts;
  return /gevormd|ingetrokken|gesloopt|opgevoerd|gerealiseerd/.test(status) ? [notes.statusOn(datum, status)] : [];
}
