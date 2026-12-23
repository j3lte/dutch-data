/** What the raad tools share: the host, the attribution, and the result notes (English). */
export const SOURCE = "raad";
export const ORIGIN = "https://openbesluitvorming.nl";
export const API = `${ORIGIN}/api`;

export const BRON = "openbesluitvorming.nl (Ontola), CC0 for metadata and extracted text; official version at the source (bronUrl in raad_document)";

export const NOTE_ZERO_MOTIE = "This council may not register moties separately: search without soort with 'motie' in zoek.";
export const NOTE_OPNAME = "Hits are meetings; raad_document with zoek finds the moment in the transcript.";
export const NOTE_ZERO_OPNAME = "This council may have no transcribed recordings: no hits does not mean nobody spoke about it. Search without soort.";
export const NOTE_BESLUITEN = "Published besluiten and verordeningen: bekendmakingen_search.";
export const NOTE_FAILING = "status failing = imports fail now; searches still answer from what is held, up to nieuwsteVergadering.";
export const NOTE_VANAF = "vanaf is the oldest dated item held, not a guarantee of complete coverage from then.";
export const NOTE_AFTER_IMPORT = "After laatsteImport, documents and minutes may be missing.";

export const HINT_BESLUITEN = "Published raadsbesluiten and verordeningen: bekendmakingen_search with organisatie.";
/** Zero hits without a council: the search covers only the councils that take part. */
export const NOTE_ZERO_ANY = "Not every council takes part (raad_sources lists them): no hits does not mean no council discussed it.";
export const HINT_SOURCES = `Not every council takes part (raad_sources lists them). ${HINT_BESLUITEN}`;

export const NOTE_ESTIMATE = "totaal is an estimate. Page on with offset = volgende while meer is true; a long list can end before totaal (somewhere past 1 000 hits): slice with van/tot for the rest.";
export const NOTE_PAGING_ENDS = "Paging ends here, but more matches exist (totaal, an estimate): slice with van/tot to reach them.";

export function noteBeyond(offset: number): string {
  return `No hits from offset ${offset} on: the search has fewer hits, or paging ends before it. Slice with van/tot.`;
}

export function notePartial(pages: number, of: number): string {
  return `Only the first pages of a long document are searched (here ${pages} of ${of}); the pdf link has all pages.`;
}

export function noteZero(naam: string): string {
  return `No hits in ${naam}. Coverage differs per council and supplier: see organisatie.status and raad_sources.`;
}
