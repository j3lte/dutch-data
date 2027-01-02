import { describe, expect, test } from "bun:test";
import { addressHits, addressHistory, addressText, objectHistory, objectsInPand, pandHistory, pandHits, streetHistory, streetHits } from "../../../src/sources/kadaster/model.ts";
import { fixture } from "./fixtures.ts";

describe("object history", () => {
  test("facts, period, document and registration day of each version", () => {
    const h = objectHistory("verblijfsobject", "0344010000144874", fixture("lvc-vbo-gebruik"));
    expect(h.versies.map((v) => [v.facts.oppervlakteM2, v.facts.gebruiksdoelen, v.begin, v.eind])).toEqual([
      [200, ["industriefunctie", "kantoorfunctie"], "2010-06-10", "2019-10-15"],
      [93, ["kantoorfunctie"], "2019-10-15", "2020-01-10"],
      [152, ["woonfunctie"], "2020-01-10", null],
    ]);
    expect(h.versies[0]).toMatchObject({ versie: 1, document: "SO.10.04.70.82", geregistreerd: "2010-12-17", inOnderzoek: [], anders: [] });
    expect(h.versies[0]?.facts).toMatchObject({ status: "Verblijfsobject in gebruik", panden: ["0344100000077012"] });
  });

  test("the administrative parts that changed against the version before", () => {
    const raw = { _embedded: { voorkomens: [
      { verblijfsobject: { status: "s", documentnummer: "A", geometrie: { punt: 1 }, heeftAlsNevenAdres: ["b", "a"], voorkomen: { versie: 1, beginGeldigheid: "2010-01-01", eindGeldigheid: "2011-01-01" } } },
      { verblijfsobject: { status: "s", documentnummer: "B", geometrie: { punt: 2 }, heeftAlsNevenAdres: ["a", "b"], voorkomen: { versie: 2, beginGeldigheid: "2011-01-01" } } },
    ] } };
    expect(objectHistory("verblijfsobject", "x", raw).versies[1]?.anders).toEqual(["document", "geometrie"]);
  });

  test("a version valid for no day is not what the next one is compared with", () => {
    const item = (versie: number, doc: string, van: string, tot?: string) => ({ nummeraanduiding: { status: "s", huisnummer: 1, ligtAan: "3", ligtIn: "1", documentnummer: doc, voorkomen: { versie, beginGeldigheid: van, ...(tot ? { eindGeldigheid: tot } : {}) } } });
    const h = addressHistory("x", { _embedded: { voorkomens: [item(3, "A", "2011-01-01"), item(1, "A", "2010-01-01", "2011-01-01"), item(2, "B", "2011-01-01", "2011-01-01")] } });
    expect(h.versies.map((v) => [v.versie, v.anders])).toEqual([[1, []], [2, ["document"]], [3, []]]);
  });

  test("999999 is no area, 1 stays 1", () => {
    const one = objectHistory("verblijfsobject", "0363010003761571", fixture("lvc-vbo-dam1"));
    expect(one.versies[0]?.facts.oppervlakteM2).toBe(1);
    const raw = { _embedded: { voorkomens: [{ verblijfsobject: { status: "s", oppervlakte: 999999, voorkomen: { versie: 1, beginGeldigheid: "2010-01-01" } } }] } };
    expect(objectHistory("verblijfsobject", "x", raw).versies[0]?.facts.oppervlakteM2).toBeNull();
  });

  test("only the kenmerken in research with J that have not ended", () => {
    const raw = { _embedded: { voorkomens: [{
      ligplaats: { status: "Plaats aangewezen", voorkomen: { versie: 1, beginGeldigheid: "2010-01-01" } },
      inonderzoek: [{ kenmerk: "status", inOnderzoek: "J" }, { kenmerk: "geometrie", inOnderzoek: "N" }, { kenmerk: "heeft als hoofdadres", inOnderzoek: "J", historie: { eindGeldigheid: "2012-01-01" } }],
    }] } };
    const v = objectHistory("ligplaats", "x", raw).versies[0];
    expect(v?.inOnderzoek).toEqual(["status"]);
    expect(v?.facts).toEqual({ status: "Plaats aangewezen", oppervlakteM2: null, gebruiksdoelen: [], panden: [], hoofdadres: "" });
  });

  test("no _embedded is an empty history", () => {
    expect(objectHistory("verblijfsobject", "x", fixture("leeg")).versies).toEqual([]);
  });
});

