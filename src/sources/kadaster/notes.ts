/** The fixed notes of an answer. A note is given only when it applies, and once. */

export const REGISTER_DATES =
  "Dates are those of the register, mostly the date of a document. They are not the date of building work or of a move. A changed area or use can be a correction, and the register does not say which.";
export const FILLED_2009 =
  "The register was filled in 2009-2011. The first row is what was registered then: it can have existed, or been used so, before its `vanaf`.";
export const PLACEHOLDER_AREA = "An area of 1 m2 is mostly a placeholder of the register, as an unknown area is. A step from it to a real area is not building work.";
export const UNKNOWN_DATE = "A `vanaf` of null means that the register has no date.";
export const UNKNOWN_BOUWJAAR = "A bouwjaar of null is unknown in the register (1005 in the BAG).";
export const USE_IS_NOT_PERMISSION = "`gebruiksdoelen` is the registered use. It says nothing about what is allowed there; that is in the omgevingsplan.";
export const SAME_DAY =
  "`wijzigingen` lists objects in the same building that changed on the same day. That is what the register shows; the BAG does not record a split or a merger.";
export const BENADERING = "The address is an approximate match of PDOK: check `object.adres`.";
export const FROM_BAG = "PDOK does not know this address as typed. It was found in the BAG itself and can be withdrawn or renamed.";
export const PDOK_DOWN = "PDOK's address search did not answer, so the BAG itself was searched. The address can be withdrawn or renamed.";
export const MORE_ADDRESSES = "Not every address with this number was looked at: there are more than 100.";
export const NEVER_BUILT = "Closed plans that were never built are registered as `Pand gesloopt` too.";

export function alone(dag: string): string {
  return `Nothing else in the building changed together with it on ${dag}. Changes registered on another day were not checked.`;
}

export function noKind(dag: string): string {
  return `Other objects in the building changed on ${dag} too, but not in a way that reads as a split, merger or replacement. Changes registered on another day were not checked.`;
}

export function incomplete(dag: string): string {
  return `The building holds too many objects to list, so what changed together on ${dag} was not worked out.`;
}

export function missing(dag: string): string {
  return `The object itself is not in the list of its building on ${dag}, so what changed together with it was not worked out.`;
}

export function someBuildings(dag: string, read: number, all: number): string {
  return `What changed together on ${dag} was looked for in ${read} of its ${all} buildings only.`;
}

export function planned(ids: readonly string[]): string {
  return `Planned objects in the same building on the day it was withdrawn: ${ids.join(", ")}.`;
}

const MAX_NAMED = 5;

function listed(ids: readonly string[]): string {
  const meer = ids.length - MAX_NAMED;
  return `${ids.slice(0, MAX_NAMED).join(", ")}${meer > 0 ? ` and ${meer} more` : ""}`;
}

export function moreObjects(id: string, status: string, others: readonly string[]): string {
  return `${others.length + 1} objects have this address. The answer follows ${id} ("${status}"). The others: ${listed(others)}.`;
}

export function otherDocument(dag: string, ids: readonly string[]): string {
  return `Also changed in the building on ${dag}, under another document: ${listed(ids)}.`;
}

export function sameName(followed: string, others: readonly string[]): string {
  return `Other streets in the register have this name too: ${others.join(", ")}. The answer follows ${followed}.`;
}

export function otherPlaces(followed: string, others: readonly string[]): string {
  return `The same street name is found in: ${others.join("; ")}. The answer follows ${followed}.`;
}

export function leftOut(n: number, what: string): string {
  return `${n} more ${what} were left out.`;
}

/** What an end status means; undefined for a status that is none. */
export function ended(soort: string, id: string, status: string, vanaf: string | null, tot: string | null = null): string | undefined {
  const period = `${vanaf ? ` from ${vanaf}` : ""}${tot ? ` until ${tot}` : ""}`;
  if (status.includes("ten onrechte")) return `The ${soort} ${id} was registered by mistake ("${status}"${period}).`;
  if (status.startsWith("Niet gerealiseerd")) return `The ${soort} ${id} was planned and never built ("${status}"${period}).`;
  if (!/ingetrokken|gesloopt/.test(status)) return undefined;
  return `The ${soort} ${id} has the status "${status}"${period}. The other values of that row are the last registered ones.`;
}

export function inResearch(soort: string, id: string, kenmerken: readonly string[]): string {
  return `The municipality doubts ${kenmerken.join(", ")} of the ${soort} ${id} (in onderzoek).`;
}

export function beforeHistory(start: string, datum: string): string {
  return `The history in the register starts on ${start}. That says nothing about whether it existed on ${datum}.`;
}

export function statusOn(datum: string, status: string): string {
  return `On ${datum} the register had it as "${status}".`;
}

export function otherObject(datum: string): string {
  return `On ${datum} the address belonged to another object: see \`opDatum.eerderObject\`.`;
}

export function noVersion(datum: string): string {
  return `The register has no version of it that counted on ${datum}.`;
}

export function otherAddress(datum: string, adres: string, asked: boolean): string {
  return `On ${datum} the main address of the object was ${adres}${asked ? ", not the asked one" : ""}.`;
}

export function otherNumber(datum: string, id: string): string {
  return `On ${datum} the address had another nummeraanduiding (${id}) in the register.`;
}

export function atPostcode(street: string, nummer: string, postcode: string): string {
  return `The BAG has ${street} ${nummer} at ${postcode}.`;
}

export function nothingNow(pand: string, pct: number): string {
  return `The register has no pand that covers ${pct} % or more of the footprint of ${pand} now. That does not say what is there instead (a street, a garden, water).`;
}

export function noFootprint(pand: string, why: "geen geometrie" | "te groot"): string {
  const reason = why === "te groot" ? "its box is larger than the API searches" : "the register has no geometry for it";
  return `The footprint of ${pand} was not searched: ${reason}.`;
}

export function cutFootprint(pand: string): string {
  return `The box around ${pand} holds more panden than one page, so the list of panden on its footprint can be incomplete.`;
}
