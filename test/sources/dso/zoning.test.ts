/** dso's bestemming at an address: what covers the whole parcel, the address point, or only part of it. */
import { describe, expect, test } from "bun:test";
import { mergeObjects, slimObjects, type Zoning } from "../../../src/sources/dso/zoning.ts";
import { fixture } from "./fixtures.ts";

function address(name: string): Zoning {
  const perceel = { all: fixture(`objects-${name}-all`) as object, atPoint: fixture(`objects-${name}-address`) as object };
  return mergeObjects({ any: fixture(`objects-${name}-any`), perceel });
}

function marks(rows: readonly { naam: string; op?: string }[]): string[] {
  return rows.map((r) => `${r.naam}: ${r.op}`).sort();
}

describe("mergeObjects", () => {
  test("Den Bosch: parts of the parcel that the address point misses", () => {
    const z = address("denbosch");
    expect(marks(z.bestemmingen)).toEqual([
      "Maatschappelijk: adres",
      "Waarde - Archeologie - 1: deel van perceel",
      "Waarde - Archeologie - 2: adres",
      "Water: deel van perceel",
    ]);
    expect(marks(z.aanduidingen)).toEqual(["binnendieze: deel van perceel", "cultuurhistorische zone: heel perceel", "parkeergarage: deel van perceel"]);
    expect(z.bouwvlak).toEqual({ op: "adres" });
    expect(z.maten).toEqual([{ waarden: [{ naam: "maximum bebouwingspercentage terrein (%)", waarde: "10" }], op: "deel van perceel" }]);
    expect(z.bestemmingen.find((b) => b.naam === "Water")).toEqual({ soort: "enkelbestemming", naam: "Water", artikel: "15", op: "deel van perceel" });
  });

  test("says when there is no bouwhoogte at the address point, which is not the same as no limit", () => {
    expect(address("denbosch").geenBouwhoogteOpPunt).toBe(true);
    // a goothoogte only
    expect(address("hellevoetsluis").geenBouwhoogteOpPunt).toBe(true);
    expect(address("groningen").geenBouwhoogteOpPunt).toBe(false);
    expect(mergeObjects({ any: fixture("objects-eindhoven-tam") }).geenBouwhoogteOpPunt).toBe(false);
  });

  test("a bouwhoogte elsewhere on the parcel is none at the address point", () => {
    const any = { _embedded: { maatvoeringen: [{ id: "m", omvang: [{ naam: "maximum bouwhoogte (m)", waarde: "9" }] }] } };
    expect(mergeObjects({ any, perceel: { all: {}, atPoint: {} } }).geenBouwhoogteOpPunt).toBe(true);
  });

  test("Groningen: the values of one maatvoering stay together", () => {
    const z = address("groningen");
    expect(z.maten.map((m) => `${m.waarden.map((w) => `${w.naam} ${w.waarde}`).join(", ")}: ${m.op}`).sort()).toEqual([
      "maximum bouwhoogte (m) 12, maximum goothoogte (m) 8: deel van perceel",
      "maximum bouwhoogte (m) 15, maximum goothoogte (m) 11: deel van perceel",
      "maximum bouwhoogte (m) 17, maximum goothoogte (m) 13: adres",
    ]);
    expect(marks(z.bestemmingen)).toEqual([
      "Centrum - 1: deel van perceel",
      "Centrum - 2: deel van perceel",
      "Maatschappelijk: adres",
      "Verkeer - Verblijf: deel van perceel",
      "Waarde - Archeologie 1: adres",
      "Waarde - Beschermd stadsgezicht: adres",
    ]);
  });

  test("Hellevoetsluis: an object that only the address point found stays", () => {
    const z = address("hellevoetsluis");
    expect(marks(z.bestemmingen)).toEqual([
      "Centrum: deel van perceel",
      "Maatschappelijk: adres",
      "Verkeer: deel van perceel",
      "Waarde - Archeologie - 1: heel perceel",
      "Waarde - Cultuurhistorie: heel perceel",
    ]);
    expect(z.maten.map((m) => `${m.waarden[0]?.waarde}: ${m.op}`).sort()).toEqual(["11: adres", "8: deel van perceel"]);
    expect(z.aanduidingen.find((a) => a.naam === "vrijwaringszone - molenbiotoop")).toEqual({ soort: "gebiedsaanduiding", naam: "vrijwaringszone - molenbiotoop", artikel: "27", op: "heel perceel" });
  });

  test("a coordinate has no parcel to compare with, so no op", () => {
    const z = mergeObjects({ any: fixture("objects-eindhoven-tam") });
    expect(z.bestemmingen.map((b) => [b.naam, b.artikel, b.op])).toEqual([
      ["Waarde - Archeologische (verwachtings-)waarde: Categorie 5 Hoge archeologische verwachting", "18.5", undefined],
      ["Maatschappelijk", "11", undefined],
      ["Bedrijf", "10", undefined],
    ]);
    expect(z.maten.map((m) => m.waarden)).toContainEqual([{ naam: "maximum bouwhoogte (m)", waarde: "12" }]);
    // IMRO writes "other: " before a name that is not on its value list
    expect(z.maten.map((m) => m.waarden[0]?.naam)).toContain("maximum bruto vloeroppervlak bedrijf (m2)");
  });

  test("Lelystad: a besluitvlak is not a bestemming", () => {
    const z = address("lelystad");
    expect(z.besluitvlakken).toEqual([{ naam: "Bestemmingsplan Stadhart", op: "heel perceel" }]);
    expect([z.geenObjecten, z.geenBestemming]).toEqual([false, true]);
  });

  test("keeps apart objects that come without an id", () => {
    const any = { _embedded: { bestemmingsvlakken: [{ naam: "Groen" }, { naam: "Water" }] } };
    expect(mergeObjects({ any }).bestemmingen.map((b) => b.naam)).toEqual(["Groen", "Water"]);
  });

  // made up: the fixtures have none of these kinds
  test.each([
    ["figuren", "figuur"],
    ["besluitsubvlakken", "besluitsubvlak"],
    ["bouwaanduidingen", "bouwaanduiding"],
    ["lettertekenaanduidingen", "lettertekenaanduiding"],
  ])("reads %s", (key, soort) => {
    expect(mergeObjects({ any: { _embedded: { [key]: [{ id: "a", naam: "x" }] } } }).aanduidingen).toEqual([{ soort, naam: "x" }]);
  });

  test("a maatvoering without a value still says that there is one", () => {
    const z = mergeObjects({ any: { _embedded: { maatvoeringen: [{ id: "m", naam: "maximum bouwhoogte (m)" }] } } });
    expect(z.maten).toEqual([{ waarden: [{ naam: "maximum bouwhoogte (m)", waarde: "" }] }]);
    expect(z.geenBouwhoogteOpPunt).toBe(true);
  });

  test("the two replies for a parcel can only be passed together", () => {
    // @ts-expect-error without atPoint the other objects would read as "deel van perceel"
    mergeObjects({ any: {}, perceel: { all: {} } });
    // @ts-expect-error the same the other way round
    mergeObjects({ any: {}, perceel: { atPoint: {} } });
  });

  test("says when a plan has no objects at all, as with a plan that is only a PDF", () => {
    const z = mergeObjects({ any: fixture("objects-utrecht-pdf") });
    expect(z).toEqual({ bestemmingen: [], maten: [], aanduidingen: [], besluitvlakken: [], geenObjecten: true, geenBestemming: true, geenBouwhoogteOpPunt: true });
    expect(mergeObjects({ any: undefined }).geenObjecten).toBe(true);
  });
});

describe("slimObjects", () => {
  test("keeps what the merge reads and drops the rest, with the same outcome", () => {
    for (const name of ["objects-denbosch-any", "objects-eindhoven-tam", "objects-groningen-address"]) {
      const full = fixture(name);
      const slim = slimObjects(full);
      expect(slim).toBeDefined();
      expect(mergeObjects({ any: slim })).toEqual(mergeObjects({ any: full }));
      expect(JSON.stringify(slim)).not.toContain("verwijzingNaarTekst");
    }
  });

  test("a reply without the lists is no reply", () => {
    for (const reply of [undefined, {}, { _embedded: {} }, { _embedded: { bestemmingsvlakken: "x" } }]) expect(slimObjects(reply)).toBeUndefined();
  });
});
