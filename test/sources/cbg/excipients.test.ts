import { describe, expect, test } from "bun:test";
import { ASSESSED } from "../../../src/sources/cbg/assessed.ts";
import { BIOLOGICAL, classify, ingredient, match, NOT_ASSESSED, SUPPORTED, UNKNOWN_CONTENT, type Role } from "../../../src/sources/cbg/excipients.ts";
import { INGREDIENTS } from "../../../src/sources/cbg/ingredients.ts";

const LINES = ASSESSED.split("\n");
const ASSESSED_NAMES = LINES.map((l) => l.replace(/^[?*]/, ""));
const KNOWN = new Set(ASSESSED_NAMES);
const listed = (i: (typeof INGREDIENTS)[number]) => [...i.has, ...(i.unclear ?? []).flatMap(([, names]) => names)];

/** What `term` makes of one name: "has", "unclear" or "no". */
function of(term: string, name: string, role: Role = "hulp"): string {
  const found = ingredient(term);
  if (!found) throw new Error(`not supported: ${term}`);
  const c = classify(found, name, role);
  return c === "has" ? "has" : c ? "unclear" : "no";
}
const all = (term: string, names: string[], role: Role = "hulp") => Object.fromEntries(names.map((n) => [n, of(term, n, role)]));
const each = (names: string[], value: string) => Object.fromEntries(names.map((n) => [n, value]));

describe("the assessed list and the table", () => {
  test("the list is sorted and holds every name once", () => {
    expect(KNOWN.size).toBe(LINES.length);
    expect(ASSESSED_NAMES).toEqual([...ASSESSED_NAMES].sort());
    expect(LINES.length).toBeGreaterThan(4_000);
  });

  test("every name the table gives is an assessed name, written the same way, and never in both halves", () => {
    for (const i of INGREDIENTS) {
      expect(listed(i).filter((n) => !KNOWN.has(n))).toEqual([]);
      const unclear = new Set((i.unclear ?? []).flatMap(([, names]) => names));
      expect(i.has.filter((n) => unclear.has(n))).toEqual([]);
    }
  });

  test("a word asks for one ingredient only, and every ingredient's first word is offered", () => {
    const words = INGREDIENTS.flatMap((i) => i.namen);
    expect(words.filter((w, n) => words.indexOf(w) !== n)).toEqual([]);
    for (const word of words) expect(ingredient(word)?.namen).toContain(word);
    expect(SUPPORTED).toContain("titaandioxide");
    expect(SUPPORTED.length).toBe(33);
  });

  test("every assessed name has a class for every ingredient: unknown content is never 'not listed'", () => {
    const unknown = LINES.filter((l) => l.startsWith("?")).map((l) => l.slice(1));
    expect(unknown.length).toBeGreaterThan(200);
    for (const i of INGREDIENTS)
      for (const name of unknown) {
        const c = classify(i, name, "hulp");
        if (c !== "has") expect(c?.why).toBeString();
      }
  });

  test("a name outside the list is unclear for every ingredient", () => {
    for (const i of INGREDIENTS) expect(classify(i, "EEN NIEUWE NAAM", "hulp")).toEqual({ why: NOT_ASSESSED });
    expect(classify(ingredient("gluten") as never, "ZWARTE INKT", "hulp")).toEqual({ why: UNKNOWN_CONTENT });
  });

  test("biological origin makes an active substance unclear for food allergens only, never an excipient", () => {
    const name = "PERTUSSISTOXOÏDE, GEINACTIVEERD, GEADSORBEERD";
    expect(classify(ingredient("ei") as never, name, "stof")).toEqual({ why: BIOLOGICAL });
    expect(classify(ingredient("ei") as never, name, "hulp")).toBeUndefined();
    expect(classify(ingredient("parabenen") as never, name, "stof")).toBeUndefined();
  });

  test("salts, electrolytes and synthetic substances are not of biological origin", () => {
    const plain = ["NATRIUMCHLORIDE", "NATRIUM (NA+)", "CHLORIDE (CL-)", "KALIUMCHLORIDE (E 508)", "IPRATROPIUMBROMIDE 1-WATER", "ICATIBANTACETAAT"];
    expect(all("gluten", plain, "stof")).toEqual(each(plain, "no"));
  });
});

