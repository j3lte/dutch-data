/**
 * rdw_parking: what an area under general parking (PARKEREN) is, and when two registrations are the same site. The names
 * are the only signal: the NPR "Garage parkeren" flag and a height limit are set on surface lots too.
 */
import { fold } from "../../lib/closest.ts";
import { aliasPhrases, base, norm } from "../../lib/text.ts";

export type ParkeerKlasse = "test" | "anders" | "parkride" | "garage" | "terrein" | "onduidelijk";
/** The classes a soort can ask for. */
export type GevraagdeKlasse = Extract<ParkeerKlasse, "garage" | "parkride">;

/** Checked in this order, before the garage and lot words: a "Paraplugebied Garage Parkeren" is no garage. */
const RULES: readonly (readonly [ParkeerKlasse, RegExp])[] = [
  ["test", /\b(?:fictief\b|acceptatie\b|test)/i],
  ["anders", /camper|gehandicapt|paraplu|overkoepelend|betaald parkeren|voetganger|projectgebied|autorisatie/i],
  ["parkride", /\bP ?[+&] ?R\b|^PR /i],
];
const GARAGE = /garage|parkeerdak|parkeerdek|parkeerkelder/i;
const LOT = /terrein|parkeerplaats/i;

/** The usage ids of places with an entrance; every other usage is a zone. */
const SITE_USAGE: ReadonlySet<string> = new Set(["GARAGEP", "PARKRIDE", "CARPOOL", "TERREINP", "PARKEREN"]);

/** Whether an area (its usage ids, joined) is a place with an entrance. */
export function isSite(gebruik: string | null): boolean {
  return gebruik !== null && gebruik.split(", ").some((u) => SITE_USAGE.has(u));
}

/** The class of a PARKEREN area from its names (`areaname`, `areadesc`). Garage and lot words together: unclear. */
export function classifyParkeren(names: readonly (string | null)[]): ParkeerKlasse {
  const given = names.filter((n): n is string => n !== null);
  const rule = RULES.find(([, pattern]) => given.some((n) => pattern.test(n)));
  if (rule) return rule[0];
  const garage = given.some((n) => GARAGE.test(n));
  const lot = given.some((n) => LOT.test(n));
  if (garage === lot) return "onduidelijk";
  return garage ? "garage" : "terrein";
}

const PARENS = /\(([^()]*)\)/g;
const DIGITS = /^\s*\d+\s*$/;
const PARK_AND_RIDE = /\bp ?[+&] ?r\b/g;
const NOT_WORD = /[^a-z0-9]+/;
const GENERIC: ReadonlySet<string> = new Set(["parkeergarage", "garage", "parking", "pr", "station", "de", "het", "t", "en"]);

function words(s: string): string[] {
  return s.split(NOT_WORD).filter((w) => w !== "");
}

function matchesAt(all: readonly string[], part: readonly string[], at: number): boolean {
  return part.every((w, i) => all[at + i] === w);
}

/** `all` without the gemeente name at its start and at its end. */
function withoutPlace(all: readonly string[], place: readonly string[]): string[] {
  const n = place.length;
  const from = n > 0 && matchesAt(all, place, 0) ? n : 0;
  const rest = all.slice(from);
  return n > 0 && rest.length >= n && matchesAt(rest, place, rest.length - n) ? rest.slice(0, -n) : rest;
}

/**
 * The comparable core of a site name: "AMSTERDAM-Prins & Keizer" and "Garage Prins & Keizer (Amsterdam)" give the same
 * one. Parentheses only go when they hold the gemeente name or digits: "(boven)" and "(onder)" are two garages. Empty
 * when nothing but generic words is left, which must never merge.
 */
export function siteName(name: string, gemeente: string): string {
  const place = base(gemeente);
  const placeFold = fold(place);
  const plain = aliasPhrases(norm(name))
    .replace(PARENS, (all, inner: string) => (DIGITS.test(inner) || fold(inner) === placeFold ? " " : all))
    .replace(PARK_AND_RIDE, " pr ");
  return withoutPlace(
    words(plain).filter((w) => !GENERIC.has(w)),
    words(place).filter((w) => !GENERIC.has(w)),
  ).join(" ");
}
