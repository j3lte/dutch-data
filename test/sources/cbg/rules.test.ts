/**
 * The table against every assessed name, and the names the second review found wrong. A name with a telling part is
 * never "not listed" for the ingredient it tells of, unless it stands on the exception list with its reason.
 */
import { describe, expect, test } from "bun:test";
import { ASSESSED } from "../../../src/sources/cbg/assessed.ts";
import { classify, ingredient, SUPPORTED, type Role } from "../../../src/sources/cbg/excipients.ts";
import { INGREDIENTS } from "../../../src/sources/cbg/ingredients.ts";

const NAMES = ASSESSED.split("\n").map((l) => l.replace(/^[?*]/, ""));

/** "has", "unclear" or "no". As an excipient, so that the origin mark of a substance does not hide a gap. */
function of(term: string, name: string, role: Role = "hulp"): string {
  const found = ingredient(term);
  if (!found) throw new Error(`not supported: ${term}`);
  const c = classify(found, name, role);
  return c === "has" ? "has" : c ? "unclear" : "no";
}

/** Per ingredient: the telling parts of a name. */
const TELLING: Readonly<Record<string, RegExp>> = {
  gluten: /TARWE|WHEAT|GERST|BARLEY|\bROGGE\b|GLUTEN|TRITIC|CARAMEL/,
  lactose: /LACT|MELKSUIKER/,
  melk: /\bMELK|MILK|CASE[IÏ]|LACT|\bLAC\b|WHEY|\bWEI-/,
  soja: /SOJA|SOYA|\bSOY\b|TOCOFER|TOCOPHER/,
  ei: /\bEI\b|\bEGG|KIPPEN|CHICKEN|OVALB|INFLUENZAVACCIN|ACHTIGE STAM/,
  pinda: /ARACH|PINDA|PEANUT/,
  sesam: /SESAM/,
  noten: /AMANDEL|ALMOND|HAZEL|ANACARD|CASHEW|WALNOOT|KOKOS|\bCOCO|COCAMI|COCOAAT|COCOYL/,
  vis: /\bVIS|FISH|IECORIS|ZALM|SALMON\b|OMEGA-3|PROTAMINE/,
  gelatine: /GELATIN/,
  varkensgelatine: /GELATIN.*VARKEN/,
  rundergelatine: /GELATIN.*RUND/,
  lanoline: /WOLVET|LANOLIN|WOLALCOHOL/,
  parabenen: /PARABEEN|PARABENEN|HYDROXYBENZOAAT/,
  sulfiet: /SULFIET|SULPHITE|SULFITE|BISULF|ZWAVELDIOXIDE|THIOSUL|THIOSULF/,
  benzoaat: /BENZOAAT|BENZOATE|BENZOË|BENZOIC|BENZOYLPEROX/,
  benzylalcohol: /BENZYLALCOHOL|BENZYL ALCOHOL|BENZYLBENZOAAT/,
  benzalkonium: /BENZALKON|CETRIM|MIRIPIR|CETALKON|BENZODODEC/,
  sorbinezuur: /SORBINE|SORBIC|SORBAAT|SORBATE/,
  propyleenglycol: /PROPYLEENGLYCOL|PROPYLENE GLYCOL|PROPAANDIOL/,
  alcohol: /\bETHANOL|TINCT|ELIXER|FLUIDUM|\bPHOSAL/,
  azokleurstoffen: /TARTRAZ|ZONNEGEEL|PONCEAU|ALLURA|AZORUB|SALAZIN|DISPERS BLAUW|\bAZO/,
  aspartaam: /ASPARTAAM|ASPARTAME/,
  saccharine: /SACCHARINE|SACCHARIN\b|SACCHAROIDE/,
  fenylalanine: /FENYLALANIN|PHENYLALAN|ASPARTAAM|CASE[IÏ]|MELK EIWIT|GELATIN|ALBUMINE/,
  suiker: /SACCHAROSE|SUCROSE|SUIKER|SUCRO|HONING|GLUCOSE|FRUCTOSE|MALTOSE|LACTULOSE|LACTITOL/,
  saccharose: /SACCHAROSE|SUCROSE|SUIKER|SUCRO|HONING/,
  glucose: /GLUCOSE|LACTOSE|MALTOSE|SACCHAROSE|SUCROSE|ISOMALT|MALTITOL|LACTULOSE|LACTITOL|DEXTRA|\bMEDIUM/,
  fructose: /FRUCTOSE|SORBITOL|ISOMALT|MALTITOL|LACTITOL|LACTULOSE|SACCHAROSE|SUCROSE|POLYDEXTROSE/,
  galactose: /GALACTOSE|LACTOSE|LACTULOSE|LACTITOL|LACTOBION/,
  sorbitol: /SORBITOL|ISOMALT|MALTITOL|LACTITOL|POLYDEXTROSE/,
  ricinusolie: /\bRICIN|CASTOR|MACROGOLGLYCEROL(HYDROXYSTEARAAT|RICINOLEAAT)/,
  titaandioxide: /TITAN|TITAAN/,
};

