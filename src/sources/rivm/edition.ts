/**
 * RIVM publishes every new edition of a table under a new id with nearly the same title ("… (indeling 2025)",
 * "…, 1996-2023"). The current one is the newest title in the cached catalog; `known` answers when none matches.
 */
import { Effect } from "effect";
import { catalogRows, text, type RivmFn } from "./client.ts";
import type { RawRow } from "../../lib/odata.ts";

export const FAMILIES = {
  health: { title: /^Gezondheid per wijk en buurt\b/, known: "50150NED" },
  vaccination: { title: /^Rijksvaccinatieprogramma; soort vaccinatie, regio\b/, known: "50151NED" },
  deaths: { title: /^Overledenen naar doodsoorzaak; geslacht, leeftijd, regio\b/, known: "50153NED" },
  indicators: { title: /^Sterfte indicatoren naar doodsoorzaak; regio, vierjaarsperioden\b/, known: "50154NED" },
  yearly: { title: /^Sterfte indicatoren naar doodsoorzaak; GGD-regio, jaren\b/, known: "50155NED" },
  expectancy: { title: /^Levensverwachting op de leeftijd 0 en 65 jaar\b/, known: "50152NED" },
  care: { title: /^RIVM Regiobeeld; wijk en buurt\b/, known: "50149NED" },
} as const;

export type Family = keyof typeof FAMILIES;

export interface Edition {
  id: string;
  /** "2024" from "(indeling 2024)": the borders the figures follow. */
  indeling?: string;
  /** No catalog title matched: RIVM renamed the table and `known` may be out of date. */
  fallback?: true;
}

const YEARS = /(?:19|20)\d{2}/g;
const INDELING = /indeling (\d{4})/;

/** Newest year in the title, then the last change. */
function rank(r: RawRow): string {
  const years = text(r.Title).match(YEARS) ?? [];
  return `${years.sort().at(-1) ?? "0000"} ${text(r.Modified)}`;
}

export function pickEdition(rows: readonly RawRow[], family: Family): Edition {
  const f = FAMILIES[family];
  let best: { row: RawRow; rank: string } | undefined;
  for (const row of rows) {
    if (!f.title.test(text(row.Title))) continue;
    const r = rank(row);
    if (!best || r > best.rank) best = { row, rank: r };
  }
  if (!best) return { id: f.known, fallback: true };
  const indeling = INDELING.exec(text(best.row.Title))?.[1];
  return { id: text(best.row.Identifier), ...(indeling ? { indeling } : {}) };
}

export const edition = Effect.fn("rivm.edition")(function* (family: Family): RivmFn<Edition> {
  const picked = pickEdition(yield* catalogRows(), family);
  if (picked.fallback) yield* Effect.logWarning("rivm: no catalog title matches, using the known table").pipe(Effect.annotateLogs({ family, table: picked.id }));
  return picked;
});
