/** dso's bestemming at an address: what covers the whole parcel, the address point, or only part of it. */
import { describe, expect, test } from "bun:test";
import { mergeObjects, type Zoning } from "../../../src/sources/dso/zoning.ts";
import { fixture } from "./fixtures.ts";

function address(name: string): Zoning {
  return mergeObjects({ any: fixture(`objects-${name}-any`), all: fixture(`objects-${name}-all`), atPoint: fixture(`objects-${name}-address`) });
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
    expect(z.maten).toEqual([{ naam: "maximum bebouwingspercentage terrein (%)", waarde: "10", op: "deel van perceel" }]);
    expect(z.bestemmingen.find((b) => b.naam === "Water")).toEqual({ soort: "enkelbestemming", naam: "Water", artikel: "15", op: "deel van perceel" });
  });

  test("says that there is no height in the maatvoering, which is not the same as no limit", () => {
    expect(address("denbosch").geenHoogtemaat).toBe(true);
    expect(address("groningen").geenHoogtemaat).toBe(false);
  });

  test("Groningen: heights per op, merged per value", () => {
    const z = address("groningen");
    expect(z.maten.map((m) => `${m.naam} ${m.waarde}: ${m.op}`).sort()).toEqual([
      "maximum bouwhoogte (m) 12: deel van perceel",
      "maximum bouwhoogte (m) 15: deel van perceel",
      "maximum bouwhoogte (m) 17: adres",
      "maximum goothoogte (m) 11: deel van perceel",
      "maximum goothoogte (m) 13: adres",
      "maximum goothoogte (m) 8: deel van perceel",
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
    expect(z.maten.map((m) => `${m.waarde}: ${m.op}`).sort()).toEqual(["11: adres", "8: deel van perceel"]);
    expect(z.aanduidingen.find((a) => a.naam === "vrijwaringszone - molenbiotoop")).toEqual({ soort: "gebiedsaanduiding", naam: "vrijwaringszone - molenbiotoop", artikel: "27", op: "heel perceel" });
  });

  test("a coordinate has no parcel to compare with, so no op", () => {
    const z = mergeObjects({ any: fixture("objects-eindhoven-tam") });
    expect(z.bestemmingen.map((b) => [b.naam, b.artikel, b.op])).toEqual([
      ["Waarde - Archeologische (verwachtings-)waarde: Categorie 5 Hoge archeologische verwachting", "18.5", undefined],
      ["Maatschappelijk", "11", undefined],
      ["Bedrijf", "10", undefined],
    ]);
    expect(z.maten.find((m) => m.naam === "maximum bouwhoogte (m)")).toEqual({ naam: "maximum bouwhoogte (m)", waarde: "12" });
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

  test("says when a plan has no objects at all, as with a plan that is only a PDF", () => {
    const z = mergeObjects({ any: fixture("objects-utrecht-pdf") });
    expect(z).toEqual({ bestemmingen: [], maten: [], aanduidingen: [], besluitvlakken: [], geenObjecten: true, geenBestemming: true, geenHoogtemaat: true });
    expect(mergeObjects({ any: undefined }).geenObjecten).toBe(true);
  });
});
