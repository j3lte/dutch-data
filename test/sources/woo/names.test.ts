import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../../src/core/errors.ts";
import { resolveName, type Field } from "../../../src/sources/woo/names.ts";
import { FACETS } from "./helpers.ts";

const ROWS = {
  organisatie: FACETS.filters.organisatie!,
  categorie: FACETS.filters.informatiecategorie!,
  soort: FACETS.filters.documentsoort!,
  thema: FACETS.filters.thema!,
};

function resolve(field: Field, value: string) {
  return resolveName(field, value, ROWS[field]);
}

function refused(field: Field, value: string): ToolInputError {
  try {
    resolve(field, value);
  } catch (e) {
    if (e instanceof ToolInputError) return e;
    throw e;
  }
  throw new Error(`${value} was not refused`);
}

describe("organisation names", () => {
  test.each([
    ["gemeente Utrecht", "gemeente Utrecht"],
    ["GEMEENTE utrecht", "gemeente Utrecht"],
    ["provincie Utrecht", "provincie Utrecht"],
    ["Den Bosch", "gemeente 's-Hertogenbosch"],
    ["Den Haag", "gemeente Den Haag"],
    ["Defensie", "ministerie van Defensie"],
    ["rws", "Rijkswaterstaat"],
    ["UWV", "Uitvoeringsinstituut Werknemersverzekeringen"],
    ["Ministerie van BZK", "ministerie van Binnenlandse Zaken en Koninkrijksrelaties"],
    ["LVVN", "ministerie van Landbouw, Visserij, Voedselzekerheid en Natuur"],
    ["LNV", "ministerie van Landbouw, Natuur en Voedselkwaliteit"],
    ["KGG", "ministerie van Klimaat en Groene Groei"],
    ["EZK", "ministerie van Economische Zaken en Klimaat"],
    ["VenJ", "ministerie van Veiligheid en Justitie"],
  ])("%p is %p", (typed, name) => {
    expect(resolve("organisatie", typed).namen).toEqual([name]);
  });

  test("a gemeente and a provincie of one name: the gemeente, and a note", () => {
    const r = resolve("organisatie", "Utrecht");
    expect(r.namen).toEqual(["gemeente Utrecht"]);
    expect(r.notes.join(" ")).toContain("provincie Utrecht");
  });

  test("an ambiguous ministry abbreviation names the siblings", () => {
    const r = resolve("organisatie", "EZ");
    expect(r.namen).toEqual(["ministerie van Economische Zaken"]);
    expect(r.notes.join(" ")).toContain("ministerie van Economische Zaken en Klimaat");
    expect(r.notes.join(" ")).toContain("ministerie van Klimaat en Groene Groei");
  });

  test("a part of a name that only one organisation holds, said in a note", () => {
    const r = resolve("organisatie", "Heuvelrug");
    expect(r.namen).toEqual(["gemeente Utrechtse Heuvelrug"]);
    expect(r.notes.join(" ")).toContain("Utrechtse Heuvelrug");
  });

  test("several matches: the candidates", () => {
    expect(refused("organisatie", "Zaken").hint).toContain("ministerie van Buitenlandse Zaken");
  });

  test("no match: the nearest names", () => {
    const e = refused("organisatie", "gemeente Utrechd");
    expect(e.message).toContain("gemeente Utrechd");
    expect(e.hint).toContain("gemeente Utrecht");
  });
});

describe("category, document type and theme", () => {
  test("exact, ignoring case", () => {
    expect(resolve("soort", "gemeenteblad")).toEqual({ namen: ["Gemeenteblad"], notes: [] });
    expect(resolve("thema", "ENERGIE").namen).toEqual(["energie"]);
  });

  test("two spellings that differ in case only are both asked", () => {
    expect(resolve("thema", "organisatie en bedrijfsvoering").namen).toEqual(["Organisatie en bedrijfsvoering", "organisatie en bedrijfsvoering"]);
  });

  test("Woo requests are filed under two categories: both", () => {
    expect(resolve("categorie", "Woo-besluiten").namen).toEqual(["Woo-verzoeken", "Woo-verzoeken en -besluiten"]);
    expect(resolve("categorie", "woo-verzoeken").namen).toEqual(["Woo-verzoeken", "Woo-verzoeken en -besluiten"]);
  });

  test("the only value holding the words", () => {
    const r = resolve("categorie", "Staten-Generaal");
    expect(r.namen).toEqual(["vergaderstukken Staten-Generaal"]);
    expect(r.notes).toHaveLength(1);
  });

  test("no match lists the values of a short list", () => {
    expect(refused("categorie", "bestaat niet").hint).toContain("convenanten");
    expect(refused("soort", "Kamerbrie").hint).toContain("Kamerbrief");
  });
});