/** Names with a telling part that do not hold the ingredient, per ingredient, with the reason. */
const EXCEPT: Readonly<Record<string, readonly (readonly [RegExp, string])[]>> = {
  gluten: [[/NOT FROM WHEAT/, "says it is not from wheat"]],
  lactose: [[/LACTAAT|LACTATE|LACTYL|MELKZUUR|LACTICUM|LACTIDE/, "lactic acid, its salts and polymers, not milk sugar"], [/LACTROMETAMOL/, "ketorolac trometamol"], [/LACTOBACILL/, "a bacterium, unclear only as a substance"], [/LACTON|PROLACTIN|GALACTOSIDASE|LACTAM/, "another compound"]],
  melk: [[/LACTAAT|LACTATE|LACTYL|MELKZUUR|LACTICUM|LACTIDE/, "lactic acid, its salts and polymers"], [/LACTROMETAMOL/, "ketorolac trometamol"], [/LACTOBACILL/, "a bacterium, unclear only as a substance"], [/LACTON|PROLACTIN|GALACTOSIDASE|LACTAM|GALACTOSE\b/, "another compound"]],
  noten: [[/COCARBOXYLASE|COCAÏNE|\?/, "not coconut"]],
  vis: [[/VISC(UM|O)|VISNAGA|VISMODEGIB/, "a plant or another compound"], [/VARKEN/, "pork"]],
  sulfiet: [[/METHYLSULF|THIOSULFONAAT/, "another compound"]],
  gelatine: [[/PREGELATIN/, "pregelatinised starch holds no gelatin"]],
  benzoaat: [[/HYDROXYBENZOAAT/, "a paraben, asked under parabenen"]],
  sorbinezuur: [[/POLYSORBAAT|ADSORBATE/, "a sorbitan ester or an adsorbate"]],
  azokleurstoffen: [[/MESALAZINE/, "has no azo bond"]],
  propyleenglycol: [[/DIPROPYLEENGLYCOL/, "another compound"]],
  sorbitol: [[/ISOMALTULOSE|DERISOMALTOSE/, "sugars without sorbitol"]],
  suiker: [[/GLUCOSE \(18F\)|FLUDEOXY|FRUCTOSE VRIJ|SUIKERVRIJ/, "no sugar in it"]],
  glucose: [[/GLUCOSE \(18F\)|FLUDEOXY/, "a tracer, not sugar"]],
  fructose: [[/FRUCTOSE VRIJ/, "says it is free of fructose"], [/DERISOMALTOSE/, "a glucose chain"]],
  fenylalanine: [[/PREGELATIN/, "pregelatinised starch holds no gelatin"]],
  alcohol: [[/ETHANOLAMINE|ETHANOLSULF/, "another compound"], [/TINCTORIA/, "a species name"]],
  galactose: [],
};

const excepted = (term: string, name: string) => (EXCEPT[term] ?? []).some(([rx]) => rx.test(name));

