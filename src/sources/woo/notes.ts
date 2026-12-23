/** The notes woo_search adds: what another source reads better, and why a result is empty. */
import type { Count, Facets } from "./client.ts";

export const NOTE_NO_HITS =
  "No match: zoek needs all words (no phrases, no OR). Try fewer words or a trailing * (warmte*). No hits does not mean there is no document: not every government document is published here.";

export const NOTE_NO_MATCH =
  "No match for these filters. Many documents lack a category, type or theme, and van/tot is the publication date: drop one, or see what there is with groepeerOp.";

export const NOTE_ROW_DATE = "Dates in these rows from before July 2024 can be one day early; woo_document gives the right one.";

/** The period notes: what a `van` or `tot` in the shifted years lets in (search.ts widens `van`). */
export function periodNote(widened: boolean, tot: boolean): string {
  const extra = [...(widened ? ["the day before van"] : []), ...(tot ? ["the day after tot"] : [])].join(" or ");
  const why = widened ? ", so it was searched from a day before van" : "";
  return `Search dates before July 2024 can be one day early${why}: rows and totals can include documents from ${extra}. woo_document gives the exact date.`;
}

export const WOO_DECISION = "beslissing op Wob-/Woo-verzoek";
/** Probed 2026-12-22: the Woo category holds 0 documents of 2022, this document type over 4 000. */
export const NOTE_WOO_CATEGORY = `Many Woo decisions carry no category: soort "${WOO_DECISION}" (without categorie) finds far more.`;
export const NOTE_CATEGORY_COUNTS = `Many documents have no category, so the counts are a lower bound. Woo decisions: count with soort "${WOO_DECISION}".`;
export const NOTE_PUBLISHER = "The organisatie filter matches the responsible body; the publisher column is who published the record, which can differ.";

/**
 * Where open.overheid.nl files the Provinciaal blad of three provinces (probed 2026-12-22): under a gemeente or
 * waterschap of the same name.
 */
const MISFILED: readonly (readonly [province: string, under: string])[] = [
  ["provincie Utrecht", "gemeente Utrecht"],
  ["provincie Groningen", "gemeente Groningen"],
  ["provincie Limburg", "waterschap Limburg"],
];

export function bladNotes(organisations: readonly string[]): string[] {
  const asked = new Set(organisations);
  return MISFILED.flatMap(([province, under]) => [
    ...(asked.has(province) ? [`The Provinciaal blad of ${province} is filed under ${under}: search that with soort "Provinciaal blad".`] : []),
    ...(asked.has(under) ? [`The Provinciaal blad items under ${under} are those of ${province}.`] : []),
  ]);
}

/** Disjoint sets, so no document is counted twice. The law category is not used: it also holds decentral rules. */
const BLADEN = new Set(["Gemeenteblad", "Provinciaal blad", "Staatscourant", "Waterschapsblad", "Tractatenblad", "Blad gemeenschappelijke regeling"]);

interface Better {
  values: (f: Facets) => Count[];
  names: ReadonlySet<string>;
  say: (n: number) => string;
}

const BETTER: readonly Better[] = [
  { values: (f) => f.categorie, names: new Set(["vergaderstukken Staten-Generaal"]), say: (n) => `${n} parliamentary papers (tk_* reads them better: votes, dossiers)` },
  { values: (f) => f.soort, names: new Set(["Staatsblad"]), say: (n) => `${n} in the Staatsblad (national law; wetten_*: law text per date)` },
  { values: (f) => f.soort, names: BLADEN, say: (n) => `${n} official gazette items (bekendmakingen_*)` },
];

/** From the answer's own facet counts (no extra request). Nothing is left out of the results. */
export function preferenceNotes(facets: Facets): string[] {
  const parts = BETTER.flatMap((b) => {
    const n = b.values(facets).reduce((sum, c) => sum + (b.names.has(c.naam) ? c.aantal : 0), 0);
    return n > 0 ? [b.say(n)] : [];
  });
  return parts.length ? [`Among the matches: ${parts.join("; ")}.`] : [];
}
