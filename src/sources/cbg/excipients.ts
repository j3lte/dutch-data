/**
 * Which excipient names an asked-for excipient stands for. The file lists substance names, not allergens: gluten comes
 * in as wheat starch, peanut as arachide oil. People with an allergy read the answer, so a term errs on the side of
 * matching more, the matched names are shown, and a term that matches nothing is an error.
 */
import { haystack, words } from "./words.ts";

interface Term {
  /** Parts of a name. */
  parts?: readonly string[];
  /** Whole words of a name. */
  exact?: readonly string[];
  /** Names that may hide it: they contain `name` and none of `unless`. */
  unclear?: { name: string; unless: readonly string[] };
}

const LECITHIN = { name: "lecithine", unless: ["soja", "soya", " ei "] };
const STARCH = { name: "zetmeel", unless: ["mais", "aardappel", "rijst", "erwt", "tapioca"] };
const GLUTEN: Term = { parts: ["gluten", "tarwe", "gerst", "rogge"], unclear: STARCH };
const WHEAT: Term = { parts: ["tarwe"], unclear: STARCH };
const MILK: Term = { parts: ["lactose", "melk eiwit", "melkeiwit", "casein"] };
const SOY: Term = { parts: ["soja", "soya"], unclear: LECITHIN };
const EGG: Term = { exact: ["ei", "eieren"], parts: ["ovalbumine", "eigeel"], unclear: LECITHIN };
const PEANUT: Term = { parts: ["arachide", "pinda"] };
const PARABENS: Term = { parts: ["hydroxybenzo", "paraben"] };
const SUGAR: Term = { parts: ["suiker", "saccharose", "glucose", "fructose"] };
const ALCOHOL: Term = { exact: ["ethanol"] };
const GELATIN: Term = { parts: ["gelatine"] };
const LANOLIN: Term = { parts: ["wolvet", "lanoline"] };
const SULFITE: Term = { parts: ["sulfiet"] };
const FISH: Term = { exact: ["vis"], parts: ["visolie", "levertraan"] };

const TERMS: ReadonlyMap<string, Term> = new Map(Object.entries({
  gluten: GLUTEN,
  melk: MILK,
  koemelk: MILK,
  milk: MILK,
  melksuiker: { parts: ["lactose"] },
  soja: SOY,
  soya: SOY,
  soy: SOY,
  ei: EGG,
  egg: EGG,
  pinda: PEANUT,
  peanut: PEANUT,
  paraben: PARABENS,
  parabens: PARABENS,
  parabenen: PARABENS,
  suiker: SUGAR,
  sugar: SUGAR,
  alcohol: ALCOHOL,
  gelatin: GELATIN,
  tarwe: WHEAT,
  wheat: WHEAT,
  sulfiet: SULFITE,
  sulfieten: SULFITE,
  sulfite: SULFITE,
  sulfites: SULFITE,
  vis: FISH,
  fish: FISH,
  lanoline: LANOLIN,
  lanolin: LANOLIN,
  aspartame: { parts: ["aspartaam"] },
  soybean: SOY,
}));

export interface Matched {
  /** The terms as asked. */
  term: string;
  /** Ids in the excipient (or substance) names that stand for the term. */
  ids: Set<number>;
  /** Ids that may or may not. */
  unclear: Set<number>;
}

/** The singular of a Dutch plural, so that "benzoaten" is not only the name written in the plural. */
function singular(s: string): string {
  return s.length < 6 ? s : s.replace(/aten$/, "aat").replace(/en$/, "");
}

/** A free term: part of a name from 4 characters on, a whole word when shorter or when it is a number. */
function freeTerm(own: string): Term {
  if (own.length >= 4 && !/\d/.test(own)) return { parts: [singular(own)] };
  return { exact: [own] };
}

function matches(hay: string, t: Term): boolean {
  return (t.parts?.some((p) => hay.includes(p)) ?? false) || (t.exact?.some((w) => hay.includes(` ${w} `)) ?? false);
}

function mayHide(hay: string, t: Term): boolean {
  return t.unclear !== undefined && hay.includes(t.unclear.name) && !t.unclear.unless.some((u) => hay.includes(u));
}

/** Which of `names` stand for `term`. */
export function match(term: string, names: readonly string[]): Matched {
  const key = words(term).join(" ");
  const t = TERMS.get(key) ?? freeTerm(key);
  const out: Matched = { term, ids: new Set(), unclear: new Set() };
  if (key === "") return out;
  for (let id = 0; id < names.length; id++) {
    const hay = haystack(names[id] as string);
    if (matches(hay, t)) out.ids.add(id);
    else if (mayHide(hay, t)) out.unclear.add(id);
  }
  return out;
}

/** A term with no matching name is fine when it is a known one: the register simply has none. */
export function isKnown(term: string): boolean {
  return TERMS.has(words(term).join(" "));
}