describe("rules over every assessed name", () => {
  test("every ingredient has its telling parts", () => {
    expect(Object.keys(TELLING).sort()).toEqual([...SUPPORTED].sort());
  });

  test.each(Object.keys(TELLING))("%s: no name with a telling part is 'not listed'", (term) => {
    const tells = TELLING[term] as RegExp;
    const missed = NAMES.filter((n) => tells.test(n.toUpperCase()) && !excepted(term, n.toUpperCase()) && of(term, n) === "no");
    expect(missed).toEqual([]);
  });
});

/** Name of the register, class per ingredient: what the second review found. */
const FOUND: readonly (readonly [number, string, string, string[], Role?])[] = [
  [1, "has", "COPOLYMEER VAN CALCIUM SORBITOL 2-FLUOROACRYLZUUR, DIVINYLBENZEEN, 1,7-OCTADIEEN (91-4-5)", ["fructose", "sorbitol"]],
  [2, "has", "LACTOSE 1-WATER", ["glucose"]],
  [2, "has", "LACTOSE 0-WATER", ["glucose"]],
  [2, "unclear", "ISOMALT (E 953)", ["glucose"]],
  [2, "unclear", "MALTITOL (E 965)", ["glucose"]],
  [2, "unclear", "LACTULOSE", ["glucose"]],
  [2, "unclear", "LACTITOL 1-WATER (E 966)", ["glucose"]],
  [2, "unclear", "DEXTRAAN 40", ["glucose"]],
  [2, "unclear", "IJZER(III)CARBOXYMALTOSE", ["glucose"]],
  [2, "unclear", "MEDIUM 199", ["glucose"]],
  [3, "unclear", "ISOMALT (E 953)", ["sorbitol"]],
  [3, "unclear", "MALTITOL, VLOEIBAAR (E 965)", ["sorbitol"]],
  [3, "unclear", "POLYDEXTROSE (E 1200)", ["sorbitol", "fructose"]],
  [3, "unclear", "LACTITOL 1-WATER (E 966)", ["sorbitol"]],
  [4, "unclear", "SIMETICON EMULSIE", ["parabenen", "benzoaat", "sorbinezuur"]],
  [4, "unclear", "SILICONEN ANTISCHUIM EMULSIE", ["sorbinezuur"]],
  [4, "unclear", "ANTIFOAM M-30", ["sorbinezuur"]],
  [4, "unclear", "PEPPERMINT EMULSION 15.01.9411 (RI)", ["benzoaat"]],
  [5, "unclear", "LACTULOSE", ["suiker"]],
  [5, "unclear", "LACTITOL 1-WATER (E 966)", ["suiker"]],
  [6, "unclear", "NATRIUMTHIOSULFAAT 0-WATER", ["sulfiet"]],
  [7, "unclear", "ERYTROMYCINELACTOBIONAAT", ["melk"]],
  [7, "unclear", "LACTITOL 1-WATER (E 966)", ["melk"]],
  [8, "no", "FOLIUMZUUR", ["gluten", "soja", "vis"], "stof"],
  [8, "no", "FOLIUMZUUR, GEHYDRATEERD", ["gluten"], "stof"],
  [11, "unclear", "PHOSAL 53 MCT", ["alcohol"]],
  [11, "unclear", "THYME EXTRACT (IN)", ["alcohol"]],
  [11, "unclear", "EXTRACTUM FLUIDUM THYMI VULGARAE (IN)", ["alcohol"]],
  [11, "unclear", "SACCHAROMYCETIS VIVI EXTRACTUM", ["alcohol"]],
  [12, "unclear", "THROMBINE, HUMAAN", ["ei", "vis", "melk"], "stof"],
  [12, "unclear", "UROFOLLITROPINE", ["soja", "gelatine"], "stof"],
  [12, "unclear", "UROKINASE", ["ei"], "stof"],
  [12, "unclear", "PARATHYROIDHORMOON", ["ei"], "stof"],
  [12, "unclear", "APROTININE (RUND)", ["melk"], "stof"],
  [12, "unclear", "OESTROGENEN, GECONJUGEERD", ["soja"], "stof"],
  [12, "unclear", "DEFIBROTIDE", ["vis"], "stof"],
  [12, "unclear", "GLUCAGON", ["ei"], "stof"],
  [12, "unclear", "MACROSALB", ["ei"], "stof"],
  [12, "unclear", "GLUCOSAMINE", ["vis"], "stof"],
  [12, "unclear", "AXICABTAGEEN CILOLEUCEL", ["ei"], "stof"],
  [12, "unclear", "INSULINE GLARGINE", ["melk"], "stof"],
  [12, "unclear", "SOMATROPINE", ["melk"], "stof"],
  [12, "unclear", "ADALIMUMAB", ["melk"], "stof"],
  [12, "unclear", "mRNA CODEREND VOOR GEKOPPELDE N-TERMINALE DOMEIN EN RECEPTORBINDENDE DOMEIN VAN DE VIRALE SPIKE-GLYCOPROTEÏNE VAN SARS-COV-2 OMICRON XBB.1.5", ["ei"], "stof"],
  [13, "unclear", "SULFASALAZINE", ["azokleurstoffen"]],
  [13, "unclear", "OLSALAZINE DINATRIUM", ["azokleurstoffen"]],
  [13, "unclear", "DISPERS BLAUW 106", ["azokleurstoffen"]],
  [14, "unclear", "BENZOYLPEROXIDE 0-WATER", ["benzoaat"]],
  [14, "unclear", "MIRIPIRIUMCHLORIDE", ["benzalkonium"]],
  [14, "unclear", "CETRIMIDE", ["benzalkonium"]],
  [14, "unclear", "CETRIMONIUMCHLORIDE", ["benzalkonium"]],
  [15, "unclear", "CASEÏNE HYDROLYSAAT", ["fenylalanine"]],
  [15, "unclear", "FORMALDEHYD-CASEIN (RI)", ["fenylalanine"]],
  [15, "unclear", "MELK EIWITTEN CONCENTRAAT", ["fenylalanine"]],
  [15, "unclear", "GELATINE (E 441)", ["fenylalanine"]],
  [15, "unclear", "HUMAAN ALBUMINE", ["fenylalanine"]],
  [16, "unclear", "PHOSPHATIDYLGLYCEROL (RI)", ["ei", "soja"]],
  [16, "unclear", "HARD VET", ["soja", "pinda", "sesam", "noten"]],
  [16, "unclear", "MONO- EN DIGLYCERIDEN VAN VETZUREN (E 471)", ["soja", "pinda"]],
  [16, "unclear", "TOCOFEROL, DL-ALFA ACETAAT", ["soja"]],
  [16, "unclear", "COCOBETAINE", ["noten"]],
  [16, "no", "MAGNESIUMSTEARAAT (E 470b)", ["soja", "pinda", "noten"]],
  [17, "unclear", "ARLACEL 165", ["parabenen"]],
  [17, "unclear", "SOFTISAN 649", ["lanoline"]],
  [17, "unclear", "WITTE BIJENWAS SUBSTITUUT, TYPE 6621", ["soja"]],
  [17, "unclear", "FIBRINE ONDERSTEUNENDE LAAG VOOR CEL SUSPENSIE", ["gelatine"]],
  [17, "unclear", "[N-(3-CHOLAMIDOPROPYL)-N-(3-LACTOBIONAMIDOPROPYL)]-CHOLAMIDE", ["lactose", "melk", "galactose"]],
  [17, "unclear", "GOUDTRINATRIUMDITHIOSULFAAT 2-WATER", ["sulfiet"]],
  [18, "unclear", "AMMONIA CARAMEL (E 150c)", ["gluten"]],
  [19, "no", "ARGENTUM NITRICUM", ["ei", "melk"], "stof"],
  [19, "no", "SILICEA", ["gluten"], "stof"],
  [19, "no", "LEVOTHYROXINUM", ["gluten"], "stof"],
  [19, "no", "ADRENALINUM", ["gluten"], "stof"],
  [19, "no", "PETROLEUM", ["gluten"], "stof"],
  [19, "no", "COLLAGEEN, EQUINE", ["vis"]],
  [19, "no", "POLYGELINE", ["vis"]],
];

