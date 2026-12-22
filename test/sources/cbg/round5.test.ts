/** The review of the fourth round: combinations in any spelling, homeopathic alcohol, pressed juices, strength hints. */
import { afterAll, describe, expect, test } from "bun:test";
import { classify, ingredient } from "../../../src/sources/cbg/excipients.ts";
import { file, row, shared, type Obj } from "./helpers.ts";

let n = 700_000;
function product(name: string, values: Record<string, string> = {}): string {
  n++;
  return row({ REGISTRATIENUMMER: String(n), SOORT: "RVG ", PRODUCTNAAM: name, INSCHRIJVINGSDATUM: "2001/01/01", WERKZAMESTOFFEN: "PARACETAMOL", HULPSTOFFEN: "MAÏSZETMEEL", AFLEVERSTATUS: "Uitsluitend recept", PRODUCTDETAIL_LINK: `https://www.geneesmiddeleninformatiebank.nl/nl/rvg${n}`, ...values });
}

const NAMES = [
  "Amoxiclav Aaa 500/125 mg, tabletten",
  "Amoxiclav Aaa 500/125 mg, filmomhulde tabletten",
  "Amoxiclav Aaa 875/125 mg, tabletten",
  "Inhalmix 50 microgram/500 microgram/dosis",
  "Oogmix 20 mg/5 mg/ml oogdruppels",
  "Drankmix 80 mg/400 mg/5 ml drank",
  "Siroopmix 300 mg/12,5 mg/ 5 ml",
  "Tienmix 10 mg/10 mg/ml drank",
  "Plusmix 500+65 mg tabletten",
  "Haakmix (80 mg + 20 mg) /ml drank",
  "Deelmix 500/65 mg tabletten",
];
const HOMEO = { SOORT: "RVH ", WERKZAMESTOFFEN: "HEDERA HELIX", HULPSTOFFEN: "LACTOSE 1-WATER" };
const s = shared({ body: file([...NAMES.map((name) => product(name)), product("Hederatab homeo", HOMEO), product("Hederadrup homeo", { ...HOMEO, HULPSTOFFEN: "ETHANOL" })]) });
afterAll(() => s.dispose());

const names = (r: Obj) => (r.rows as Obj[]).map((x) => x.naam);
const medicine = (middel: string) => s.call("cbg_medicine", { middel });

describe("a combination is found however its unit is written", () => {
  test.each([
    ["Amoxiclav Aaa 500/125", 2],
    ["Amoxiclav Aaa 500/125 mg", 2],
    ["Amoxiclav Aaa 500 mg/125 mg", 2],
    ["Inhalmix 50/500 microgram/dosis", 1],
    ["Inhalmix 50 microgram/500 microgram/dosis", 1],
    ["Oogmix 20/5 mg/ml", 1],
    ["Drankmix 80/400 mg/5 ml", 1],
    ["Drankmix 80 mg/5 ml", 1],
    ["Siroopmix 300/12,5 mg/5 ml", 1],
    ["Tienmix 10 mg/ml", 1],
    ["Tienmix 10/10 mg/ml", 1],
    ["Tienmix 10 mg/10 mg/ml", 1],
    ["Plusmix 500 mg", 1],
    ["Plusmix 500/65 mg", 1],
    ["Haakmix 80/20 mg/ml", 1],
    ["Haakmix 80 mg/ml", 1],
    ["Deelmix 500 mg", 1],
  ])("%s", async (asked, count) => {
    const r = await medicine(asked);
    expect([r.gevonden, r.totaal]).toEqual([true, count]);
    expect((await s.call("cbg_search", { tekst: asked })).totaal).toBe(count);
  });

  test("another amount is still not it", async () => {
    for (const asked of ["Deelmix 65/500 mg/ml", "Tienmix 20 mg/ml", "Drankmix 80 mg/10 ml"]) expect((await medicine(asked)).gevonden).toBe(false);
  });
});

describe("homeopathic products and alcohol", () => {
  test("no alcohol listed is not 'not listed': unclear, with the reason", async () => {
    const r = await s.call("cbg_search", { tekst: "Hedera", zonder: ["alcohol"], toonOnduidelijk: true });
    expect(names(r)).toEqual(["Hederatab homeo"]);
    expect(r.zonder).toMatchObject({ nietVermeld: 0, bevatHet: 1, onduidelijk: { aantal: 1, ingredienten: [{ naam: "homeopathic product", aantal: 1, reden: "homeopathic product: mother tinctures and dilutions are made with ethanol" }] } });
  });

  test("another term is judged as before", async () => {
    expect((await s.call("cbg_search", { tekst: "Hederatab", zonder: ["parabenen"] })).totaal).toBe(1);
  });
});

describe("oleoresins and pressed juices", () => {
  const alcohol = ingredient("alcohol") as never;
  test.each([
    ["CAPSICUM OLEORESIN (E 160c)", true],
    ["SYMPHYTUM X UPLANDICUM, NYMAN. PERSSAP VAN VERSE BOVENGRONDSE DELEN (3-8 = 1)", true],
    ["VALERIANA OFFICINALIS, RADIX, DECOCTUM", false],
    ["COFFEA ARABICA TOSTA DECOCTUM", false],
  ])("%s", (name, unclear) => {
    for (const role of ["stof", "hulp"] as const) expect(classify(alcohol, name, role) !== undefined).toBe(unclear);
  });
});

describe("the strength hint and zonder_recept", () => {
  test("the hint only when the name without its amounts finds something", async () => {
    expect((await s.call("cbg_search", { tekst: "Deelmix 999 mg" })).melding).toContain("another strength");
    expect((await s.call("cbg_search", { tekst: "Onbestaand 5 mg" })).melding).not.toContain("another strength");
    expect((await s.call("cbg_search", { tekst: "Deelmix 999 mg", aflevering: "vrij" })).melding).not.toContain("another strength");
  });
});
