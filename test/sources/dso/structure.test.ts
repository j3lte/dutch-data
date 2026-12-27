/** dso's index of a documentstructuur reply: numbers, plain text, lookup, search and table of contents. */
import { describe, expect, test } from "bun:test";
import { contents, findPart, partNames, partText, reduceStructure, searchParts, type Found, type Part, type Structure } from "../../../src/sources/dso/structure.ts";
import { fixture } from "./fixtures.ts";

const utrecht = reduceStructure(fixture("structure-utrecht"));
const giethoorn = reduceStructure(fixture("structure-giethoorn"));

function one(found: Found): Part {
  if (!("deel" in found)) throw new Error("expected exactly one part");
  return found.deel;
}

function search(s: Structure, zoek: string): Part[] {
  return searchParts(s, zoek).delen;
}

/** A document of these components: [type, id, number, inhoud, children]. */
type Node = [type: string, id: string, nummer: string, inhoud?: string, children?: Node[]];

function component([type, identificatie, nummer, inhoud = "", children = []]: Node): unknown {
  const kop = nummer ? `<Kop><Nummer>${nummer}</Nummer></Kop>` : "";
  return { type, identificatie, kop, inhoud: inhoud ? `<Inhoud><Al>${inhoud}</Al></Inhoud>` : "", _embedded: { documentComponenten: children.map(component) } };
}

function made(...nodes: Node[]): Structure {
  return reduceStructure({ _embedded: { documentComponenten: nodes.map(component) } });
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

  test.each(["art. 6.77 Wonen", "art.6.77 Wonen", "6.77 Wonen", "art.6.77"])("finds %s", (q) => {
    expect(one(findPart(utrecht, q)).wId).toBe("gm0344_68846bef1a4649ccb2ffa73c6da0c9a1__art_6.14");
  });

  test.each(["artikel 6.77 Wonen lid 2", "6.77 wonen, lid 2."])("finds the lid of %s", (q) => {
    const lid = one(findPart(utrecht, q));
    expect([lid.soort, lid.nummer]).toEqual(["lid", "2."]);
    expect(lid.ouder).toBe(one(findPart(utrecht, "6.77")).wId);
  });

  test.each(["artikel 6.77 Slopen", "artikel 6.77 Slopen lid 2", "artikel 6.77 Wonen lid 99"])("%s is not found", (q) => {
    expect(findPart(utrecht, q)).toEqual({ reden: "niet gevonden" });
  });

  test("tells two articles with one number apart by their heading", () => {
    const article = (id: string, titel: string) => ({
      type: "ARTIKEL",
      identificatie: id,
      kop: `<Kop><Nummer>1</Nummer><Opschrift>${titel}</Opschrift></Kop>`,
      _embedded: { documentComponenten: [{ type: "LID", identificatie: `${id}l`, kop: "<Kop><Nummer>1.</Nummer></Kop>" }] },
    });
    const s = reduceStructure({ _embedded: { documentComponenten: [article("a", "Begrippen"), article("b", "Meten")] } });
    expect(one(findPart(s, "art. 1 Meten")).wId).toBe("b");
    expect(one(findPart(s, "art. 1 Begrippen lid 1")).wId).toBe("al");
  });

  test("finds chapters and appendices, ignoring case", () => {
    expect(one(findPart(utrecht, "HOOFDSTUK 4")).titel).toBe("Bouwen");
    expect(one(findPart(utrecht, "bijlage i")).titel).toBe("Lijst van bedrijfsactiviteiten in de woonomgeving");
  });

  test.each(["artikel 99.9", "artikel 6.76 lid 9", "hoofdstuk 40", "bijlage IV"])("%s is not found", (q) => {
    expect(findPart(utrecht, q)).toEqual({ reden: "niet gevonden" });
  });

  test.each(["", "wonen", "de regels over wonen", "hoofdstuk 4 lid 2", "artikel"])("%j is not understood", (q) => {
    expect(findPart(utrecht, q)).toEqual({ reden: "niet begrepen" });
  });

  test.each(["artikel 6.76 lid 2", "6.76 lid 2", "Artikel 6.76, lid 2."])("finds the lid of %s", (q) => {
    const lid = one(findPart(utrecht, q));
    expect([lid.soort, lid.nummer]).toEqual(["lid", "2."]);
    expect(lid.ouder).toBe(one(findPart(utrecht, "6.76")).wId);
  });

  test.each(["§ 3.3.1", "§3.3.1", "paragraaf 3.3.1"])("finds %s", (q) => {
    expect(one(findPart(utrecht, q))).toMatchObject({ soort: "paragraaf", nummer: "3.3.1" });
  });

  test("§ finds a subparagraaf too", () => {
    expect(one(findPart(utrecht, "§ 3.3.20.1")).soort).toBe("subparagraaf");
  });

  test("a number alone is the article that has it", () => {
    expect(one(findPart(giethoorn, "22.1"))).toMatchObject({ soort: "artikel", nummer: "22.1" });
  });

  test("reports several matches instead of picking the first", () => {
    const s = made(["AFDELING", "a", "3"], ["PARAGRAAF", "p", "3"], ["ARTIKEL", "b", "1"], ["ARTIKEL", "c", "1"]);
    const hits = (q: string) => {
      const found = findPart(s, q);
      return "meerdere" in found ? found.meerdere.map((d) => d.wId) : found;
    };
    expect(hits("3")).toEqual(["a", "p"]);
    expect(hits("artikel 1")).toEqual(["b", "c"]);
  });
});

