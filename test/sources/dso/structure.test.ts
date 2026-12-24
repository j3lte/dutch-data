/** dso's index of a documentstructuur reply: numbers, plain text, lookup, search and table of contents. */
import { describe, expect, test } from "bun:test";
import { contents, findPart, partText, reduceStructure, searchParts, type Found, type Part } from "../../../src/sources/dso/structure.ts";
import { fixture } from "./fixtures.ts";

const utrecht = reduceStructure(fixture("structure-utrecht"));
const giethoorn = reduceStructure(fixture("structure-giethoorn"));

function one(found: Found | undefined): Part {
  if (!found || !("deel" in found)) throw new Error("expected exactly one part");
  return found.deel;
}

describe("reduceStructure", () => {
  test("takes the article number from the heading, not from the wId", () => {
    const part = one(findPart(utrecht, "6.77"));
    expect(part).toMatchObject({ wId: "gm0344_68846bef1a4649ccb2ffa73c6da0c9a1__art_6.14", soort: "artikel", nummer: "6.77", titel: "Wonen" });
  });

  test("leaves out the toelichting and the BEGRIP copies, keeps the text that holds them", () => {
    const soorten = new Set(giethoorn.delen.map((d) => d.soort));
    expect(soorten.has("begrip")).toBe(false);
    expect(soorten.has("toelichting")).toBe(false);
    expect(soorten.has("divisie")).toBe(false); // the only one in this document is the toelichting's
    expect(soorten.has("lichaam")).toBe(false);
    expect(soorten.has("divisietekst")).toBe(true);
  });

  test("marks reserved chapters", () => {
    expect(one(findPart(giethoorn, "hoofdstuk 4"))).toMatchObject({ titel: "[Gereserveerd]", gereserveerd: true });
  });

  test("gives list items a line with their own number", () => {
    const xml = `<?xml version="1.0"?><Inhoud><Al>intro:</Al><Lijst><Li><LiNummer>a.</LiNummer><Al>eerste &amp; enige</Al></Li><Li><LiNummer>b.</LiNummer><Al>tweede</Al></Li></Lijst></Inhoud>`;
    const s = reduceStructure({ _embedded: { documentComponenten: [{ type: "ARTIKEL", identificatie: "x", inhoud: xml }] } });
    expect(s.delen[0]?.tekst).toBe("intro:\na. eerste & enige\nb. tweede");
  });

  test("keeps a table row on one line", () => {
    const xml = "<Inhoud><table><tgroup><tbody><row><entry><Al>ADR</Al></entry><entry><Al>1000 liter</Al></entry></row></tbody></tgroup></table></Inhoud>";
    const s = reduceStructure({ _embedded: { documentComponenten: [{ type: "ARTIKEL", identificatie: "x", inhoud: xml }] } });
    expect(s.delen[0]?.tekst).toBe("ADR | 1000 liter |");
  });

  test("survives a reply without the fields it reads", () => {
    expect(reduceStructure(undefined).delen).toEqual([]);
    expect(reduceStructure({ _embedded: { documentComponenten: [null, {}] } }).delen).toEqual([]);
  });
});

describe("findPart", () => {
  test.each(["6.77", "artikel 6.77", "Artikel  6.77", "art. 6.77"])("finds %s", (q) => {
    expect(one(findPart(utrecht, q)).wId).toBe("gm0344_68846bef1a4649ccb2ffa73c6da0c9a1__art_6.14");
  });

  test("finds chapters and appendices, ignoring case", () => {
    expect(one(findPart(utrecht, "HOOFDSTUK 4")).titel).toBe("Bouwen");
    expect(one(findPart(utrecht, "bijlage i")).titel).toBe("Lijst van bedrijfsactiviteiten in de woonomgeving");
  });

  test("gives nothing for a number that is not there", () => {
    expect(findPart(utrecht, "artikel 99.9")).toBeUndefined();
    expect(findPart(utrecht, "")).toBeUndefined();
  });

  test("reports several matches instead of picking the first", () => {
    const found = findPart(giethoorn, "22.1");
    expect(found && "meerdere" in found ? found.meerdere.map((d) => `${d.soort} ${d.nummer}`) : found).toEqual(["afdeling 22.1", "artikel 22.1"]);
  });
});

describe("searchParts", () => {
  test("finds the articles that contain all words, in their leden too", () => {
    expect(searchParts(utrecht, "WONEN woning toegestaan").map((d) => d.nummer)).toContain("6.77");
    expect(searchParts(utrecht, "baggerspecie bodemfunctieklasse").map((d) => d.nummer)).toEqual(["9.12"]);
  });

  test("gives nothing when one word is missing", () => {
    expect(searchParts(utrecht, "baggerspecie zeppelin")).toEqual([]);
    expect(searchParts(utrecht, "...")).toEqual([]);
  });

  test("ignores diacritics on both sides", () => {
    const s = reduceStructure({ _embedded: { documentComponenten: [{ type: "ARTIKEL", identificatie: "x", inhoud: "<Inhoud><Al>Financiële zekerheid</Al></Inhoud>" }] } });
    expect(searchParts(s, "financiele").map((d) => d.wId)).toEqual(["x"]);
  });
});

describe("contents and partText", () => {
  test("lists chapters and appendices with their article counts", () => {
    const rows = contents(utrecht);
    expect(rows.length).toBe(24);
    expect(rows[0]).toMatchObject({ soort: "hoofdstuk", nummer: "1", titel: "Algemene bepalingen", artikelen: 1 });
    expect(rows.find((r) => r.nummer === "6")?.artikelen).toBe(3);
    expect(rows.find((r) => r.nummer === "10")).toMatchObject({ artikelen: 0, gereserveerd: true });
    expect(rows.at(-1)).toMatchObject({ soort: "bijlage", nummer: "I" });
  });

  test("gives an article with its leden", () => {
    const text = partText(utrecht, "gm0344_68846bef1a4649ccb2ffa73c6da0c9a1__art_6.14");
    expect(text.startsWith("Artikel 6.77 Wonen\n1. Op een locatie met de activiteit wonen is het wonen in een woning toegestaan.\n2. ")).toBe(true);
    expect(text).toContain("\n8. ");
  });

  test("gives nothing for an unknown wId", () => {
    expect(partText(utrecht, "nope")).toBe("");
  });
});
