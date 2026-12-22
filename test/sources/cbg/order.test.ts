/** Re-check points: the order of a combination's strengths, and ethanol solvates. */
import { afterAll, describe, expect, test } from "bun:test";
import { classify, ingredient } from "../../../src/sources/cbg/excipients.ts";
import { file, row, shared, type Obj } from "./helpers.ts";

let n = 710_000;
function product(name: string): string {
  n++;
  return row({ REGISTRATIENUMMER: String(n), SOORT: "RVG ", PRODUCTNAAM: name, INSCHRIJVINGSDATUM: "2001/01/01", WERKZAMESTOFFEN: "PARACETAMOL", HULPSTOFFEN: "MAÏSZETMEEL", AFLEVERSTATUS: "Uitsluitend recept", PRODUCTDETAIL_LINK: `https://www.geneesmiddeleninformatiebank.nl/nl/rvg${n}` });
}

const NAMES = ["Orderam 5 mg/10 mg tabletten", "Orderam 10 mg/5 mg tabletten", "Orderam 5/5 mg tabletten", "Solo 10/5 mg tabletten"];
const s = shared({ body: file(NAMES.map(product)) });
afterAll(() => s.dispose());

const NOTE = 'in another order than 5/10 (e.g. "Orderam 10 mg/5 mg tabletten")';
const search = (tekst: string) => s.call("cbg_search", { tekst });
const medicine = (middel: string) => s.call("cbg_medicine", { middel });
const names = (rows: unknown) => (rows as Obj[]).map((x) => x.naam).sort();
const notes = (r: Obj) => ((r.notities ?? []) as string[]).join(" ");

describe("the order of the strengths of a combination", () => {
  test("cbg_search keeps both orders and says which differs", async () => {
    const out = await search("Orderam 5/10 mg");
    expect(names(out.rows)).toEqual(["Orderam 10 mg/5 mg tabletten", "Orderam 5 mg/10 mg tabletten"]);
    expect(notes(out)).toContain(NOTE);
  });

  test.each(["Orderam 5/10 mg", "Orderam 5 mg/10 mg"])("cbg_medicine says it too: %s", async (middel) => {
    const out = await medicine(middel);
    expect(names(out.registraties)).toContain("Orderam 5 mg/10 mg tabletten");
    expect(out.melding).toContain(NOTE);
  });

  test.each(["Orderam 5/10", "Orderam 5 / 10"])("without a unit too: %s", async (tekst) => {
    expect(notes(await search(tekst))).toContain("1 of these names write the strengths in another order than 5/10");
  });

  test("a single other-order product is found, with the note", async () => {
    const out = await medicine("Solo 5/10 mg");
    expect(names(out.registraties)).toEqual(["Solo 10/5 mg tabletten"]);
    expect(out.melding).toContain("in another order than 5/10");
  });

  test.each(["Orderam 5/5 mg", "Orderam", "Orderam 10 mg"])("no note without two orders: %s", async (tekst) => {
    expect(notes(await search(tekst))).not.toContain("another order");
  });
});

describe("an ethanol solvate has its own reason", () => {
  test.each(["DARUNAVIRETHANOLAAT", "TUCATINIB HEMI-ETHANOLAAT"])("%s is no extract or tincture", (name) => {
    const verdict = classify(ingredient("alcohol")!, name, "stof");
    expect(verdict).toEqual({ why: "a solvate that holds ethanol in its crystals: how much is not given" });
  });
});