describe("partNames", () => {
  const twice = made(["ARTIKEL", "a", "1.1", "", [["LID", "l1", "1."], ["LID", "l2", "1."]]], ["ARTIKEL", "b", "1.1", "", [["LID", "l3", "1."]]]);

  test("names a lid by its article, one for each", () => {
    expect([...partNames(twice).values()]).toEqual(["artikel 1.1 #1", "artikel 1.1 #2", "artikel 1.1 #1 lid 1 #1", "artikel 1.1 #1 lid 1 #2", "artikel 1.1 #2 lid 1"]);
  });

  test.each([
    ["Utrecht", utrecht],
    ["Giethoorn", giethoorn],
    ["repeated numbers", twice],
  ])("every name finds that very part (%s)", (_label, s) => {
    for (const [part, name] of partNames(s)) expect([name, findPart(s, name)]).toEqual([name, { deel: part }]);
  });
});

describe("searchParts", () => {
  test("finds the articles that contain all words, in their leden too", () => {
    expect(search(utrecht, "WONEN woning toegestaan").map((d) => d.nummer)).toContain("6.77");
    expect(search(utrecht, "baggerspecie bodemfunctieklasse").map((d) => d.nummer)).toEqual(["9.12"]);
  });

  test("gives nothing when one word is missing", () => {
    expect(search(utrecht, "baggerspecie zeppelin")).toEqual([]);
    expect(search(utrecht, "...")).toEqual([]);
  });

  test.each(["22.1", "artikel 22.1", "9.12"])("%s is looked up as a number, not as a piece of text", (q) => {
    const got = searchParts(utrecht, q);
    expect(got.op).toBe("nummer");
    expect(got.delen.map((d) => d.nummer)).toEqual([q.replace("artikel ", "")]);
  });

  test("a number gives the article and what is under it", () => {
    const s = made(["ARTIKEL", "a", "4.2"], ["ARTIKEL", "b", "4.2.1"], ["ARTIKEL", "c", "4.20"], ["ARTIKEL", "d", "14.2", "zie 4.2"]);
    expect(search(s, "4.2").map((d) => d.wId)).toEqual(["a", "b"]);
  });

  test("a number no article has is searched as text", () => {
    const s = made(["ARTIKEL", "a", "1", "ten hoogste 0.5 m"]);
    expect(searchParts(s, "0.5")).toMatchObject({ op: "tekst", delen: [{ wId: "a" }] });
    expect(searchParts(utrecht, "baggerspecie").op).toBe("tekst");
  });

  test("searches text that stands outside the articles", () => {
    const s = made(["BIJLAGE", "b", "I", "lijst van horeca"], ["HOOFDSTUK", "h", "2", "horeca in dit hoofdstuk", [["ARTIKEL", "a", "2.1", "horeca"]]]);
    expect(search(s, "horeca").map((d) => d.wId)).toEqual(["b", "h", "a"]);
  });

  test("ignores diacritics on both sides", () => {
    const s = reduceStructure({ _embedded: { documentComponenten: [{ type: "ARTIKEL", identificatie: "x", inhoud: "<Inhoud><Al>Financiële zekerheid</Al></Inhoud>" }] } });
    expect(search(s, "financiele").map((d) => d.wId)).toEqual(["x"]);
  });
});

