import { afterAll, describe, expect, test } from "bun:test";
import { call, file, row, shared, type Obj } from "./helpers.ts";

const s = shared();
afterAll(() => s.dispose());

const search = (input: Obj) => s.call("cbg_search", input);
const rows = (r: Obj) => r.rows as Obj[];
const numbers = (r: Obj) => rows(r).map((x) => x.nummer).sort();
const zonder = (r: Obj) => r.zonder as Obj;

describe("cbg_search words", () => {
  test("a product name with a strength gives that strength only", async () => {
    const r = await search({ tekst: "Ozempic 1 mg" });
    expect(r.totaal).toBe(1);
    expect(rows(r)[0]).toMatchObject({ nummer: "EU/1/17/1251", naam: "Ozempic 1 mg oplossing voor injectie in een voorgevulde pen", pagina: "https://www.geneesmiddeleninformatiebank.nl/nl/cp123478" });
  });

  test("a number is a whole number, a decimal comma or point the same", async () => {
    expect((await search({ tekst: "ozempic 0.25mg" })).totaal).toBe(1);
    expect((await search({ tekst: "ozempic 5 mg" })).totaal).toBe(0);
    // 0,2 is not the start of 0,25
    expect((await search({ tekst: "ozempic 0,2 mg" })).totaal).toBe(0);
  });

  test("accents and case do not count", async () => {
    expect(numbers(await search({ stof: ["lidocaine"] }))).toEqual(["122571//01553", "134685"]);
    expect((await search({ tekst: "LIDOCAÏNE zalf" })).totaal).toBe(1);
  });

  test("a substance term matches the start of a word, several must all be present", async () => {
    const one = await search({ stof: ["paracetamol"] });
    expect(one.totaal).toBe(5);
    const combo = await search({ stof: ["paracetamol", "codeine"] });
    expect(numbers(combo)).toEqual(["130251"]);
    expect((await search({ stof: ["cetamol"] })).totaal).toBe(0);
  });

  test("holder, form (also plural), route", async () => {
    expect(numbers(await search({ houder: "marel" }))).toEqual(["24254=52239"]);
    expect(numbers(await search({ stof: ["paracetamol"], vorm: "tabletten" }))).toContain("24254=52239");
    expect((await search({ stof: ["digoxine"], toediening: "intraveneus" })).totaal).toBe(2);
    expect((await search({ stof: ["digoxine"], toediening: "oraal" })).totaal).toBe(0);
  });

  test("ATC code prefix, Dutch class word and English ATC name", async () => {
    const byCode = await search({ atc: "J07" });
    expect(byCode.totaal).toBe(2);
    expect((byCode.notities as string[]).join(" ")).toContain("without an ATC code");
    expect(numbers(await search({ atc: "vaccins" }))).toEqual(numbers(byCode));
    expect((await search({ atc: "n02be01" })).totaal).toBeGreaterThan(3);
    expect((await search({ atc: "digoxin" })).totaal).toBe(2);
  });

  test("a misspelt name is no hit, with what was probably meant", async () => {
    const r = await search({ tekst: "ozempik" });
    expect(r).toMatchObject({ totaal: 0, rows: [] });
    expect(r.melding).toContain("No registration in the register file of 2026-12-09");
    expect(r.melding).toContain("withdrawn");
    expect(r.bedoelde).toContain("ozempic");
  });

  test("a misspelt substance or holder says which term matched nothing", async () => {
    const r = await search({ stof: ["paracetmol"] });
    expect(r.totaal).toBe(0);
    expect(r.melding).toContain('No active substance in the register matches "paracetmol"');
    expect(r.bedoelde).toContain("paracetamol");
    expect((await search({ houder: "Marrel" })).melding).toContain('No holder');
  });

  test("words that each exist but never together", async () => {
    const r = await search({ tekst: "ozempic zalf" });
    expect(r.totaal).toBe(0);
    expect(r.bedoelde).toBeUndefined();
  });

  test("a class word in tekst points to atc", async () => {
    expect((await search({ tekst: "vaccins" })).melding).toContain('atc "J07"');
  });
});

