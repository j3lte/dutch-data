/** Result notes of the algoritmes tools (English, once per result). */
import type { GroupBy } from "./constants.ts";

export const NOTE_INCOMPLETE = "The register is incomplete (registration is partly voluntary): no hit does not mean a body uses no algorithm.";
export const NOTE_MULTI = "An algorithm can have several values here, so the counts add up to more than totaal.";
export const NOTE_OVERLAP = "Groups with heeftOnderdelen count their whole tree of sub-organisations, whatever the other filters say, so groups overlap and can exceed totaal.";
export const NOTE_MINISTRY = "A ministry's tree holds its own and its agencies' algorithms; bodies related to a ministry are found with ministerie.";

export function noteFuzzy(zoek: string): string {
  return `NO EXACT MATCH for zoek "${zoek}": the register returned records with similar words instead. These results and counts are not evidence that a body uses it. Try one shorter or more common word.`;
}

export function notePastEnd(pagina: number, zoek: boolean): string {
  return `pagina ${pagina} is past the last page${zoek ? "; totaal is not reliable here, take it from pagina 1" : ""}.`;
}

/** What is left in a facet when the grouped field is itself filtered. */
export function noteFiltered(dim: GroupBy): string {
  return dim === "categorie" || dim === "impacttoets"
    ? `Filtered by ${dim}: the other groups are values that these same records also have.`
    : `Filtered by ${dim}: only the selected value is counted.`;
}