describe("pand, address and street history", () => {
  test("a pand has its year and the geometry of the newest version only, in 2D", () => {
    const h = pandHistory("0344100000138552", fixture("lvc-pand-gesloopt"));
    expect(h.versies.map((v) => [v.facts.status, v.facts.bouwjaar])).toEqual([["Bouwvergunning verleend", 2014], ["Bouw gestart", 2014], ["Pand gesloopt", 2014]]);
    expect(h.geometrie?.type).toBe("Polygon");
    const ring = (h.geometrie?.coordinates as number[][][])[0]!;
    expect(ring.every((p) => p.length === 2 && p.every((n) => Math.round(n * 100) / 100 === n))).toBe(true);
    expect(JSON.stringify(h.versies)).not.toContain("coordinates");
  });

  test("bouwjaar 1005 is a placeholder", () => {
    const raw = { _embedded: { voorkomens: [{ pand: { status: "Pand in gebruik", oorspronkelijkBouwjaar: "1005", voorkomen: { versie: 1, beginGeldigheid: "2010-01-01" } } }] } };
    expect(pandHistory("x", raw)).toMatchObject({ geometrie: null, versies: [{ facts: { bouwjaar: null } }] });
  });

  test("an address", () => {
    const h = addressHistory("0344200000142542", fixture("lvc-num"));
    expect(h.versies[1]?.facts).toEqual({ status: "Naamgeving ingetrokken", postcode: "3512HJ", nummer: "28", straatId: "0344300000001713" });
    expect(h.versies[1]?.anders).toEqual(["document"]);
  });

  test("a renamed street, with its woonplaats change", () => {
    const h = streetHistory("0363300000001212", fixture("lvc-opr"));
    expect(h.versies.map((v) => [v.facts.naam, v.begin, v.anders])).toEqual([
      ["Arena boulevard", "1996-06-18", []],
      ["Arena boulevard", "2014-01-10", ["document", "woonplaats"]],
      ["Johan Cruijff Boulevard", "2020-06-24", ["document"]],
    ]);
  });

  test("the address as written: postcode, number, letter and toevoeging", () => {
    expect(addressText("1234AB", "28A")).toBe("1234AB 28A");
    expect(addressText(null, "3")).toBe("3");
    const raw = { _embedded: { voorkomens: [{ nummeraanduiding: { status: "s", huisnummer: 12, huisletter: "a", huisnummertoevoeging: "bis", voorkomen: { versie: 1, beginGeldigheid: "2010-01-01" } } }] } };
    expect(addressHistory("x", raw).versies[0]?.facts).toMatchObject({ postcode: null, nummer: "12a-bis" });
  });
});

describe("search results", () => {
  test("objects in a pand come with their address", () => {
    const { objecten, meer } = objectsInPand(fixture("pand-split"));
    expect(meer).toBe(false);
    expect(objecten).toHaveLength(6);
    expect(objecten[0]).toMatchObject({ id: "0344010000063882", adres: "3512HJ 28", versie: 2, begin: "2020-07-10", eind: null, document: "PV_BAG_2020_0165", facts: { status: "Verblijfsobject ingetrokken", oppervlakteM2: 308 } });
  });

  test("a next link says there is more", () => {
    expect(objectsInPand({ _embedded: { verblijfsobjecten: [] }, _links: { next: { href: "u" } } }).meer).toBe(true);
    expect(objectsInPand(fixture("leeg"))).toEqual({ objecten: [], meer: false });
  });

  test("addresses by postcode and number, withdrawn ones too", () => {
    const { adressen } = addressHits(fixture("num-postcode"));
    expect(adressen).toHaveLength(6);
    expect(adressen[0]).toMatchObject({ id: "0344200000142542", status: "Naamgeving ingetrokken", postcode: "3512HJ", huisnummer: 28, huisletter: "", toevoeging: "", straatId: "0344300000001713", begin: "2020-07-10" });
  });

  test("streets by name and panden in a box", () => {
    expect(streetHits(fixture("opr-naam")).straten).toMatchObject([{ id: "0363300000001212", naam: "Arena boulevard", status: "Naamgeving uitgegeven", begin: "2014-01-10", woonplaatsId: "3594" }]);
    const [pand] = pandHits(fixture("panden-footprint")).panden;
    expect(pand).toMatchObject({ id: "0344100000130004", status: "Pand gesloopt", bouwjaar: 1893, sinds: "2017-02-03" });
    expect(pand?.geometrie?.type).toBe("Polygon");
  });
});