describe("cbg_search filters", () => {
  test("dispensing status", async () => {
    const ibu = (aflevering: string) => search({ stof: ["ibuprofen"], aflevering }).then(numbers);
    expect(await ibu("zonder_recept")).toEqual(["104647", "115530"]);
    expect(await ibu("recept")).toEqual(["116792"]);
    expect(await ibu("drogist")).toEqual(["104647", "115530"]);
    expect(await ibu("vrij")).toEqual(["115530"]);
    expect(await ibu("apotheek")).toEqual(["115530"]);
  });

  test("availability is mentioned where the question is about buying", async () => {
    expect((await search({ stof: ["ibuprofen"], aflevering: "vrij" })).notities).toContainEqual(expect.stringContaining("not that it is for sale or reimbursed"));
  });

  test("additional monitoring and registered since", async () => {
    const r = await search({ extraMonitoring: true, sinds: "2019" });
    expect(numbers(r)).toEqual(["EU/1/20/1528"]);
    expect((await search({ stof: ["lidocaine"], sinds: "2026-11-04" })).totaal).toBe(1);
    expect((await search({ stof: ["lidocaine"], sinds: "2026-11-05" })).totaal).toBe(0);
    expect((await search({ stof: ["lidocaine"], extraMonitoring: false })).totaal).toBe(2);
  });

  test("without an excipient: unfilled lists are left out and counted, never counted as without", async () => {
    const r = await search({ stof: ["lidocaine"], zonder: ["lactose"] });
    expect(numbers(r)).toEqual(["122571//01553"]);
    expect(r.totaal).toBe(1);
    expect(zonder(r)).toMatchObject({ bevatHet: 0, hulpstoffenNietIngevuld: 1 });
    expect(zonder(r).melding).toContain("leaflet (bijsluiter) is decisive");
  });

  test("without lactose: what has it is out, and the names matched are shown", async () => {
    const r = await search({ stof: ["paracetamol"], zonder: ["Lactose"] });
    const z = zonder(r);
    expect(numbers(r)).not.toContain("112994");
    expect(z.bevatHet).toBe(1);
    expect(z.hulpstoffen).toContain("LACTOSE 0-WATER");
    expect((r.totaal as number) + (z.bevatHet as number) + (z.hulpstoffenNietIngevuld as number)).toBe(5);
  });

  test("gluten is searched as wheat, barley and rye; a starch of no named plant is reported", async () => {
    const r = await search({ stof: ["furosemide"], zonder: ["gluten"] });
    expect(r.totaal).toBe(0);
    expect(zonder(r).hulpstoffen).toEqual(["TARWEZETMEEL"]);
    const p = await search({ stof: ["paracetamol"], zonder: ["gluten"] });
    const unclear = zonder(p).onduidelijk as { aantal: number; namen: string[] };
    expect(unclear.aantal).toBeGreaterThan(0);
    expect(unclear.namen).toContain("NATRIUMZETMEELGLYCOLAAT");
    expect(unclear.namen).not.toContain("MAÏSZETMEEL, GEPREGELATINEERD");
  });

  test("what is asked away may be the active substance itself", async () => {
    const drip = row({ REGISTRATIENUMMER: "888888", SOORT: "RVG ", PRODUCTNAAM: "Glucose 5% infuus", WERKZAMESTOFFEN: "GLUCOSE 1-WATER", HULPSTOFFEN: "WATER VOOR INJECTIE" });
    const r = await call("cbg_search", { tekst: "glucose infuus", zonder: ["suiker"] }, { body: file([drip]) });
    expect(r.totaal).toBe(0);
    expect(zonder(r).bevatHet).toBe(1);
  });

  test("an excipient term that matches nothing is an error, never a list of everything", async () => {
    const e = await s.fails("cbg_search", { zonder: ["lactsoe"] });
    expect(e._tag).toBe("ToolInputError");
    expect(e.message).toContain("lactsoe");
    expect(e.hint).toContain("lactose");
    const b = await s.fails("cbg_search", { bevat: ["qqqq"] });
    expect(b._tag).toBe("ToolInputError");
  });

  test("an E number is matched whole, with or without the space", async () => {
    const r = await search({ bevat: ["E102"] });
    expect(numbers(r)).toEqual(["132978//25876"]);
    expect((await search({ bevat: ["E 102"] })).totaal).toBe(1);
    expect((await s.fails("cbg_search", { bevat: ["E10"] }))._tag).toBe("ToolInputError");
  });

  test("alcohol is ethanol, not every name with ethanol inside", async () => {
    const r = await search({ bevat: ["alcohol"] });
    expect(numbers(r)).toContain("126327//01364");
    expect(numbers(r)).not.toContain("08943");
  });

  test("with an excipient", async () => {
    expect(numbers(await search({ stof: ["paracetamol"], bevat: ["lactose"] }))).toEqual(["112994"]);
  });
});

describe("cbg_search output", () => {
  test("a limit says how many there are, and what they count", async () => {
    const r = await search({ stof: ["paracetamol"], max: 2 });
    expect(rows(r)).toHaveLength(2);
    expect(r.totaal).toBe(5);
    expect(r.meer).toContain("2 of 5");
    expect(r.telt).toContain("registrations");
    expect((await search({ stof: ["paracetamol"] })).meer).toBeUndefined();
  });

  test("attribution, the file's date and the leaflet in every answer", async () => {
    for (const r of [await search({ tekst: "ozempic" }), await search({ tekst: "qqqq" })]) {
      expect(r.bron).toMatchObject({ naam: expect.stringContaining("College ter Beoordeling van Geneesmiddelen"), url: "https://www.geneesmiddeleninformatiebank.nl/", bestandVan: "2026-12-09", licentie: "CC0 1.0" });
      expect(r.letOp).toContain("bijsluiter");
    }
  });

  test.each([
    ["stof", "PARACETAMOL", 5],
    ["vorm", "Tablet", 2],
    ["houder", "Marel B.V.", 1],
    ["aflevering", "Uitsluitend recept", 1],
  ] as const)("breakdown per %s", async (per, naam, aantal) => {
    const r = await search({ stof: ["paracetamol"], per });
    const v = r.verdeling as { per: string; groepenTotaal: number; groepen: Obj[] };
    expect(v.per).toBe(per);
    expect(v.groepen.find((g) => g.naam === naam)?.aantal).toBeGreaterThanOrEqual(aantal);
    expect(v.groepenTotaal).toBeGreaterThanOrEqual(v.groepen.length);
  });

  test("breakdown counts add up to the matches, groups largest first", async () => {
    const r = await search({ atc: "J07", per: "houder" });
    const g = (r.verdeling as { groepen: { aantal: number }[] }).groepen;
    expect(g.reduce((n, x) => n + x.aantal, 0)).toBe(2);
    const all = (await search({ per: "vorm" })).verdeling as { groepen: { aantal: number }[] };
    expect(all.groepen.map((x) => x.aantal)).toEqual(all.groepen.map((x) => x.aantal).sort((a, b) => b - a));
  });

  test("a fresh world reads the file itself", async () => {
    expect((await call("cbg_search", { tekst: "ozempic" })).totaal).toBe(4);
  });
});
