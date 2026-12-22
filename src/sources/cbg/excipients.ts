/**
 * Which excipient names of the register stand for an asked-for allergen. The file lists substance names, not allergens:
 * gluten comes in as wheat starch, peanut as arachide oil. People with an allergy read the answer, so a name that does
 * not say where it comes from (maltodextrin, lecithin) is "unclear": such a registration is never called "without".
 *
 * The entries follow the excipients with a known effect in the annex to the European Commission guideline "Excipients
 * in the labelling and package leaflet of medicinal products for human use" (EMA/CHMP/302620/2017 Rev. 2, revised
 * 2022): arachis oil, aspartame, azo colours, benzalkonium, benzoic acid, benzyl alcohol, castor oil, ethanol,
 * fructose, galactose, glucose, lactose, parahydroxybenzoates, phenylalanine, propylene glycol, sesame oil, sorbic
 * acid, sorbitol, soya oil, sucrose, sulphites, wheat starch, wool fat.
 * https://www.ema.europa.eu/en/documents/scientific-guideline/annex-european-commission-guideline-excipients-labelling-package-leaflet-medicinal-products-human-use-sante-2017-11668-revision-2_en.pdf
 * Milk, egg, fish, tree nuts and gelatin are not in that annex; they are food allergens people ask for. The names were
 * checked against all 1 436 distinct excipient names of the register file of 2026-12-09.
 */
import { haystack, words } from "./words.ts";

interface Unclear {
  /** Parts of a name that does not say its origin. */
  names: readonly string[];
  /** Parts that show the origin is another one. */
  unless: readonly string[];
  why: string;
}

interface Term {
  /** Parts of a name. */
  parts?: readonly string[];
  /** Whole words of a name. */
  exact?: readonly string[];
  /** Parts that take a match back. */
  except?: readonly string[];
  unclear?: readonly Unclear[];
}

const PLANT_OIL: Unclear = { names: ["plantaardige olie", "plantaardige vetten", "vegetable oil"], unless: [], why: "a vegetable oil of an unnamed plant" };
const LECITHIN: Unclear = { names: ["lecithine"], unless: ["soja", "soya", " ei "], why: "lecithin of unnamed origin may come from soya or egg" };
const STARCH: Unclear = {
  names: ["zetmeel", "starch", "dextrine"],
  unless: ["mais", "aardappel", "rijst", "erwt", "tapioca", "potato", "rice", "not from wheat", "cyclodextrin"],
  why: "starch or dextrin of an unnamed plant may come from wheat",
};
const GELATIN_ORIGIN: Unclear = { names: [" gelatine"], unless: ["varken", "rund"], why: "gelatin of unnamed origin may come from fish" };
const MILK_FLAVOUR: Unclear = { names: ["roomsmaak", "butter", "toffee", "cream", "creme", "chocola"], unless: [], why: "a flavour named after a dairy product, its content not given" };

const OAT_FLAVOUR: Unclear = { names: ["haverstroo"], unless: [], why: "an oat straw flavouring, its gluten content not given" };
const HONEY_FLAVOUR: Unclear = { names: ["honing"], unless: [], why: "a honey flavouring, its sugar content not given" };
const SUGAR_ESTER: Unclear = { names: ["saccharose", "sucrose"], unless: [], why: "a sugar ester (emulsifier), not sugar itself" };
const POLYDEXTROSE: Unclear = { names: ["polydextrose"], unless: [], why: "polydextrose holds a little free sugar" };
/** Flavourings and substances only made from a sugar: not the sugar itself. */
const NOT_A_SUGAR = ["smaakstof", "polydextrose", "lauraat", "stearaat", "palmitaat", "methyl glucose", "polyoxyethyleen"];
const WHEAT: Term = { parts: ["tarwe", "wheat", "spelt"], except: ["not from wheat"], unclear: [STARCH] };
const GLUTEN: Term = { parts: ["gluten", "tarwe", "wheat", "spelt", "gerst", "rogge", "haver", "mout"], except: ["not from wheat", "haverstroo"], unclear: [STARCH, OAT_FLAVOUR] };
const MILK: Term = { parts: ["lactose", "melk eiwit", "melkeiwit", "melkpoeder", "casein"], exact: ["melk", "wei"], unclear: [MILK_FLAVOUR] };
const SOY: Term = { parts: ["soja", "soya"], unclear: [LECITHIN, PLANT_OIL] };
const EGG: Term = { exact: ["ei", "eieren"], parts: ["ovalbumine", "eigeel", "kippenei", "lysozym"], unclear: [LECITHIN] };
const PEANUT: Term = { parts: ["arachide", "pinda", "aardnoot"], unclear: [PLANT_OIL] };
const SESAME: Term = { parts: ["sesam"], unclear: [PLANT_OIL] };
const NUTS: Term = { parts: ["amandel", "hazelnoot", "walnoot", "cashew", "pistache", "macadamia", "pecan", "paranoot"], unclear: [PLANT_OIL] };
const FISH: Term = { exact: ["vis"], parts: ["visolie", "visgelatine", "levertraan"], unclear: [GELATIN_ORIGIN] };
const PARABENS: Term = { parts: ["hydroxybenzo", "paraben"] };
const SULFITE: Term = { parts: ["sulfiet", "zwaveldioxide"] };
const BENZOATE: Term = { parts: ["benzoezuur", "natriumbenzoaat", "kaliumbenzoaat", "calciumbenzoaat"] };
const SORBATE: Term = { parts: ["sorbinezuur", "kaliumsorbaat", "natriumsorbaat", "calciumsorbaat"] };
const AZO: Term = { parts: ["tartrazine", "zonnegeel", "azorubine", "amarant", "ponceau", "briljantzwart", "allurarood", "pigment rood"], exact: ["e102", "e110", "e122", "e123", "e124", "e129", "e151"] };
// fructose intolerance: the annex counts sorbitol as a source of fructose, and sucrose splits into it
const FRUCTOSE: Term = { parts: ["fructose", "saccharose", "sucrose", "suiker", "sorbitol", "honing"], except: NOT_A_SUGAR, unclear: [HONEY_FLAVOUR, SUGAR_ESTER] };
const SUCROSE: Term = { parts: ["saccharose", "sucrose", "suiker"], except: NOT_A_SUGAR, unclear: [SUGAR_ESTER] };
const GLUCOSE: Term = { parts: ["glucose", "dextrose", "suiker"], except: NOT_A_SUGAR, unclear: [POLYDEXTROSE] };
const SUGAR: Term = { parts: ["suiker", "saccharose", "sucrose", "glucose", "fructose", "dextrose", "honing", "maltose"], except: NOT_A_SUGAR, unclear: [HONEY_FLAVOUR, SUGAR_ESTER, POLYDEXTROSE] };
const CASTOR: Term = { parts: ["castorolie", "ricinus", "ricinol"] };
const LANOLIN: Term = { parts: ["wolvet", "wolalcohol", "lanoline"] };
const ONLY = (...parts: string[]): Term => ({ parts });

