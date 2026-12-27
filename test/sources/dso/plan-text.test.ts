/** dso's index of the parts of an old plan and the text of an article. */
import { describe, expect, test } from "bun:test";
import { articleText, findArticle, findPlanPart, reduceTexts } from "../../../src/sources/dso/plan-text.ts";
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

describe("findArticle and what points inside a part", () => {
  const nummers = (q: string) => {
    const got = findArticle(plan, q);
    return { gevonden: got.gevonden.map((p) => p.nummer), boven: got.bovenliggend?.map((p) => p.nummer) };
  };

  test.each([
    ["artikel 4 lid 99", "4"],
    ["lid 4.99", "4"],
    ["artikel 4 lid a", "4"],
    ["artikel 4 lid 5.1", "4"],
  ])("gives the part above %s", (q, boven) => {
    expect(nummers(q)).toEqual({ gevonden: [], boven: [boven] });
  });

  test("shortens a number at most ten times", () => {
    expect(nummers(`artikel 4.2${".9".repeat(10)}`).boven).toEqual(["4.2"]);
    expect(nummers(`artikel 4.2${".9".repeat(11)}`).boven).toBeUndefined();
  });

  test.each(["artikel 04 lid 4.2", "artikel 4 lid 04.2"])("%s is 4.2: leading zeros are no difference", (q) => {
    expect(nummers(q)).toEqual({ gevonden: ["4.2"], boven: undefined });
  });

  test.each(["art. 4.2", "Art 4 lid 2", "lid 4.2", "artikel 4 lid 2", "artikel 4, lid 2.", "4 lid 2", "artikel 4 lid 4.2"])("reads %s as 4.2", (q) => {
    expect(nummers(q)).toEqual({ gevonden: ["4.2"], boven: undefined });
  });

  test.each(["lid 2", "onder a"])("does not guess what %s means", (q) => {
    expect(nummers(q)).toEqual({ gevonden: [], boven: undefined });
  });
});

describe("findPlanPart in plans with headings that look like references", () => {
  const found = (q: string, ...parts: [titel: string, top?: string][]) => {
    const { hits, above } = findPlanPart(reduceTexts([page(parts)]), q);
    return { hits: hits.map((d) => d.kop), above };
  };

  test.each<[string, [string, string][], string]>([
    ["Deco panden", [["Art deco panden", "Bijlagen bij regels"], ["Deco panden", "Bijlagen bij regels"]], "Deco panden"],
    ["art. 4", [["Artikel 4 Centrum", "Regels"], ["Art. 4 Besluit", "Regels"]], "Art. 4 Besluit"],
    ["artikel 4 lid 2", [["4.2 Bouwregels", "Regels"], ["Artikel 4 lid 2 Bouwregels", "Regels"]], "Artikel 4 lid 2 Bouwregels"],
    ["lid 4.2", [["4.2 Bouwregels", "Regels"], ["Lid 4.2 Uitzondering", "Regels"]], "Lid 4.2 Uitzondering"],
  ])("%s is the part with that heading", (q, parts, kop) => {
    expect(found(q, ...parts)).toEqual({ hits: [kop], above: false });
  });

  test.each(["bouwen onder water", "bouwen sub optimaal", "regels onder water"])("%s does not point inside a part", (q) => {
    expect(found(q, ["Regels"], ["Bouwen", "Regels"])).toEqual({ hits: [], above: false });
  });
});

describe("findPlanPart and what points inside a part", () => {
  const got = (q: string) => {
    const { hits, above } = findPlanPart(plan, q);
    return { hits: hits.map((d) => d.kop), above };
  };
  const artikel4 = "Artikel 4 Centrum";

  test.each([
    ["hoofdstuk 2 onder a", "Hoofdstuk 2 Bestemmingsregels"],
    ["Artikel 4 Centrum onder a", artikel4],
    ["4.2 Bouwregels onder a", "4.2 Bouwregels"],
    ["4.2 Bouwregels, eerste lid", "4.2 Bouwregels"],
    ["bijlage 1 onderdeel B", "Bijlage 1 "],
    ["artikel 4.2.1 onder a", "4.2.1 Gebouwen"],
    ["artikel 4.2.1, onder a.", "4.2.1 Gebouwen"],
    ["artikel 4.2.1. onderdeel a", "4.2.1 Gebouwen"],
    ["artikel 4.2.1 aanhef en onder a", "4.2.1 Gebouwen"],
    ["artikel 4.2 sub a", "4.2 Bouwregels"],
    ["art 4.2 onder a", "4.2 Bouwregels"],
    ["artikel 4.2, eerste lid", "4.2 Bouwregels"],
    ["artikel 4 tweede lid onder b", artikel4],
    ["artikel 4 lid 2 onder a", "4.2 Bouwregels"],
    ["artikel 4, 2e lid", artikel4],
    ["artikel 4 1e lid onder a", artikel4],
    ["artikel 4 lid a", artikel4],
    ["artikel 4 lid 5.1", artikel4],
    ["artikel 4 lid 99", artikel4],
    ["artikel 4, laatste lid", artikel4],
    ["artikel 4 1ste lid", artikel4],
    ["artikel 4 2de lid", artikel4],
    ["artikel 4 dertiende lid", artikel4],
    ["artikel 4 dertigste lid", artikel4],
    ["artikel 4.2.9", "4.2 Bouwregels"],
    ["artikel 4.2.9 onder a", "4.2 Bouwregels"],
  ])("%s gives the part above", (q, kop) => {
    const found = got(q);
    expect(found.above).toBe(true);
    expect(found.hits).toHaveLength(1);
    expect(found.hits[0]).toStartWith(kop);
  });

  test.each(["bouwen onder water", "lid 2 van artikel 4", "artikel 4 lid 2 en 3"])("%s has no hit", (q) => {
    expect(got(q)).toEqual({ hits: [], above: false });
  });
});

