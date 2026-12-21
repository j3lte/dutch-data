/** What the raad tools share: the host, the attribution, and the result notes (English). */
export const SOURCE = "raad";
export const ORIGIN = "https://openbesluitvorming.nl";
export const API = `${ORIGIN}/api`;

export const BRON = "openbesluitvorming.nl (Ontola), CC0 for metadata and extracted text; official version at the source (bronUrl in raad_document)";

export const NOTE_ZERO_MOTIE = "This council may not register moties separately: search without soort with 'motie' in zoek.";
export const NOTE_OPNAME = "Hits are meetings; raad_document with zoek finds the moment in the transcript.";
export const NOTE_BESLUITEN = "Published besluiten and verordeningen: bekendmakingen_search.";
export const NOTE_FAILING = "status failing = imports fail now; searches still answer from what is held, up to nieuwsteVergadering.";
export const NOTE_VANAF = "vanaf is the oldest dated item held, not a guarantee of complete coverage from then.";
export const NOTE_AFTER_IMPORT = "After laatsteImport, documents and minutes may be missing.";

export const HINT_SOURCES = "Not every council takes part (raad_sources lists them). Published raadsbesluiten and verordeningen: bekendmakingen_search with organisatie.";

export function noteEstimate(reachable: number): string {
  return `totaal is an estimate; only the newest ${reachable} matches are reachable, whatever the sort: narrow with van/tot or rarer words.`;
}

export function notePartial(pages: number, of: number): string {
  return `Search covers only the first ${pages} of ${of} pages of long documents; the pdf link has all pages.`;
}

export function noteZero(naam: string): string {
  return `No hits in ${naam}. Coverage differs per council and supplier: see organisatie.status and raad_sources.`;
}
