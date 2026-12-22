/**
 * Which names of the register stand for an asked-for ingredient. It fails safe: besides the names the table gives, a
 * name of unknown content, a name nobody has judged yet and, for a food allergen, a substance of biological origin are
 * "unclear", so a registration with one is never called free of it. Text that is no supported ingredient matches the
 * names as written, which can only say what is listed, never what is not.
 */
import { ASSESSED } from "./assessed.ts";
import { INGREDIENTS, type Ingredient } from "./ingredients.ts";
import { haystack, words } from "./words.ts";

export const NOT_ASSESSED = "a name this version has not judged yet";
export const UNKNOWN_CONTENT = "its content is not given (flavour, ink, coating, mixture or unidentified name)";
export const BIOLOGICAL = "of biological origin: what it was made with is not given";

/** Name to mark: "?", "*" or none. */
const MARKS: ReadonlyMap<string, string> = new Map(
  ASSESSED.split("\n").map((line) => {
    const mark = line.startsWith("?") || line.startsWith("*") ? line.charAt(0) : "";
    return [line.slice(mark.length), mark];
  }),
);

const BY_NAME: ReadonlyMap<string, Ingredient> = new Map(INGREDIENTS.flatMap((i) => i.namen.map((n) => [n, i] as const)));

/** The Dutch name of every ingredient that "without" can be asked for. */
export const SUPPORTED: readonly string[] = INGREDIENTS.map((i) => i.namen[0] as string);

/** The words of an asked term: "pinda's" is "pindas", "E 171" is "e171". */
function key(term: string): string {
  return words(term.replace(/['’]s\b/gi, "s")).join(" ");
}

export function ingredient(term: string): Ingredient | undefined {
  return BY_NAME.get(key(term));
}

export type Role = "hulp" | "stof";

/** "has", the reason why it may, or undefined: not listed. The origin mark counts for an active substance only. */
export function classify(i: Ingredient, name: string, role: Role): "has" | { why: string } | undefined {
  if (i.has.includes(name)) return "has";
  const own = i.unclear?.find(([, names]) => names.includes(name))?.[0];
  if (own) return { why: own };
  const mark = MARKS.get(name);
  if (mark === undefined) return { why: NOT_ASSESSED };
  if (mark === "?") return { why: UNKNOWN_CONTENT };
  if (i.pattern?.[1].test(name)) return { why: i.pattern[0] };
  return mark === "*" && i.food && role === "stof" ? { why: BIOLOGICAL } : undefined;
}

export interface Matched {
  /** The term as asked. */
  term: string;
  /** The ingredient it was read as; undefined: only names holding the text itself were found. */
  als: string | undefined;
  /** Ids in the names that stand for the term. */
  ids: Set<number>;
  /** Ids that may or may not, each with the reason. */
  unclear: Map<number, string>;
}

/** The singular of a Dutch plural, so that "povidonen" is not only the name written in the plural. */
function singular(s: string): string {
  return s.length < 6 ? s : s.replace(/aten$/, "aat").replace(/en$/, "");
}

/** Free text: part of a name from 4 characters on, a whole word when shorter or when it is a number. */
function textTest(own: string): (name: string) => boolean {
  if (own.length >= 4 && !/\d/.test(own)) {
    const part = singular(own);
    return (name) => haystack(name).includes(part);
  }
  return (name) => haystack(name).includes(` ${own} `);
}

function matchText(term: string, names: readonly string[]): Matched {
  const own = key(term);
  const test = textTest(own);
  const out: Matched = { term, als: undefined, ids: new Set(), unclear: new Map() };
  if (own === "") return out;
  for (let id = 0; id < names.length; id++) if (test(names[id] as string)) out.ids.add(id);
  return out;
}

/** Which of `names`, excipients or active substances, stand for `term`. */
export function match(term: string, names: readonly string[], role: Role = "hulp"): Matched {
  const found = ingredient(term);
  if (!found) return matchText(term, names);
  const out: Matched = { term, als: found.namen[0], ids: new Set(), unclear: new Map() };
  for (let id = 0; id < names.length; id++) {
    const c = classify(found, names[id] as string, role);
    if (c === "has") out.ids.add(id);
    else if (c) out.unclear.set(id, c.why);
  }
  return out;
}
