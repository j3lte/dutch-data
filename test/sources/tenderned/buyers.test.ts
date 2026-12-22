import { describe, expect, test } from "bun:test";
import { pickBuyers, type Buyer } from "../../../src/sources/tenderned/buyers.ts";

function buyer(naam: string, i: number, plaats: string | null = null): Buyer {
  return { id: i.toString(16).padStart(32, "0"), naam, plaats };
}

function buyers(...names: string[]): Buyer[] {
  return names.map((n, i) => buyer(n, i + 1));
}

function message(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    return JSON.stringify(e);
  }
  return "";
}

describe("pickBuyers", () => {
  test("an exact name wins over longer names", () => {
    const hits = buyers("Gemeente Utrecht", "Utrecht", "Utrechtse Heuvelrug");
    expect(pickBuyers("Utrecht", hits)).toEqual({ buyers: [hits[1] as Buyer] });
  });

  test("Gemeente <name> wins; a Provincie of that name is mentioned in a note", () => {
    const hits = buyers("Provincie Utrecht", "Gemeente Utrecht", "Hogeschool Utrecht");
    const picked = pickBuyers("Utrecht", hits);
    expect(picked.buyers).toEqual([hits[1] as Buyer]);
    expect(picked.note).toContain("Provincie Utrecht");
  });

  test("several left-out buyers use the plural", () => {
    const hits = buyers("Defensie Materieel", "Stichting Vrienden van Defensie", "Museum Defensie en Vrede");
    expect(pickBuyers("Defensie", hits).note).toBe(`2 other buyers mention "Defensie" but are not counted (tenderned_buyers lists them)`);
  });

  test("Provincie <name> is picked when there is no exact or Gemeente match", () => {
    const hits = buyers("Provincie Gelderland", "Gelderland Wonen", "Hogeschool Gelderland");
    expect(pickBuyers("Gelderland", hits)).toEqual({ buyers: [hits[0] as Buyer] });
  });

  test("names that all start with the query words are counted together, with a note naming them", () => {
    const hits = buyers("Rijkswaterstaat Zee en Delta", "Rijkswaterstaat West-Nederland Zuid", "Rijkswaterstaat Programma's, Projecten en Onderhoud");
    const picked = pickBuyers("Rijkswaterstaat", hits);
    expect(picked.buyers).toEqual(hits);
    expect(picked.note).toBe(`"Rijkswaterstaat" matches 3 buyers, counted together: Rijkswaterstaat Zee en Delta; Rijkswaterstaat West-Nederland Zuid; Rijkswaterstaat Programma's, Projecten en Onderhoud`);
  });

  test("a name merely containing the words is refused with candidates (Den Bosch)", () => {
    const hits = buyers("Het Noordbrabants Museum Den Bosch", "Stedelijk Gymnasium Den Bosch", "Museum Den Bosch Centrum");
    const text = message(() => pickBuyers("Den Bosch", hits));
    expect(text).toContain("matches several buyers");
    expect(text).toContain("Stedelijk Gymnasium Den Bosch");
  });

  test("one outsider among prefixed names is left out and said so (Rijkswaterstaat-like)", () => {
    const hits = buyers("Rijkswaterstaat Zee en Delta", "De Staat der Nederlanden, vertegenwoordigd door het ministerie (Rijkswaterstaat), NDW", "Rijkswaterstaat Noord");
    const picked = pickBuyers("Rijkswaterstaat", hits);
    expect(picked.buyers).toEqual([hits[0] as Buyer, hits[2] as Buyer]);
    expect(picked.note).toBe(`"Rijkswaterstaat" matches 2 buyers, counted together: Rijkswaterstaat Zee en Delta; Rijkswaterstaat Noord. 1 other buyer mentions "Rijkswaterstaat" but is not counted (tenderned_buyers lists it)`);
  });

  test("a single prefixed hit is picked, with the left-out note", () => {
    const hits = buyers("Defensie Materieel", "Stichting Vrienden van Defensie");
    const picked = pickBuyers("Defensie", hits);
    expect(picked.buyers).toEqual([hits[0] as Buyer]);
    expect(picked.note).toBe(`1 other buyer mentions "Defensie" but is not counted (tenderned_buyers lists it)`);
  });

  test("no prefixed hit is refused", () => {
    expect(message(() => pickBuyers("Defensie", buyers("Stichting Vrienden van Defensie", "Fonds Defensie Nederland")))).toContain("matches several buyers");
  });

  test("more hits upstream than the page is refused (too broad)", () => {
    const hits = buyers("Rijkswaterstaat A", "Rijkswaterstaat B");
    expect(message(() => pickBuyers("Rijkswaterstaat", hits, 150))).toContain("matches several buyers");
  });

  test("more than 25 hits is refused even when all start with the name", () => {
    const hits = buyers(...Array.from({ length: 26 }, (_, i) => `Waterschap ${i}`));
    expect(message(() => pickBuyers("Waterschap", hits))).toContain("matches several buyers");
    const ok = buyers(...Array.from({ length: 25 }, (_, i) => `Waterschap ${i}`));
    expect(pickBuyers("Waterschap", ok).buyers).toHaveLength(25);
  });

  test("no hits is an input error", () => {
    expect(message(() => pickBuyers("Nergens", []))).toContain("no buyer named");
  });
});

describe("units named after an exact match", () => {
  const units = buyers("Gemeente Amsterdam", "Gemeente Amsterdam, Metro en Tram", "Gemeente Amsterdam, Stadsdeel Oost", "Gemeente Amsterdam - Waternet", "Gemeente Amsterdam (oud)", "Museum Gemeente Amsterdam");

  test.each(["Gemeente Amsterdam", "Amsterdam"])("%s counts the body itself and says which units it leaves out", (name) => {
    const picked = pickBuyers(name, units);
    expect(picked.buyers).toEqual([units[0] as Buyer]);
    expect(picked.note).toContain(`4 other buyers have a name that starts with "Gemeente Amsterdam"`);
    expect(picked.note).toContain("Gemeente Amsterdam, Metro en Tram");
    expect(picked.note).toContain("tenderned_buyers");
    expect(picked.note).toContain("max 5");
    expect(picked.note).not.toContain("at least");
  });

  test("a page of more hits says at least", () => {
    expect(pickBuyers("Gemeente Amsterdam", units, 250).note).toContain("At least 4 other buyers");
  });

  test.each(["Gemeente Utrecht (Vastgoed)", "Gemeente Utrecht - Noord", "Gemeente Utrecht: Noord", "Gemeente Utrecht / Noord"])("%s starts with the name", (other) => {
    expect(pickBuyers("Gemeente Utrecht", buyers("Gemeente Utrecht", other)).note).toContain(other);
  });

  test.each([
    ["Gemeente Utrecht", "Gemeente Utrecht Vastgoed"],
    ["Belastingdienst", "Belastingdienst Centrum voor facilitaire dienstverlening"],
  ])("%s: a unit without punctuation is named too", (name, other) => {
    expect(pickBuyers(name, buyers(name, other)).note).toContain(other);
  });

  test("a longer name of another body is no unit", () => {
    expect(pickBuyers("Gemeente Bergen", buyers("Gemeente Bergen", "Gemeente Bergen op Zoom"))).not.toHaveProperty("note");
    expect(pickBuyers("Gemeente Geldrop", buyers("Gemeente Geldrop", "Gemeente Geldrop-Mierlo"))).not.toHaveProperty("note");
  });
});