describe("searchParts with a reference to a part", () => {
  const s = made(
    ["HOOFDSTUK", "h", "5", "", [["PARAGRAAF", "p", "5.1", "", [["ARTIKEL", "a", "5.15", "", [["LID", "l", "3."]]], ["ARTIKEL", "b", "5.16"]]]]],
    ["ARTIKEL", "c", "9", "zie artikel 5.15 lid 3 en § 5.1"],
  );

  test.each(["artikel 5.15 lid 3", "5.15 lid 3", "art. 5.15, lid 9"])("%s finds the article", (q) => {
    expect(searchParts(s, q)).toMatchObject({ op: "nummer", delen: [{ wId: "a" }] });
  });

  test.each(["§ 5.1", "paragraaf 5.1"])("%s finds the paragraph and what is under it", (q) => {
    expect(search(s, q).map((d) => d.wId)).toEqual(["p", "a", "b"]);
  });

  test("a chapter is found with its articles", () => {
    expect(search(s, "hoofdstuk 5").map((d) => d.wId)).toEqual(["h", "p", "a", "b"]);
  });

  test("a number with a heading is searched as text", () => {
    expect(searchParts(utrecht, "6.77 wonen").op).toBe("tekst");
  });

  test("a bare whole number is searched as text", () => {
    expect(searchParts(s, "9").op).toBe("tekst");
  });

  test("a lid is only looked for in an article", () => {
    const text = made(["DIVISIETEKST", "d", "1", "", [["LID", "l", "1."]]]);
    expect(findPart(text, "1 lid 1")).toEqual({ reden: "niet gevonden" });
  });
});

describe("contents and partText", () => {
  test("lists chapters and appendices with their article counts", () => {
    const { delen: rows, buitenHoofdstukken } = contents(utrecht);
    expect(rows.length).toBe(24);
    expect(rows[0]).toMatchObject({ soort: "hoofdstuk", nummer: "1", titel: "Algemene bepalingen", artikelen: 1 });
    expect(rows.find((r) => r.nummer === "6")?.artikelen).toBe(3);
    expect(rows.find((r) => r.nummer === "10")).toMatchObject({ artikelen: 0, gereserveerd: true });
    expect(rows.at(-1)).toMatchObject({ soort: "bijlage", nummer: "I" });
    expect(buitenHoofdstukken).toBe(0);
  });

  test("marks a chapter that has lapsed", () => {
    const s = reduceStructure({ _embedded: { documentComponenten: [{ type: "HOOFDSTUK", identificatie: "h", vervallen: true }] } });
    expect(contents(s).delen[0]).toMatchObject({ vervallen: true });
    expect(s.delen[0]).toMatchObject({ vervallen: true });
  });

  test("a document with only divisies lists its top parts", () => {
    const s = made(["DIVISIE", "d", "1", "", [["DIVISIETEKST", "t", "1.1", "tekst"]]], ["BIJLAGE", "b", "I"]);
    expect(contents(s).delen.map((r) => r.wId)).toEqual(["d", "b"]);
  });

  test("articles outside the chapters are listed or counted", () => {
    const loose = made(["ARTIKEL", "a", "1"], ["ARTIKEL", "b", "2"]);
    expect(contents(loose)).toMatchObject({ delen: [{ wId: "a" }, { wId: "b" }], buitenHoofdstukken: 2 });
    const mixed = made(["ARTIKEL", "a", "1"], ["AFDELING", "f", "A", "", [["ARTIKEL", "c", "3"]]], ["HOOFDSTUK", "h", "2", "", [["ARTIKEL", "b", "2.1"]]]);
    expect(contents(mixed)).toMatchObject({ delen: [{ wId: "f", artikelen: 1 }, { wId: "h", artikelen: 1 }], buitenHoofdstukken: 2 });
  });

  test("marks where a figure stood", () => {
    const xml = '<Inhoud><Al>zie:</Al><Figuur><Titel/><Illustratie naam="x.jpg"/><Bijschrift locatie="onder"/></Figuur></Inhoud>';
    const s = reduceStructure({ _embedded: { documentComponenten: [{ type: "ARTIKEL", identificatie: "x", inhoud: xml }] } });
    expect(s.delen[0]?.tekst).toBe("zie:\n[afbeelding]");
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
