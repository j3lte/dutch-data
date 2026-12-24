/** dso's index of the parts of an old plan and the text of an article. */
import { describe, expect, test } from "bun:test";
import { articleText, findArticle, reduceTexts } from "../../../src/sources/dso/plan-text.ts";
import { fixture } from "./fixtures.ts";

const pages = [fixture("texts-actualisering-1"), fixture("texts-actualisering-2")];
const plan = reduceTexts(pages);

/** A page of made-up parts: [title, title of the top part, inhoud]. */
function page(parts: [titel: string, top?: string, inhoud?: string][], links: object = {}): unknown {
  const teksten = parts.map(([titel, top, inhoud], i) => ({ id: titel, titel, volgnummer: i + 2, kruimelpad: top ? [{ id: top, titel: top }] : [], inhoud }));
  return { _embedded: { teksten }, _links: links };
}

function ids(nummer: string, index = plan): string[] {
  return findArticle(index, nummer).gevonden.map((p) => p.titel);
}

describe("reduceTexts", () => {
  test("holds the rules and their bijlagen in order, and counts the toelichting", () => {
    expect(plan.compleet).toBe(true);
    expect(plan.delen).toHaveLength(57);
    expect(plan.delen[0]?.kop).toBe("Regels");
    expect(plan.delen.at(-1)?.kop).toBe("Bijlage 6 Lijst van Horeca-activiteiten");
    expect(plan.overgeslagen).toEqual({ Toelichting: 7, "Bijlagen bij toelichting": 1 });
  });

  test("orders by volgnummer, whatever the order of the pages", () => {
    expect(reduceTexts(pages.toReversed()).delen.map((d) => d.id)).toEqual(plan.delen.map((d) => d.id));
  });

  test("says when a page is left unread", () => {
    expect(reduceTexts(pages.slice(0, 1)).compleet).toBe(false);
  });

  const linkedPage = (n: number, next?: number): unknown => page([[`Artikel ${n} A`, "Regels"]], { self: { href: `p${n}` }, ...(next ? { next: { href: `p${next}` } } : {}), ...(n > 1 ? { prev: { href: `p${n - 1}` } } : {}) });

  test("follows the links from page to page, in whatever order they are given", () => {
    const chain = [linkedPage(1, 2), linkedPage(2, 3), linkedPage(3, 4), linkedPage(4)];
    expect(reduceTexts(chain).compleet).toBe(true);
    expect(reduceTexts(chain.toReversed()).compleet).toBe(true);
    expect(reduceTexts(chain.toSpliced(1, 1)).compleet).toBe(false);
  });

  test("stops at links that go round", () => {
    expect(reduceTexts([linkedPage(1, 2), linkedPage(2, 2)]).compleet).toBe(false);
  });

  test("counts a part that comes twice once", () => {
    const got = reduceTexts([...pages, structuredClone(pages[1])]);
    expect(got.delen).toHaveLength(57);
    expect(got.overgeslagen).toEqual({ Toelichting: 7, "Bijlagen bij toelichting": 1 });
    expect(got.compleet).toBe(true);
  });

  test.each(["Planregels", "1 Regels", "Regels bestemmingsplan Centrum"])("takes the articles under %j as rules", (top) => {
    const got = reduceTexts([page([[top], ["Artikel 1 A", top], ["1.1 B", top]])]);
    expect(got.delen.map((d) => d.nummer)).toEqual(["", "1", "1.1"]);
    expect(got.geenRegels).toBe(false);
  });

  test("does not take articles of a toelichting as rules, and says that there are none", () => {
    const got = reduceTexts([page([["Toelichting"], ["Artikel 1 A", "Toelichting"], ["Bijlage 1", "Bijlagen bij regels"]])]);
    expect(got.overgeslagen).toEqual({ Toelichting: 2 });
    expect(got.geenRegels).toBe(true);
    expect(plan.geenRegels).toBe(false);
  });

  test.each<[string, unknown[]]>([
    ["no page", []],
    ["a page without a list", [{ _links: {} }]],
    ["no first page", [page([["a", "Regels"]], { prev: { href: "p1" } })]],
    ["a page too many after the last", [page([]), page([])]],
  ])("is not complete with %s", (_name, list) => {
    expect(reduceTexts(list).compleet).toBe(false);
  });

  test("takes other titles that hold rules, and counts unknown ones by name", () => {
    const got = reduceTexts([
      page([["REGELS"], ["Voorschriften"], ["Bijlage bij de voorschriften"], ["Artikel 1 A", "voorschriften"], ["Kaart B", "Verbeelding"], ["Verbeelding"]]),
    ]);
    expect(got.delen.map((d) => d.kop)).toEqual(["REGELS", "Voorschriften", "Bijlage bij de voorschriften", "Artikel 1 A"]);
    expect(got.overgeslagen).toEqual({ Verbeelding: 2 });
  });

  test("reads an article number and its title however they are joined", () => {
    const titles = ["Artikel 3: Kantoor", "Artikel 4. Wonen", "Artikel 5 - Groen", "Artikel 7 Groen - 1", "artikel 18.5 Slot", "3.1. Gebouwen"];
    const got = reduceTexts([page(titles.map((t) => [t, "Regels"]))]);
    expect(got.delen.map((d) => [d.nummer, d.titel])).toEqual([
      ["3", "Kantoor"],
      ["4", "Wonen"],
      ["5", "Groen"],
      ["7", "Groen - 1"],
      ["18.5", "Slot"],
      ["3.1", "Gebouwen"],
    ]);
  });

  test("gives no numbers to the parts of a bijlage", () => {
    const got = reduceTexts([page([["1.1 Horeca", "Bijlagen bij regels"], ["Hoofdstuk 1 Inleidende regels", "Regels"]])]);
    expect(got.delen.map((d) => d.nummer)).toEqual(["", ""]);
  });
});