describe("the names of the second review", () => {
  test.each(FOUND)("finding %d: %s %s", (_n, cls, name, terms, role = "hulp") => {
    expect(NAMES).toContain(name);
    expect(Object.fromEntries(terms.map((t) => [t, of(t, name, role)]))).toEqual(Object.fromEntries(terms.map((t) => [t, cls])));
  });
});

/** Pork or beef gelatine: the register does not always name the animal, and fish gelatine is neither. */
describe("gelatine of one animal", () => {
  test.each([
    ["varkensgelatine", "GELATINE, GEHYDROLYSEERD, AFKOMSTIG VAN VARKEN", "has"],
    ["varkensgelatine", "GELATINE (E 441)", "unclear"],
    ["varkensgelatine", "GELATINE, AFKOMSTIG VAN VIS", "no"],
    ["varkensgelatine", "COLLAGEEN, EQUINE", "no"],
    ["rundergelatine", "GELATINE, GEHYDROLYSEERD, AFKOMSTIG VAN VARKEN", "no"],
    ["rundergelatine", "GELATINE, GEHYDROLYSEERD", "unclear"],
    ["rundergelatine", "GELATINE, AFKOMSTIG VAN VIS", "no"],
    ["rundergelatine", "POLYGELINE", "unclear"],
  ])("finding 26: %s and %s: %s", (term, name, cls) => {
    expect(NAMES).toContain(name);
    expect(of(term, name)).toBe(cls);
  });
});

