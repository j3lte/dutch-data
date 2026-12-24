/** dso's article list and article text of an old plan. */
import { describe, expect, test } from "bun:test";
import { articleList, articleText, findArticle } from "../../../src/sources/dso/plan-text.ts";
import { fixture } from "./fixtures.ts";

const utrecht = articleList(fixture("articles-utrecht"));

describe("articleList", () => {
  test("keeps the articles of the rules, not the toelichting", () => {
    expect(utrecht.map((a) => a.nummer)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15"]);
    expect(utrecht[2]).toEqual({ id: "NL.IMRO.PT.regels.s2410", nummer: "3", titel: "Kantoor", hoofdstuk: "hoofdstuk 2 Bestemmingsregels" });
    expect(articleList(fixture("articles-giethoorn"))).toHaveLength(22);
  });

  test("keeps only titles that start with an article number", () => {
    const tekst = (titel: string, top: string) => ({ id: titel, titel, kruimelpad: [{ titel: top }] });
    const json = { _embedded: { teksten: [tekst("Artikel 4 Groen", "Regels"), tekst("Bijlage 1", "Regels"), tekst("artikel 9 Uitleg", "Toelichting")] } };
    expect(articleList(json).map((a) => a.nummer)).toEqual(["4"]);
    expect(articleList(undefined)).toEqual([]);
  });
});

describe("findArticle", () => {
  test.each(["8", "artikel 8", "Artikel  8"])("finds %s", (q) => {
    expect(findArticle(utrecht, q).map((a) => a.titel)).toEqual(["Waarde - Archeologie"]);
  });

  test("gives nothing for a number that is not there, and all of a repeated one", () => {
    expect(findArticle(utrecht, "18.5")).toEqual([]);
    expect(findArticle([...utrecht, { id: "x", nummer: "8", titel: "Nog een" }], "8")).toHaveLength(2);
  });
});

describe("articleText", () => {
  test("gives the parts of an article in order as plain text", () => {
    const text = articleText(fixture("text-utrecht-3")) ?? "";
    expect(text.startsWith("3.1 Bestemmingsomschrijving\nDe voor Kantoor aangewezen gronden zijn bestemd voor:\n- a. kantoren;\n- b. ter plaatse van de aanduiding")).toBe(true);
    expect(text.indexOf("3.2 Bouwregels")).toBeLessThan(text.indexOf("3.3 Ontheffing van de gebruiksregels"));
    expect(text).toContain("- er geen onevenredig nadelige gevolgen");
    expect(text).not.toContain("<");
  });

  test("orders by volgnummer", () => {
    const json = { _embedded: { teksten: [{ titel: "b", inhoud: "<p>twee</p>", volgnummer: 2 }, { titel: "a", inhoud: "<p>een</p>", volgnummer: 1 }] } };
    expect(articleText(json)).toBe("a\neen\n\nb\ntwee");
  });

  test("gives nothing, not an empty text, when the reply has no text", () => {
    expect(articleText({ _embedded: { teksten: [{ titel: "3.1" }] } })).toBeUndefined();
    expect(articleText(undefined)).toBeUndefined();
  });
});