/** Every supported name, Dutch and English. */
const TERMS: ReadonlyMap<string, Term> = new Map(Object.entries({
  gluten: GLUTEN,
  coeliakie: GLUTEN,
  tarwe: WHEAT,
  wheat: WHEAT,
  lactose: ONLY("lactose"),
  melksuiker: ONLY("lactose"),
  melk: MILK,
  koemelk: MILK,
  milk: MILK,
  soja: SOY,
  soya: SOY,
  soy: SOY,
  soybean: SOY,
  ei: EGG,
  egg: EGG,
  pinda: PEANUT,
  peanut: PEANUT,
  arachide: PEANUT,
  sesam: SESAME,
  sesame: SESAME,
  noten: NUTS,
  nuts: NUTS,
  vis: FISH,
  fish: FISH,
  // a word start: "gepregelatineerd" (pregelatinised starch) is no gelatin
  gelatine: ONLY(" gelatine"),
  gelatin: ONLY(" gelatine"),
  lanoline: LANOLIN,
  lanolin: LANOLIN,
  wolvet: LANOLIN,
  paraben: PARABENS,
  parabens: PARABENS,
  parabenen: PARABENS,
  sulfiet: SULFITE,
  sulfieten: SULFITE,
  sulfite: SULFITE,
  sulfites: SULFITE,
  benzoezuur: BENZOATE,
  benzoaat: BENZOATE,
  benzoaten: BENZOATE,
  benzoates: BENZOATE,
  benzylalcohol: ONLY("benzylalcohol", "benzyl alcohol"),
  benzalkonium: ONLY("benzalkonium"),
  sorbinezuur: SORBATE,
  sorbaat: SORBATE,
  propyleenglycol: ONLY("propyleenglycol"),
  alcohol: { exact: ["ethanol"] },
  ethanol: { exact: ["ethanol"] },
  azokleurstoffen: AZO,
  azo: AZO,
  aspartaam: ONLY("aspartaam"),
  aspartame: ONLY("aspartaam"),
  fenylalanine: ONLY("fenylalanine", "aspartaam"),
  phenylalanine: ONLY("fenylalanine", "aspartaam"),
  suiker: SUGAR,
  sugar: SUGAR,
  saccharose: SUCROSE,
  sucrose: SUCROSE,
  glucose: GLUCOSE,
  fructose: FRUCTOSE,
  galactose: ONLY("galactose", "lactose"),
  sorbitol: { parts: ["sorbitol"], except: ["polyoxyethyleen"] },
  ricinusolie: CASTOR,
  wonderolie: CASTOR,
}));

export const SUPPORTED: readonly string[] = [...TERMS.keys()];

export interface Matched {
  /** The term as asked. */
  term: string;
  /** False: not in the table, so only names holding the text itself were found. */
  known: boolean;
  /** Ids in the excipient (or substance) names that stand for the term. */
  ids: Set<number>;
  /** Ids that may or may not, each with the reason. */
  unclear: Map<number, string>;
  /** The reasons of the term's unclear names, joined. */
  why: string | undefined;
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

function includesAny(hay: string, parts: readonly string[] | undefined): boolean {
  return parts?.some((p) => hay.includes(p)) ?? false;
}

function matches(hay: string, t: Term): boolean {
  const found = includesAny(hay, t.parts) || (t.exact?.some((w) => hay.includes(` ${w} `)) ?? false);
  return found && !includesAny(hay, t.except);
}

function mayHide(hay: string, t: Term): string | undefined {
  return t.unclear?.find((u) => includesAny(hay, u.names) && !includesAny(hay, u.unless))?.why;
}

/** Which of `names` stand for `term`. */
export function match(term: string, names: readonly string[]): Matched {
  const key = words(term).join(" ");
  const known = TERMS.get(key);
  const t = known ?? freeTerm(key);
  const why = t.unclear?.map((u) => u.why).join("; ");
  const out: Matched = { term, known: known !== undefined, ids: new Set(), unclear: new Map(), why };
  if (key === "") return out;
  for (let id = 0; id < names.length; id++) {
    const hay = haystack(names[id] as string);
    if (matches(hay, t)) {
      out.ids.add(id);
      continue;
    }
    const reason = mayHide(hay, t);
    if (reason) out.unclear.set(id, reason);
  }
  return out;
}

/** A term with no matching name is fine when it is a known one: the register simply has none. */
export function isKnown(term: string): boolean {
  return TERMS.has(words(term).join(" "));
}