/** How many names each ingredient holds and doubts, so that a name cannot drop out of the table unseen. */
describe("the size of the table", () => {
  test("entries per ingredient", () => {
    const sizes = INGREDIENTS.map((i) => {
      const unclear = new Set((i.unclear ?? []).flatMap(([, names]) => names));
      return `${i.namen[0]} ${new Set(i.has).size} ${unclear.size}`;
    });
    expect(sizes).toMatchInlineSnapshot(`
      [
        "gluten 1 27",
        "lactose 4 39",
        "melk 8 35",
        "soja 14 56",
        "ei 5 12",
        "pinda 2 36",
        "sesam 1 35",
        "noten 2 45",
        "vis 6 18",
        "varkensgelatine 1 7",
        "rundergelatine 0 7",
        "gelatine 7 3",
        "lanoline 4 3",
        "parabenen 8 0",
        "sulfiet 6 7",
        "benzoaat 4 12",
        "benzylalcohol 1 3",
        "benzalkonium 4 3",
        "sorbinezuur 2 3",
        "propyleenglycol 7 1",
        "alcohol 12 7",
        "azokleurstoffen 15 3",
        "aspartaam 1 0",
        "saccharine 2 0",
        "fenylalanine 2 31",
        "suiker 18 36",
        "saccharose 4 13",
        "glucose 19 74",
        "fructose 22 14",
        "galactose 6 37",
        "sorbitol 8 6",
        "ricinusolie 10 6",
        "titaandioxide 3 3",
      ]
    `);
  });
});

describe("finding 25: influenza vaccines and egg", () => {
  test("a strain name gives egg as the reason; Haemophilus is not influenza", () => {
    const egg = ingredient("ei")!;
    const why = { why: "influenza vaccines are usually made on eggs" };
    for (const name of NAMES.filter((n) => /ACHTIGE STAM|INFLUENZA(?!E)/.test(n))) expect([name, classify(egg, name, "stof")]).toEqual([name, why]);
    const haemophilus = NAMES.filter((n) => n.includes("HAEMOPHILUS"));
    expect(haemophilus.length).toBeGreaterThan(0);
    for (const name of haemophilus) expect([name, classify(egg, name, "stof")]).not.toEqual([name, why]);
  });
});
