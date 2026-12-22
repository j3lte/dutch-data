/**
 * A typed gemeente or woonplaats against the names the register has. Namesakes carry a province in brackets
 * ("Bergen (NH)", "Bergen (L)", "Hengelo (Gld)"), and woonplaats names come in more than one spelling.
 */
import { fold } from "../../lib/closest.ts";
import { base, placeAlias } from "../../lib/text.ts";

/** `unfit`: the name exists, the typed province fits none of the places. */
export type PlaceMatch = { names: string[]; also?: string[] } | { ambiguous: string[] } | { unfit: string[] };

/** What people write after a namesake for the bracketed abbreviation. */
const PROVINCE_WORDS: ReadonlyMap<string, readonly string[]> = new Map(Object.entries({
  nh: ["noordholland"],
  l: ["limburg", "lb", "li"],
  o: ["overijssel", "ov"],
  gld: ["gelderland"],
  nb: ["noordbrabant", "brabant"],
}));

const QUALIFIER = /\s*\(([^)]*)\)\s*$|\s+(L)$/;
const TYPE_WORD = /^(gemeente|woonplaats)\s+/i;

/** The whole name folded, aliases applied ("Den Haag" → "sgravenhage"). */
function wholeKey(s: string): string {
  return fold(placeAlias(s) ?? s);
}

/** Every way to write a namesake with its province: "bergennh", "bergennoordholland". */
function qualifiedKeys(name: string): string[] {
  const m = QUALIFIER.exec(name);
  if (!m) return [];
  const stem = fold(name.slice(0, m.index));
  const tag = fold(m[1] ?? m[2] ?? "");
  return [tag, ...(PROVINCE_WORDS.get(tag) ?? [])].map((t) => `${stem}${t}`);
}

/** The name without its bracket or its tail after a comma ("Nuenen, Gerwen en Nederwetten"). */
function stems(name: string): string[] {
  const bare = QUALIFIER.exec(name);
  const stem = bare ? name.slice(0, bare.index) : name;
  const first = stem.split(",")[0] as string;
  return [fold(base(stem)), ...(first === stem ? [] : [fold(first)])];
}

function related(names: readonly string[], all: readonly string[], key: string): string[] {
  const taken = new Set(names);
  return all.filter((n) => !taken.has(n) && stems(n)[0] === key);
}

/**
 * The register names meant by `input`: the exact name (in every spelling), else the namesake with the typed province,
 * else the one name it is the stem of. Two places under one stem are ambiguous; an exact name lists its namesakes.
 * A typed province that fits no place is never dropped.
 */
export function matchPlace(input: string, all: readonly string[]): PlaceMatch | undefined {
  const typed = input.trim().replace(TYPE_WORD, "");
  if (!fold(typed)) return undefined;
  const key = wholeKey(typed);
  const exact = all.filter((n) => wholeKey(n) === key);
  if (exact.length) return { names: exact, also: related(exact, all, key) };
  const qualified = all.filter((n) => qualifiedKeys(n).includes(fold(typed)));
  if (qualified.length) return { names: qualified };
  const stem = fold(base(typed));
  const found = all.filter((n) => stems(n).includes(stem));
  if (!found.length) return undefined;
  if (QUALIFIER.test(typed)) return { unfit: found };
  return new Set(found.map(wholeKey)).size === 1 ? { names: found } : { ambiguous: found };
}
