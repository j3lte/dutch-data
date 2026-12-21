/**
 * Source-agnostic names of Dutch government bodies: the abbreviations people use ("UWV", "Ministerie van BZK"), the
 * other spellings of a gemeente, provincie or waterschap, and the names that share a word with one that matched
 * nothing. All on `words`-normalised names.
 */
import { words } from "./prefix-pick.ts";
import { placeAlias } from "./text.ts";

/**
 * Abbreviations people use → the register's name (as `words` normalises it), for bodies whose registered name does not
 * hold the abbreviation. "acm" would otherwise find nothing, and "ocw" the Inspectie van het Onderwijs (OCW).
 */
export const ABBREVIATIONS: ReadonlyMap<string, string> = new Map(Object.entries({
  uwv: "uitvoeringsinstituut werknemersverzekeringen",
  svb: "sociale verzekeringsbank",
  duo: "dienst uitvoering onderwijs",
  rvo: "rijksdienst voor ondernemend nederland",
  rvig: "rijksdienst voor identiteitsgegevens",
  rvb: "rijksvastgoedbedrijf",
  rws: "rijkswaterstaat",
  acm: "autoriteit consument en markt",
  ap: "autoriteit persoonsgegevens",
  cbs: "centraal bureau voor de statistiek",
  cbr: "centraal bureau rijvaardigheidsbewijzen",
  cjib: "centraal justitieel incassobureau",
  coa: "centraal orgaan opvang asielzoekers",
  dji: "dienst justitiele inrichtingen",
  dnb: "de nederlandsche bank",
  knmi: "koninklijk nederlands meteorologisch instituut",
  kvk: "kamer van koophandel",
  ncsc: "nationaal cyber security centrum",
  nfi: "nederlands forensisch instituut",
  nipv: "nederlands instituut publieke veiligheid",
  rivm: "rijksinstituut voor volksgezondheid en milieu",
  igj: "inspectie gezondheidszorg en jeugd",
  az: "ministerie van algemene zaken",
  bz: "ministerie van buitenlandse zaken",
  bzk: "ministerie van binnenlandse zaken en koninkrijksrelaties",
  ez: "ministerie van economische zaken en klimaat",
  ezk: "ministerie van economische zaken en klimaat",
  ienw: "ministerie van infrastructuur en waterstaat",
  "i w": "ministerie van infrastructuur en waterstaat",
  jenv: "ministerie van justitie en veiligheid",
  "j v": "ministerie van justitie en veiligheid",
  lnv: "ministerie van landbouw natuur en voedselkwaliteit",
  lvvn: "ministerie van landbouw natuur en voedselkwaliteit",
  ocw: "ministerie van onderwijs cultuur en wetenschap",
  szw: "ministerie van sociale zaken en werkgelegenheid",
  vro: "ministerie van volkshuisvesting en ruimtelijke ordening",
  vws: "ministerie van volksgezondheid welzijn en sport",
}));

const MINISTRY_WORD = /^ministerie (?:van )?/;
const TRAILING_PARENS = /\s*\([^()]*\)\s*$/;

/** A name without an addition in brackets, as `words`: "Dienst Uitvoering Onderwijs (DUO)" → "dienst uitvoering onderwijs". */
export function bareName(name: string): string {
  return words(name.replace(TRAILING_PARENS, ""));
}

/** The full name behind an abbreviation ("uwv", also "ministerie van bzk"), given as `words`; undefined when it is none. */
export function expandAbbreviation(q: string, table: ReadonlyMap<string, string> = ABBREVIATIONS): string | undefined {
  const own = table.get(q);
  if (own !== undefined) return own;
  const short = q.replace(MINISTRY_WORD, "");
  const ministry = short === q ? undefined : table.get(short);
  return ministry?.startsWith("ministerie ") ? ministry : undefined;
}

/** Registers write "Den Haag" where `placeAlias` goes to the official 's-Gravenhage. */
const REGISTER_PLACE: Readonly<Record<string, string>> = { "s gravenhage": "den haag", "the hague": "den haag" };
const KIND = /^(gemeente|provincie) (.+)$/;
export const WATER_BOARD_PREFIXES = ["waterschap", "hoogheemraadschap", "wetterskip"] as const;
const WATER_KIND = /^(?:waterschap|hoogheemraadschap|wetterskip) (.+)$/;

function placeNames(place: string): string[] {
  const alias = placeAlias(place);
  return [REGISTER_PLACE[place], alias === undefined ? undefined : words(alias)].filter((x) => x !== undefined);
}

/** Other names of the same place or water board as `typed` (given as `words`), without `typed` itself. */
export function placeVariants(typed: string): string[] {
  const [, kind, place] = KIND.exec(typed) ?? [];
  const water = WATER_KIND.exec(typed)?.[1];
  return [
    ...placeNames(typed),
    ...(kind === undefined || place === undefined ? [] : placeNames(place).map((p) => `${kind} ${p}`)),
    ...(water === undefined ? [] : WATER_BOARD_PREFIXES.map((w) => `${w} ${water}`)),
  ];
}

/** Words that say what kind of body it is, not which one: useless for "did you mean". */
const GENERIC = new Set(["gemeente", "gemeenten", "provincie", "ministerie", "waterschap", "hoogheemraadschap", "dienst", "stichting", "organisatie", "regeling", "gemeenschappelijke", "nederland", "nederlandse", "nationaal", "centraal", "bureau", "instituut", "autoriteit", "inspectie", "veiligheidsregio", "omgevingsdienst", "regio", "regionale", "voor", "zaken"]);

/** The items whose name shares a distinctive word with one of the variants. */
export function sharingAWord<T>(variants: readonly string[], items: readonly T[], nameOf: (item: T) => string): T[] {
  const need = new Set(variants.flatMap((q) => q.split(" ")).filter((w) => w.length >= 4 && !GENERIC.has(w)));
  return items.filter((item) => words(nameOf(item)).split(" ").some((w) => need.has(w)));
}

/** The result of the first variant that has one. */
export function firstOf<T>(variants: readonly string[], find: (q: string) => T | undefined): T | undefined {
  for (const q of variants) {
    const hit = find(q);
    if (hit !== undefined) return hit;
  }
  return undefined;
}
