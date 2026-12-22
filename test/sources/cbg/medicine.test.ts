import { afterAll, describe, expect, test } from "bun:test";
import { shared, type Obj } from "./helpers.ts";

const s = shared();
afterAll(() => s.dispose());

const medicine = (middel: string) => s.call("cbg_medicine", { middel });
const list = (r: Obj) => r.registraties as Obj[];
const numbers = (r: Obj) => list(r).map((x) => x.nummer).sort();
const PAGE = "https://www.geneesmiddeleninformatiebank.nl/";

describe("cbg_medicine by number", () => {
  test.each(["RVG 09511", "rvg9511", "9511", "RVG nr. 09511", "rvg09511"])("%s", async (middel) => {
    expect(numbers(await medicine(middel))).toEqual(["09511"]);
  });

  test("the whole record with its links", async () => {
    const r = await medicine("RVG 09511");
    expect(r).toMatchObject({ gevonden: true, totaal: 1 });
    expect(list(r)[0]).toMatchObject({
      nummer: "09511",
      soort: "RVG",
      werkzameStoffen: ["FUROSEMIDE"],
      hulpstoffen: expect.arrayContaining(["TARWEZETMEEL", "LACTOSE 1-WATER"]),
      atc: [{ code: "C03CA01", naam: "Furosemide" }],
      aflevering: ["Uitsluitend recept"],
      extraMonitoring: false,
      pagina: `${PAGE}nl/rvg09511`,
      bijsluiter: `${PAGE}bijsluiters/h09511.pdf`,
      smpc: `${PAGE}smpc/h09511_smpc.pdf`,
    });
    expect(r.letOp).toContain("not that it is for sale or reimbursed");
    expect(r.bron).toMatchObject({ bestandVan: "2026-12-09" });
  });

  test("a parallel import names its reference, and the reference its parallel imports", async () => {
    const p = list(await medicine("126327//01364"))[0] as Obj;
    expect(p.parallelImportVan).toMatchObject({ nummer: "01364", naam: expect.stringContaining("Lanoxin") });
    expect(list(await medicine("RVG 126327"))[0]?.nummer).toBe("126327//01364");
    const ref = list(await medicine("01364"))[0] as Obj;
    expect(ref.parallelImports).toMatchObject({ aantal: 1, nummers: ["126327//01364"] });
  });

  test("= is a duplicate registration, not a parallel import", async () => {
    const d = list(await medicine("130352=105945"))[0] as Obj;
    expect(d.duplicaatVan).toMatchObject({ nummer: "105945" });
    expect(d.parallelImportVan).toBeUndefined();
    expect(list(await medicine("105945"))[0]?.parallelImports).toBeUndefined();
  });

  test("an EU number gives all its strengths", async () => {
    for (const middel of ["EU/1/17/1251", "eu 1 17 1251", "EU/1/17/1251/002"]) {
      const r = await medicine(middel);
      expect(r.totaal).toBe(4);
      expect(list(r)).toHaveLength(4);
    }
    expect((await medicine("EU/1/17/1251/002")).melding).toContain("does not say which");
  });

  test("leading zeros in an EU number do not matter", async () => {
    expect(numbers(await medicine("EU/1/06/0357"))).toEqual(["EU/1/06/357"]);
  });

  test("an EU part the file lists narrows", async () => {
    expect(list(await medicine("EU/1/17/1249/002")).map((x) => x.naam)).toEqual(["Darunavir Krka 400 mg filmomhulde tabletten"]);
    expect((await medicine("EU/1/17/1249")).totaal).toBe(3);
    expect((await medicine("EU/1/17/1249/006")).totaal).toBe(1);
  });

  test("an EU record links EMA's product information, which is its leaflet and SmPC: never a leaflet that is null", async () => {
    const r = list(await medicine("EU/1/06/357"))[0] as Obj;
    expect(r).toMatchObject({ soort: "EU", productinformatie: expect.stringContaining("ema.europa.eu") });
    expect(Object.keys(r)).not.toContain("bijsluiter");
    const bare = list(await medicine("EU/1/25/1928"))[0] as Obj;
    expect(bare.productinformatie).toStartWith("https://www.ema.europa.eu/");
  });

  test("homeopathic potencies, a missing form and unfilled excipients", async () => {
    expect(list(await medicine("RVH 91108"))[0]).toMatchObject({ soort: "RVH", potentie: expect.arrayContaining([expect.stringContaining("CH")]), hulpstoffen: null, atc: [] });
    expect(list(await medicine("95186"))[0]).toMatchObject({ vorm: null });
  });

  test("an unknown number is worded as not in this file", async () => {
    const r = await medicine("RVG 99999");
    expect(r).toMatchObject({ gevonden: false, totaal: 0, registraties: [] });
    expect(r.melding).toContain("not in the register file of 2026-12-09");
    expect(r.melding).toContain("withdrawn");
    expect(r.melding).toContain("newer");
  });
});

describe("cbg_medicine by name", () => {
  test("the exact name, any case", async () => {
    expect(numbers(await medicine("gardasil, suspensie voor injectie"))).toEqual(["EU/1/06/357"]);
  });

  test("words that start product names are the answer, however many numbers", async () => {
    const r = await medicine("Ozempic");
    expect(r).toMatchObject({ gevonden: true, totaal: 4 });
    expect(r.melding).toContain("4 registrations with this name");
    const two = await medicine("Darunavir Krka");
    expect(two.totaal).toBe(3);
    const many = await medicine("paracetamol");
    expect(many.gevonden).toBe(true);
    expect(many.totaal).toBeGreaterThan(1);
    expect(list(many).every((x) => String(x.naam).startsWith("Paracetamol"))).toBe(true);
    // other names have the word too: said, not mixed in
    expect(many.melding).toMatch(/\d+ more have these words elsewhere/);
  });

  test("half a word is not a registration with this name", async () => {
    expect((await medicine("Ozem")).melding).toContain("not an exact name");
  });

  test("words that only fit inside names of one product are that product", async () => {
    const r = await medicine("voorgevulde pen 0,5 mg Ozempic");
    expect(r).toMatchObject({ gevonden: true, totaal: 1 });
    expect(r.melding).toContain("not an exact name");
  });

  test("words inside names of several products are candidates, not a hit", async () => {
    const r = await medicine("filmomhulde tabletten");
    expect(r).toMatchObject({ gevonden: false, registraties: [] });
    expect(r.totaalKandidaten).toBeGreaterThan(1);
  });

  test("a parallel import and a duplicate explain the term", async () => {
    const p = list(await medicine("126327//01364"))[0] as Obj;
    expect((p.parallelImportVan as Obj).uitleg).toContain("imported from another EU country");
    const d = list(await medicine("130352=105945"))[0] as Obj;
    expect((d.duplicaatVan as Obj).uitleg).toContain("a second registration that is a copy");
    expect((list(await medicine("01364"))[0]?.parallelImports as Obj).uitleg).toContain("imported");
  });

  test("twin rows say what differs", async () => {
    for (const x of list(await medicine("EU/1/17/1237"))) expect(x.zelfdeNaam).toContain("werkzame stoffen");
  });

  test("a misspelt name", async () => {
    const r = await medicine("Ozempik");
    expect(r).toMatchObject({ gevonden: false, totaal: 0, registraties: [] });
    expect(r.bedoelde).toContain("ozempic");
  });
});