describe("findPlanPart: an article number with its heading", () => {
  const got = (q: string, index = plan) => {
    const { hits, above } = findPlanPart(index, q);
    return { hits: hits.map((d) => d.kop), above };
  };
  const artikel4 = "Artikel 4 Centrum";
  const bouwregels = "4.2 Bouwregels";

  test.each([
    ["artikel 4.2 Bouwregels", bouwregels],
    ["artikel 4.2\nBouwregels", bouwregels],
    ["art.4.2 Bouwregels", bouwregels],
    ["Artikel 4.2. bouwregels.", bouwregels],
    ["Artikel 4 Centrum lid 2", bouwregels],
    ["Artikel 4 Centrum, lid 4.2", bouwregels],
    ["4 Centrum lid 2", bouwregels],
    ["art.4.2", bouwregels],
    ["art.4 lid 2", bouwregels],
    ["art.4", artikel4],
    ["art4", artikel4],
    ["art. 4 Centrum", artikel4],
    ["4 Centrum", artikel4],
    ["artikel 4.2 Bouwregels lid 1", "4.2.1 Gebouwen"],
  ])("%s is that part", (q, kop) => {
    expect(got(q)).toEqual({ hits: [expect.stringMatching(new RegExp(`^${kop}`))], above: false });
  });

  test.each([
    ["Artikel 4 Centrum lid 99", artikel4],
    ["Artikel 4 Centrum lid a", artikel4],
    ["Artikel 4 Centrum lid 2 onder a", bouwregels],
    ["artikel 4.2 Bouwregels onder a", bouwregels],
    ["artikel 4.2 Gebruiksregels", artikel4],
  ])("%s gives the part above", (q, kop) => {
    expect(got(q)).toEqual({ hits: [kop], above: true });
  });

  test.each(["Artikel 4 Verkeer", "art.4 Verkeer", "Artikel 4 Verkeer lid 2", "Artikel 4 Centrum en omgeving"])("%s has no hit: another heading", (q) => {
    expect(got(q)).toEqual({ hits: [], above: false });
  });

  const made = (...titels: string[]) => reduceTexts([page(titels.map((t) => [t, "Regels"]))]);

  test.each<[string, string[], string]>([
    ["art. 2 B", ["Artikel 2 A", "Artikel 2 B"], "Artikel 2 B"],
    ["artikel 4.2 Uitzondering lid 3", ["4.2 Uitzondering lid 3", "4.2.3 X"], "4.2 Uitzondering lid 3"],
    ["art.4", ["Artikel 4 Centrum", "Art.4 Besluit"], "Art.4 Besluit"],
  ])("%s among %j", (q, titels, kop) => {
    expect(got(q, made(...titels))).toEqual({ hits: [kop], above: false });
  });
});

describe("findPlanPart: what belongs to the article that was named", () => {
  /** A plan whose parts lie under the article named second. */
  function nested(...parts: [titel: string, above?: string][]) {
    const teksten = parts.map(([titel, above], i) => ({ id: titel, titel, volgnummer: i + 2, kruimelpad: [{ id: "Regels", titel: "Regels" }, ...(above ? [{ id: above, titel: above }] : [])] }));
    return reduceTexts([{ _embedded: { teksten }, _links: {} }]);
  }
  const twice = nested(["Artikel 4 Centrum"], ["4.1 Doel", "Artikel 4 Centrum"], ["Artikel 4 Wonen"], ["4.2 Bouwregels", "Artikel 4 Wonen"]);
  const got = (q: string, index = twice) => {
    const { hits, above } = findPlanPart(index, q);
    return { hits: hits.map((d) => d.kop), above };
  };

  test("takes the lid of the article with that heading", () => {
    expect(got("Artikel 4 Wonen lid 2")).toEqual({ hits: ["4.2 Bouwregels"], above: false });
  });

  test.each(["Artikel 4 Centrum lid 2", "Artikel 4 Centrum lid 99"])("%s does not take that of another article", (q) => {
    expect(got(q)).toEqual({ hits: ["Artikel 4 Centrum"], above: true });
  });

  test("a heading that ends in a word on -de before the lid keeps that word", () => {
    const plan = nested(["4.2 Bouwregels"], ["4.2.2 Bouwwerken, geen gebouwen zijnde", "4.2 Bouwregels"]);
    expect(got("art. 4.2.2 Bouwwerken, geen gebouwen zijnde lid 2", plan)).toEqual({ hits: ["4.2.2 Bouwwerken, geen gebouwen zijnde"], above: true });
  });
});
