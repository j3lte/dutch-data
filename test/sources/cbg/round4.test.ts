/** The fourth review: shared units, extracts without a named solvent, amounts in tekst, prescription by pack size. */
import { afterAll, describe, expect, test } from "bun:test";
import { ASSESSED } from "../../../src/sources/cbg/assessed.ts";
import { classify, ingredient } from "../../../src/sources/cbg/excipients.ts";
import { words } from "../../../src/sources/cbg/words.ts";
import { file, row, shared, type Obj } from "./helpers.ts";

let n = 800_000;
function product(name: string, values: Record<string, string> = {}): string {
  n++;
  return row({ REGISTRATIENUMMER: String(n), SOORT: "RVG ", PRODUCTNAAM: name, INSCHRIJVINGSDATUM: "2001/01/01", WERKZAMESTOFFEN: "PROEFSTOF", HULPSTOFFEN: "GEEN HULPSTOFFEN", AFLEVERSTATUS: "Uitsluitend recept", PRODUCTDETAIL_LINK: `https://www.geneesmiddeleninformatiebank.nl/nl/rvg${n}`, ...values });
}

const EXTRA = [
  product("Deelmix 500/65 mg tabletten"),
  product("Deeldrank 50/5 mg/ml drank"),
];
const s = shared({ body: file(EXTRA) });
afterAll(() => s.dispose());

const names = (r: Obj) => (r.rows as Obj[]).map((x) => x.naam);
const found = async (tekst: string) => names(await s.call("cbg_search", { tekst }));

describe("REG-13: the numbers of a combination share the unit", () => {
  test("each number has the unit, and what it is per", () => {
    expect(words("500/65 mg")).toEqual(["500", "mg", "65", "mg"]);
    expect(words("50/12,5/5 mg/ml")).toEqual(["50", "mg", "per", "ml", "12.5", "mg", "per", "ml", "5", "mg", "per", "ml"]);
    expect(words("1 mg/24u")).toEqual(["1", "mg", "per", "24", "u"]);
  });

  test("the first number is found with the unit", async () => {
    expect(await found("Deelmix 500 mg")).toEqual(["Deelmix 500/65 mg tabletten"]);
    expect((await s.call("cbg_medicine", { middel: "Deelmix 500 mg" })).gevonden).toBe(true);
    expect((await s.call("cbg_medicine", { middel: "Deeldrank 50 mg" })).gevonden).toBe(false);
    expect((await s.call("cbg_medicine", { middel: "Deeldrank 50 mg/ml" })).gevonden).toBe(true);
  });

  test("potassium aluminium silicate, the carrier of pearl pigments, may hold titanium dioxide", () => {
    expect(classify(ingredient("titaandioxide") as never, "KALIUMALUMINIUMSILICAAT (E 555)", "hulp")).toBeDefined();
  });
});

describe("REG-3: an extract without a named solvent is never 'not listed' for alcohol", () => {
  const alcohol = ingredient("alcohol") as never;
  const ASSESSED_NAMES = ASSESSED.split("\n").map((l) => l.replace(/^[?*]/, ""));
  /** Solvents that are no alcohol, as the names write them. */
  const NAMED = /\b(WATER|WATERIG(E)?|AQUOSUM|ETHYLACETAAT)\b|HEPTAAN/i;
  const extracts = ASSESSED_NAMES.filter((name) => /EXTRACT|TINCTUUR|TINCTURA|\bSPAG\b/i.test(name));

  test("every such name of the register", () => {
    expect(extracts.length).toBeGreaterThan(100);
    const unnamed = extracts.filter((name) => /ETHANOL/i.test(name) || !NAMED.test(name));
    for (const role of ["stof", "hulp"] as const) expect(unnamed.filter((name) => classify(alcohol, name, role) === undefined)).toEqual([]);
  });

  test("a named solvent that is no alcohol stays 'not listed'", () => {
    for (const name of ["VALERIANAE EXTRACTUM AQUOSUM SICCUM (LN)", "HARPAGOPHYTI RADIX, DROOG EXTRACT, WATER (1,5-2,5 = 1)", "WATERIG EXTRACT VAN FELIS CATUS"]) expect(classify(alcohol, name, "stof")).toBeUndefined();
  });

  test("the reason says the solvent may be unnamed", () => {
    expect(classify(alcohol, "RHEI EXTRACTUM", "stof")).toMatchObject({ why: expect.stringContaining("unnamed solvent") });
    expect(classify(alcohol, "ECHINACEA ANGUSTIFOLIA SPAG", "stof")).not.toBe("has");
  });
});
