/**
 * The versions of one object as a timeline: a row for each state, equal versions that follow each other merged. Pure.
 * A row is what a reader sees; what it left out is counted, so that the answer can say so.
 */
import type { Deel, Versie } from "./model.ts";

export interface Row<F> {
  /** null: the register has no date (1005-01-01 in the data). */
  vanaf: string | null;
  /** The first day it no longer counts; null while open. */
  tot: string | null;
  /** This row counts today. */
  nu: boolean;
  facts: F;
  /** `eerste versie`, else the names of the facts that changed. */
  gewijzigd: string;
  /** The document of its first version. */
  document: string;
  /** The registration day of its first version. */
  geregistreerd: string;
  /** In research in any of its versions. */
  inOnderzoek: string[];
}

export type Verschil = Deel | "zelfde dag";

export interface Tijdlijn<F> {
  rows: Row<F>[];
  /** The versions that are not a row of their own, and what they differ in. */
  administratief: { aantal: number; anders: Verschil[] };
}

const NO_DATE = "1005-01-01";
const AREA = "oppervlakteM2";

/** No real area: unknown, the 1 that fills a field, or the 999999 of the register. */
export function isPlaceholderArea(area: number | null): boolean {
  return area === null || area === 1 || area === 999999;
}

/** The row that counts on `day`. */
export function rowOn<F>(rows: readonly Row<F>[], day: string): Row<F> | undefined {
  return rows.find((r) => (r.vanaf === null || r.vanaf <= day) && (r.tot === null || day < r.tot));
}

function nameOf(key: string, from: unknown, to: unknown): string {
  const first = key === AREA && isPlaceholderArea(from as number | null) && !isPlaceholderArea(to as number | null);
  return first ? `${key} (eerste echte waarde)` : key;
}

function changed<F extends object>(from: F, to: F): string[] {
  return (Object.keys(to) as (keyof F & string)[]).filter((key) => JSON.stringify(from[key]) !== JSON.stringify(to[key])).map((key) => nameOf(key, from[key], to[key]));
}

function gewijzigd<F extends object>(previous: Row<F> | undefined, facts: F): string {
  // equal facts make a row of their own only after a gap
  return previous ? changed(previous.facts, facts).join(", ") || "onderbreking" : "eerste versie";
}

function rowOf<F extends object>(v: Versie<F>, previous: Row<F> | undefined): Row<F> {
  return {
    vanaf: v.begin === NO_DATE ? null : v.begin,
    tot: v.eind,
    nu: false,
    facts: v.facts,
    gewijzigd: gewijzigd(previous, v.facts),
    document: v.document,
    geregistreerd: v.geregistreerd,
    inOnderzoek: [...v.inOnderzoek],
  };
}

/** Whether `v` goes on where `row` ends, with the same facts. */
function continues<F extends object>(row: Row<F> | undefined, v: Versie<F>): row is Row<F> {
  return row !== undefined && row.tot === v.begin && changed(row.facts, v.facts).length === 0;
}

function merge<F>(row: Row<F>, v: Versie<F>): void {
  row.tot = v.eind;
  for (const kenmerk of v.inOnderzoek) if (!row.inOnderzoek.includes(kenmerk)) row.inOnderzoek.push(kenmerk);
}

function isNow(begin: string | null, eind: string | null, today: string): boolean {
  return (begin === null || begin <= today) && (eind === null || today < eind);
}

export function timeline<F extends object>(versies: readonly Versie<F>[], today: string): Tijdlijn<F> {
  const rows: Row<F>[] = [];
  const anders = new Set<Verschil>();
  let aantal = 0;
  for (const v of [...versies].sort((a, b) => a.begin.localeCompare(b.begin) || a.versie - b.versie)) {
    const last = rows.at(-1);
    if (v.eind !== null && v.eind <= v.begin) {
      aantal++;
      anders.add("zelfde dag");
    } else if (continues(last, v)) {
      aantal++;
      for (const deel of v.anders) anders.add(deel);
      merge(last, v);
    } else rows.push(rowOf(v, last));
  }
  for (const row of rows) row.nu = isNow(row.vanaf, row.tot, today);
  return { rows, administratief: { aantal, anders: [...anders] } };
}
