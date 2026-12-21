/** The notes woo_search adds: what another source reads better, and why a result is empty. */
import type { Count, Facets } from "./client.ts";

export const NOTE_NO_HITS = "No match: zoek needs all words (no phrases, no OR). Try fewer words or a trailing * (warmte*).";

const BLADEN = new Set(["Gemeenteblad", "Provinciaal blad", "Staatscourant", "Staatsblad", "Waterschapsblad"]);

interface Better {
  values: (f: Facets) => Count[];
  names: ReadonlySet<string>;
  say: (n: number) => string;
}

const BETTER: readonly Better[] = [
  { values: (f) => f.categorie, names: new Set(["vergaderstukken Staten-Generaal"]), say: (n) => `${n} parliamentary papers (tk_* reads them better: votes, dossiers)` },
  { values: (f) => f.categorie, names: new Set(["wetten en algemeen verbindende voorschriften"]), say: (n) => `${n} laws and regulations (wetten_*: law text per date)` },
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