describe("what each ingredient is", () => {
  test("galactose comes with lactose and lactulose, not only as lactose", () => {
    expect(all("galactose", ["LACTOSE 1-WATER", "LACTULOSE", "MELKZUUR (E 270)"])).toEqual({ "LACTOSE 1-WATER": "has", LACTULOSE: "has", "MELKZUUR (E 270)": "no" });
    expect(of("lactose", "LACTULOSE", "stof")).toBe("unclear");
  });

  test("benzyl alcohol, wool fat, fish gelatin and fish liver oil, egg", () => {
    expect(of("benzylalcohol", "BENZYLALCOHOL (E 1519)")).toBe("has");
    expect(of("wolvet", "WOLVETALCOHOLEN")).toBe("has");
    expect(all("vis", ["GELATINE, AFKOMSTIG VAN VIS", "IECORIS NEGAPRIONIS OLEUM", "GELATINE (E 441)", "GELATINE, GEHYDROLYSEERD, AFKOMSTIG VAN VARKEN"])).toEqual({
      "GELATINE, AFKOMSTIG VAN VIS": "has",
      "IECORIS NEGAPRIONIS OLEUM": "has",
      "GELATINE (E 441)": "unclear",
      "GELATINE, GEHYDROLYSEERD, AFKOMSTIG VAN VARKEN": "no",
    });
  });

  test("an unnamed plant oil may be nut, peanut, sesame or soya", () => {
    for (const term of ["noten", "pinda", "sesam", "soja"]) expect(of(term, "PLANTAARDIGE OLIE, GEHYDREERD")).toBe("unclear");
  });

  test("azo dyes, E124 under its other name included; blue and quinoline yellow are not", () => {
    const azo = ["ZONNEGEEL FCF (E 110)", "PIGMENT ROOD 144", "COCHENILLE ROOD (E 124)", "TARTRAZINE (E 102)"];
    expect(all("azokleurstoffen", azo)).toEqual(each(azo, "has"));
    expect(all("azo", ["BRILJANTBLAUW FCF (E 133)", "CHINOLINEGEEL (E 104)"])).toEqual(each(["BRILJANTBLAUW FCF (E 133)", "CHINOLINEGEEL (E 104)"], "no"));
  });

  test("sugars", () => {
    expect(all("dextrose", ["GLUCOSE 1-WATER", "SACCHAROSE", "MALTODEXTRINE", "SUCRALOSE (E 955)"])).toEqual({ "GLUCOSE 1-WATER": "has", SACCHAROSE: "has", MALTODEXTRINE: "unclear", "SUCRALOSE (E 955)": "no" });
    expect(all("suiker", ["SACCHAROSE", "HONING", "FERRIHYDROXIDE SUCROSE COMPLEX", "LACTOSE 1-WATER", "SACCHAROIDE NATRIUM X-WATER (E 954)"])).toEqual({
      SACCHAROSE: "has",
      HONING: "has",
      "FERRIHYDROXIDE SUCROSE COMPLEX": "unclear",
      "LACTOSE 1-WATER": "no",
      "SACCHAROIDE NATRIUM X-WATER (E 954)": "no",
    });
    expect(of("fructose", "SORBITOL (E 420)")).toBe("has");
    expect(of("fructose", "ANIDULAFUNGINE 0-WATER, FRUCTOSE VRIJ")).toBe("no");
  });

  test("gluten: wheat starch has it, an unnamed starch may, maize, potato and 'not from wheat' do not", () => {
    expect(all("tarwe", ["TARWEZETMEEL", "ZETMEEL, GEPREGELATINEERD", "MAÏSZETMEEL", "AARDAPPELZETMEEL", "STARCH, PREGELATINISED (NOT FROM WHEAT STARCH)"])).toEqual({
      TARWEZETMEEL: "has",
      "ZETMEEL, GEPREGELATINEERD": "unclear",
      "MAÏSZETMEEL": "no",
      AARDAPPELZETMEEL: "no",
      "STARCH, PREGELATINISED (NOT FROM WHEAT STARCH)": "no",
    });
  });

  test("an extract made with ethanol may hold alcohol; an ethanolamine does not", () => {
    expect(of("alcohol", "THYMUS KRUID DROOG EXTRACT ETHANOL-WATER (70-30) (6-10 = 1)", "stof")).toBe("unclear");
    expect(of("alcohol", "ETHANOL 96 %")).toBe("has");
    expect(of("alcohol", "ETHANOLAMINE")).toBe("no");
    expect(of("alcohol", "CETYLALCOHOL")).toBe("no");
  });

  test("dipropylene glycol is not propylene glycol", () => {
    expect(of("propyleenglycol", "DIPROPYLEENGLYCOL")).toBe("no");
  });
});

describe("text that is no supported ingredient", () => {
  const names = ["POVIDON K 30 (E 1201)", "TARTRAZINE (E 102)", "BRILJANTBLAUW FCF (E 133)", "SACCHAROIDE NATRIUM X-WATER (E 954)", "ZWAVELZUUR (E 513)", "NATRIUMSULFAAT"];
  const found = (term: string) => [...match(term, names).ids].map((i) => names[i]);

  test("matches the names that hold the text, plurals too, and a number only as a whole word", () => {
    expect(found("povidonen")).toEqual(["POVIDON K 30 (E 1201)"]);
    expect(found("E 133")).toEqual(["BRILJANTBLAUW FCF (E 133)"]);
    expect(found("E10")).toEqual([]);
    expect(match("povidon", names).als).toBeUndefined();
  });
});