describe("findArticle", () => {
  test.each(["4", "artikel 4", "Artikel  4."])("finds %s", (q) => {
    expect(ids(q)).toEqual(["Centrum"]);
  });

  test("finds a part of an article, and all of a repeated number", () => {
    expect(ids("4.2.1")).toEqual(["Gebouwen"]);
    expect(ids("2", reduceTexts([page([["Artikel 2 A", "Regels"], ["Artikel 2 B", "Regels"]])]))).toEqual(["A", "B"]);
  });

  test("gives the part above a number that is not there", () => {
    const got = findArticle(plan, "4.2.9");
    expect(got.gevonden).toEqual([]);
    expect(got.bovenliggend?.map((p) => p.nummer)).toEqual(["4.2"]);
    expect(findArticle(plan, "99.1")).toEqual({ gevonden: [] });
  });
});

describe("articleText", () => {
  const textOf = (nummer: string): string => articleText(plan, findArticle(plan, nummer).gevonden[0]?.id ?? "") ?? "";

  test("gives an article with everything under it, the building rules included", () => {
    const text = textOf("4");
    expect(text.startsWith("Artikel 4 Centrum\n\n4.1 Bestemmingsomschrijving\nDe voor Centrum aangewezen gronden zijn bestemd voor:")).toBe(true);
    expect(text).toContain("4.2.1 Gebouwen\n- a. de hoofdgebouwen dienen in het bouwvlak te worden gebouwd;");
    const headings = ["4.2 Bouwregels", "4.2.1", "4.2.2", "4.2.3", "4.3 Dakterrassen", "4.5.2", "4.6 Afwijken"].map((h) => text.indexOf(`\n${h}`));
    expect(headings.every((at, i) => at > (headings[i - 1] ?? 0))).toBe(true);
    expect(text).not.toContain("<");
    expect(text).not.toContain("Artikel 5");
  });

  test("gives the link of a bijlage, which has no text", () => {
    const bijlage = plan.delen.find((d) => d.kop.startsWith("Bijlage 1 "));
    expect(articleText(plan, bijlage?.id ?? "")).toContain("_rb1.pdf");
  });

  test("gives nothing, not an empty text, when there is no text", () => {
    expect(articleText(reduceTexts([page([["Artikel 1 A", "Regels"]])]), "Artikel 1 A")).toBeUndefined();
    expect(articleText(plan, "nope")).toBeUndefined();
  });
});
