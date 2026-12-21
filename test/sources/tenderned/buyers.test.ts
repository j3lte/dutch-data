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

  test("one outsider among prefixed names refuses the OR", () => {
    expect(message(() => pickBuyers("Defensie", buyers("Defensie Materieel", "Defensie Vastgoed", "Stichting Vrienden van Defensie")))).toContain("matches several buyers");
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
