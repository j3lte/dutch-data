/** dso_text: the text of one document or old plan. */
import { describe, expect, test } from "bun:test";
import { Cause } from "effect";
import { clientMessage } from "../../../src/core/errors.ts";
import { fixture } from "./fixtures.ts";
import { call, fails, notes, ONLY_P, ONLY_R, P_HOST, plans, R_HOST, requests, TODAY, UTRECHT_PLAN, type Obj, type Request } from "./helpers.ts";

const WRO = "NL.IMRO.0344.BPSTADSKANTOVTERM-0601";
const PDF = "NL.IMRO.03440000VIGBPH11-";
const URI = "_akn_nl_act_gm0344_2020_omgevingsplan";
const tekst = (q: Request) => q.path.endsWith("/teksten");
const LINK = `https://ruimtelijkeplannen.nl/documents/${WRO}/r_${WRO}_index.html`;

/** A list that never ends, so the page limit leaves it incomplete. `base`: what page `n` holds. */
function endless(base: (n: number) => Obj): (q: Request) => unknown {
  const self = (i: number) => ({ href: `https://x/teksten?page=${i}` });
  return (q) => {
    if (!tekst(q)) return undefined;
    const n = Number(q.url.searchParams.get("page") ?? 1);
    return { ...base(n), _links: { self: self(n), next: self(n + 1), ...(n > 1 ? { prev: self(n - 1) } : {}) } };
  };
}

const articles = (n: number) => fixture(`texts-actualisering-${n === 2 ? 2 : 1}`) as Obj;

/** As a plan answers whose rules the API does not hold: only the bijlagen of the toelichting. */
function bijlagenOnly(): Obj {
  const root = { id: `${WRO}_ROOT`, titel: "Stadskantoor", volgnummer: 1, kruimelpad: [] };
  const top = { id: "NL.IMRO.PT.bijlagen", titel: "Bijlagen bij toelichting", volgnummer: 2, kruimelpad: [] };
  const file = { id: "NL.IMRO.PT.b1", titel: "bijlage 1 Reactienota", volgnummer: 3, kruimelpad: [{ id: top.id, titel: top.titel }] };
  return { _embedded: { teksten: [root, top, file] }, _links: {} };
}

const noRules = (q: Request) => (tekst(q) ? bijlagenOnly() : undefined);

/** Teksten of made-up parts: [title, title of the top part]. */
function made(...parts: [titel: string, top?: string][]): Obj {
  const teksten = parts.map(([titel, top], i) => ({ id: titel, titel, volgnummer: i + 2, kruimelpad: top ? [{ id: top, titel: top }] : [], inhoud: `Over de ${titel}` }));
  return { _embedded: { teksten }, _links: {} };
}

const reply = (body: Obj) => (q: Request) => (tekst(q) ? body : undefined);
const wroPlan = () => plans().find((p) => p.id === WRO) as Obj;
const unlinked = () => ({ ...wroPlan(), verwijzingNaarVaststellingsbesluit: undefined, heeftOnderdelen: [] });

const WRO_SKIPPED = "Not read here: Toelichting, Bijlagen bij toelichting.";
const NO_RULES_SKIPPED = "Not read here: Bijlagen bij toelichting.";
const READ = `Read the plan: ${LINK}`;

describe("dso_text of a document", () => {
  test("without onderdeel: the contents", async () => {
    const out = await call("dso_text", { document: UTRECHT_PLAN });
    expect(out.document).toEqual({ id: UTRECHT_PLAN, soort: "Omgevingsplan", titel: "Omgevingsplan gemeente Utrecht", versie: 5, sinds: "2026-09-18" });
    expect(out.datum).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(out.inhoud[0]).toMatchObject({ onderdeel: "hoofdstuk 1", titel: "Algemene bepalingen", artikelen: 1 });
    expect(out.inhoud[1]).toMatchObject({ onderdeel: "hoofdstuk 2", gereserveerd: true });
    expect(out.tekst).toBeUndefined();
    expect(notes(out)).toContain("No legal advice");
    expect(requests(P_HOST)).toEqual([`GET /regelingen/${URI}?${TODAY}`, `GET /regelingen/${URI}/documentstructuur?${TODAY}`]);
  });

  test("one article, with a hint to see which leden apply where", async () => {
    const out = await call("dso_text", { document: UTRECHT_PLAN, onderdeel: "artikel 4.9" });
    expect(out.onderdeel).toStartWith("artikel 4.9 Bouwen op locaties");
    expect(out.tekst).toContain("zonder omgevingsvergunning verboden");
    expect(out.volgende_vanaf).toBeUndefined();
    expect(notes(out)).toContain("dso_rules");
  });

  test("a part that is not there shows the one above it, and says so", async () => {
    const out = await call("dso_text", { document: UTRECHT_PLAN, onderdeel: "artikel 4.9 lid 77" });
    expect(out.onderdeel).toStartWith("artikel 4.9 ");
    expect(notes(out)).toContain("No part that was read is called artikel 4.9 lid 77: shown is the part above it.");
    const e = await fails("dso_text", { document: UTRECHT_PLAN, onderdeel: "artikel 999" });
    expect(e.hint).toContain("leave onderdeel out");
  });

  test("an article named with its heading: a lid that is not there shows it, another heading is refused", async () => {
    const out = await call("dso_text", { document: UTRECHT_PLAN, onderdeel: "artikel 6.77 Wonen lid 99" });
    expect(out.onderdeel).toStartWith("artikel 6.77 Wonen");
    expect(notes(out)).toContain("No part that was read is called artikel 6.77 Wonen lid 99: shown is the part above it.");
    const e = await fails("dso_text", { document: UTRECHT_PLAN, onderdeel: "artikel 6.77 Slopen" });
    expect(e.message).toContain("No part that is read here is called artikel 6.77 Slopen.");
  });

  test("zoek lists the parts with the words", async () => {
    const out = await call("dso_text", { document: UTRECHT_PLAN, zoek: "voorrangsbepaling" });
    expect(out.treffers.map((t: Obj) => t.onderdeel)).toEqual(["artikel 22.1"]);
    expect(out.treffers[0].fragment.length).toBeGreaterThan(0);
    const none = await call("dso_text", { document: UTRECHT_PLAN, zoek: "zzzzzz" });
    expect(none.treffers).toBeUndefined();
    expect(notes(none)).toContain("No part that is searched here matched zoek; a toelichting is not searched. That does not mean the document does not cover it: try another word.");
  });

  test("a draft is refused with the reason", async () => {
    const e = await fails("dso_text", { document: "/akn/nl/bill/gm0344/2026/x" });
    expect(e._tag).toBe("ToolInputError");
    expect(e.message).toContain("text of drafts is not read");
  });

  test.each([["iets"], ["/akn/nl/act/../../x"], ["NL.IMRO.x/y"]])("an id that is none (%s)", async (document) => {
    const e = await fails("dso_text", { document });
    expect(e.hint).toContain("dso_documents");
  });

  test("both onderdeel and zoek", async () => {
    const e = await fails("dso_text", { document: UTRECHT_PLAN, onderdeel: "artikel 4.9", zoek: "x" });
    expect(e.message).toContain("not both");
  });

  test("an unknown document", async () => {
    const e = await fails("dso_text", { document: "/akn/nl/act/gm0000/2020/niets" });
    expect(e._tag).toBe("ToolInputError");
    expect(e.hint).toContain("dso_documents");
  });

  test("the P key is needed, also when the R key is set", async () => {
    const e = await fails("dso_text", { document: UTRECHT_PLAN }, {}, ONLY_R);
    expect(e.message).toContain("DSO_API_KEY is not set here");
  });

  test.each([
    ["401", () => new Response("{}", { status: 401 }), "refused the key in DSO_API_KEY"],
    ["500", () => new Response("", { status: 500 }), "500"],
  ])("a failing API (%s)", async (_label, p, why) => {
    const e = await fails("dso_text", { document: UTRECHT_PLAN }, { p });
    expect(e.message).toContain(why);
  });
});

describe("dso_text of an old plan", () => {
  test("contents: chapters, bijlagen and articles, and what was left out", async () => {
    const out = await call("dso_text", { document: WRO });
    expect(out.document).toEqual({ id: WRO, naam: "Stadskantoor en OV-terminal", soort: "bestemmingsplan", status: "onherroepelijk", datum: "2011-03-15" });
    expect(out.inhoud.map((r: Obj) => r.onderdeel)).toEqual(expect.arrayContaining(["Hoofdstuk 2 Bestemmingsregels", "artikel 4", "artikel 27"]));
    expect(out.inhoud.map((r: Obj) => r.onderdeel)).not.toContain("artikel 4.2");
    expect(out.overgeslagen).toBe("Toelichting 7, Bijlagen bij toelichting 1");
    expect(requests(R_HOST)).toEqual([`GET /plannen/${WRO}`, `GET /plannen/${WRO}/teksten?pageSize=100`, `GET /plannen/${WRO}/teksten?pageSize=100&page=2`]);
  });

  test("a long article is cut, and vanaf reads on", async () => {
    const first = await call("dso_text", { document: WRO, onderdeel: "artikel 4" });
    expect(first.onderdeel).toBe("Artikel 4 Centrum");
    expect(first.tekst).toHaveLength(8000);
    expect(first.volgende_vanaf).toBe(8000);
    expect(notes(first)).toContain("The text is cut");
    const rest = await call("dso_text", { document: WRO, onderdeel: "artikel 4", vanaf: 8000 });
    expect(rest.tekst).toHaveLength(727);
    expect(rest.volgende_vanaf).toBeUndefined();
    const e = await fails("dso_text", { document: WRO, onderdeel: "artikel 4", vanaf: 9000 });
    expect(e.hint).toContain("8727");
  });

  test("a sub part that is not there shows the one above it", async () => {
    const out = await call("dso_text", { document: WRO, onderdeel: "artikel 4.2.9" });
    expect(out.onderdeel).toStartWith("4.2");
    expect(notes(out)).toContain("No part that was read is called artikel 4.2.9: shown is the part above it.");
  });

  test("an article with another heading shows the article above it", async () => {
    const out = await call("dso_text", { document: WRO, onderdeel: "artikel 4.2 Gebruiksregels" });
    expect(out.onderdeel).toBe("Artikel 4 Centrum");
    expect(notes(out)).toContain("No part that was read is called artikel 4.2 Gebruiksregels: shown is the part above it.");
  });

  test("a chapter is found by its heading; an article without text says so", async () => {
    const out = await call("dso_text", { document: WRO, onderdeel: "hoofdstuk 2" });
    expect(out.onderdeel).toBe("Hoofdstuk 2 Bestemmingsregels");
    const empty = await call("dso_text", { document: WRO, onderdeel: "artikel 12" });
    expect(empty.tekst).toBeUndefined();
    expect(notes(empty)).toContain("has no text");
  });

  test("zoek", async () => {
    const out = await call("dso_text", { document: WRO, zoek: "goothoogte" });
    expect(out.treffers.length).toBeGreaterThan(0);
    expect(out.treffers.length).toBeLessThanOrEqual(20);
  });

  test("only a PDF: said, with the link, and no text asked", async () => {
    const out = await call("dso_text", { document: PDF });
    expect(out.link).toStartWith("http");
    expect(notes(out)).toContain("only a PDF");
    expect(requests(R_HOST)).toEqual([`GET /plannen/${PDF}`]);
  });

  test("the page limit is told", async () => {
    const out = await call("dso_text", { document: WRO }, { r: endless(() => articles(1)) });
    expect(requests(R_HOST)).toHaveLength(31);
    expect(notes(out)).toContain("Not every page of the text was read");
  });

  test("an unknown plan, and no R key", async () => {
    const e = await fails("dso_text", { document: "NL.IMRO.0000.NOPE-VA01" });
    expect(e.hint).toContain("dso_documents");
    const missing = await fails("dso_text", { document: plans()[0]?.id }, {}, ONLY_P);
    expect(missing.message).toContain("DSO_PLANNEN_API_KEY is not set here");
  });

  test("a reply without teksten is an outage", async () => {
    const e = await fails("dso_text", { document: WRO }, { r: (q) => (tekst(q) ? {} : undefined) });
    expect(e).toMatchObject({ _tag: "UpstreamError", status: 503 });
  });
});

describe("dso_text of an old plan: a part that has no hit", () => {
  const incomplete = { r: endless(articles) };
  const both = { r: endless(() => bijlagenOnly()) };
  const unread = (onderdeel: string) => `Not every page of the text of this plan was read, and ${onderdeel} was not among the rules on the pages that were: it may still be in the plan.`;
  const unrecognised = (onderdeel: string) =>
    `No part of this plan's text in the API was recognised as its rules, and no part that was read is called ${onderdeel}. That does not mean that it does not exist.`;

  test("rules that could not be read: not said to be missing, as a client sees it", async () => {
    const e = await fails("dso_text", { document: WRO, onderdeel: "artikel 24" }, { r: noRules });
    expect(e).toMatchObject({ _tag: "UpstreamError", status: 200, reason: "refused", url: LINK });
    expect(e.hint).toBeUndefined();
    expect(clientMessage(Cause.fail(e), 0).message).toBe(`dso upstream error (HTTP 200): ${unrecognised("artikel 24")} ${NO_RULES_SKIPPED} ${READ}`);
  });

  test("rules that could not be read, of a plan without a usable link", async () => {
    const e = await fails("dso_text", { document: WRO, onderdeel: "artikel 24" }, { r: (q) => (tekst(q) ? bijlagenOnly() : unlinked()) });
    expect(e.message).toBe(`${unrecognised("artikel 24")} ${NO_RULES_SKIPPED} This plan gives no usable link.`);
    expect(e).not.toHaveProperty("url");
  });

  test("an empty list of teksten", async () => {
    const e = await fails("dso_text", { document: WRO, onderdeel: "artikel 24" }, { r: reply(made()) });
    expect(e.message).toBe(`${unrecognised("artikel 24")} ${READ}`);
  });

  test("a plan that is policy says so", async () => {
    const e = await fails("dso_text", { document: WRO, onderdeel: "artikel 24" }, { r: (q) => (tekst(q) ? bijlagenOnly() : { ...wroPlan(), regelBinding: "zelfbindend" }) });
    expect(e.message).toBe(`${unrecognised("artikel 24")} ${NO_RULES_SKIPPED} This plan is policy (zelfbindend): it binds no citizen. ${READ}`);
  });

  test.each([
    ["pages are missing", incomplete, `${WRO_SKIPPED} `],
    ["pages are missing and no rules were seen", both, `${NO_RULES_SKIPPED} `],
  ])("a part that was not seen when %s may still be there", async (_label, fake, skipped) => {
    const e = await fails("dso_text", { document: WRO, onderdeel: "artikel 999" }, fake);
    expect(e).toMatchObject({ _tag: "UpstreamError", status: 200, reason: "refused", url: LINK });
    expect(e.message).toBe(`${unread("artikel 999")} ${skipped}${READ}`);
    expect(e.hint).toBeUndefined();
  });

  test("pages missing of a plan without a usable link", async () => {
    const e = await fails("dso_text", { document: WRO, onderdeel: "artikel 999" }, { r: (q) => (tekst(q) ? incomplete.r(q) : unlinked()) });
    expect(e.message).toBe(`${unread("artikel 999")} ${WRO_SKIPPED} This plan gives no usable link.`);
  });

  test("a complete plan without the part: the input is wrong", async () => {
    const e = await fails("dso_text", { document: WRO, onderdeel: "artikel 999" });
    expect(e._tag).toBe("ToolInputError");
    expect(e.message).toBe(`No part of the rules of this plan is called artikel 999. ${WRO_SKIPPED}`);
    expect(e.hint).toContain("leave onderdeel out");
  });

  test("a part of a toelichting is named as not read", async () => {
    const r = reply(made(["Regels"], ["Artikel 1 A", "Regels"], ["Toelichting"], ["Windmolens", "Toelichting"]));
    const e = await fails("dso_text", { document: WRO, onderdeel: "windmolens" }, { r });
    expect(e.message).toBe("No part of the rules of this plan is called windmolens. Not read here: Toelichting.");
  });

  test("bijlagen that are not those of the rules are named as not read", async () => {
    const r = reply(made(["Regels"], ["Artikel 1 A", "Regels"], ["Bijlagen"], ["Bijlage 1 Staat van bedrijfsactiviteiten", "Bijlagen"]));
    const e = await fails("dso_text", { document: WRO, onderdeel: "bijlage 1" }, { r });
    expect(e.message).toBe("No part of the rules of this plan is called bijlage 1. Not read here: Bijlagen.");
  });

  test("only the bijlagen of the rules: they are read, the rules are not recognised", async () => {
    const r = reply(made(["Bijlagen bij regels"], ["Bijlage 1 Staat", "Bijlagen bij regels"]));
    const out = await call("dso_text", { document: WRO, onderdeel: "bijlage 1" }, { r });
    expect(out.tekst).toContain("Over de Bijlage 1 Staat");
    expect(notes(out)).toContain("No part of the text that was read was recognised as the rules of this plan: a missing article says nothing.");
    const e = await fails("dso_text", { document: WRO, onderdeel: "artikel 24" }, { r });
    expect(e.message).toBe(`${unrecognised("artikel 24")} ${READ}`);
  });

  test("at most ten skipped parts are named", async () => {
    const tops = Array.from({ length: 12 }, (_, i): [string] => [`Kaart ${i + 1}`]);
    const e = await fails("dso_text", { document: WRO, onderdeel: "artikel 9" }, { r: reply(made(["Regels"], ...tops)) });
    expect(e.message).toEndWith("Kaart 10 and 2 more.");
    expect(e.message).not.toContain("Kaart 11");
  });
});

describe("dso_text of an old plan: what points inside a part", () => {
  test.each([
    ["artikel 4.2.1 onder a", "4.2.1 "],
    ["artikel 4.2 sub a", "4.2 "],
    ["artikel 4 lid 99", "Artikel 4 "],
  ])("%s shows the part above", async (onderdeel, shown) => {
    const out = await call("dso_text", { document: WRO, onderdeel });
    expect(out.onderdeel).toStartWith(shown);
    expect(notes(out)).toContain(`No part that was read is called ${onderdeel}: shown is the part above it.`);
  });

  test.each(["lid 4.2", "artikel 4 lid 2", "artikel 4 lid 4.2"])("%s is 4.2 itself", async (onderdeel) => {
    const out = await call("dso_text", { document: WRO, onderdeel });
    expect(out.onderdeel).toStartWith("4.2 ");
    expect(notes(out)).not.toContain("part above it");
  });

  test("a heading with such a word is found by its full wording", async () => {
    const r = reply(made(["Regels"], ["Bouwen onder voorwaarden", "Regels"]));
    const out = await call("dso_text", { document: WRO, onderdeel: "bouwen onder voorwaarden" }, { r });
    expect(out.onderdeel).toBe("Bouwen onder voorwaarden");
    expect(notes(out)).not.toContain("part above it");
  });
});

describe("dso_text of an old plan: length while pages are missing", () => {
  const incomplete = { r: endless(articles) };

  test("the cut note and the vanaf hint tell what was read", async () => {
    const out = await call("dso_text", { document: WRO, onderdeel: "artikel 4" }, incomplete);
    expect(notes(out)).toMatch(/The text is cut at 8000 of \d+ characters that were read: read on with vanaf=8000\./);
    const e = await fails("dso_text", { document: WRO, onderdeel: "artikel 4", vanaf: 90_000 }, incomplete);
    expect(e.hint).toMatch(/^This part is \d+ characters long, as far as it was read\.$/);
  });

  test("a complete plan says neither", async () => {
    const out = await call("dso_text", { document: WRO, onderdeel: "artikel 4" });
    expect(notes(out)).toContain("characters: read on with vanaf=8000.");
    const e = await fails("dso_text", { document: WRO, onderdeel: "artikel 4", vanaf: 90_000 });
    expect(e.hint).toBe("This part is 8727 characters long.");
  });
});

describe("dso_text of an old plan: zoek without hits", () => {
  const incomplete = { r: endless(articles) };
  const both = { r: endless(() => bijlagenOnly()) };
  const unrecognised = "The rules of this plan were not searched: none were recognised.";

  test.each([
    ["all pages read", {}, `No part of the rules of this plan matched zoek. That does not mean it does not cover it: try another word. ${WRO_SKIPPED}`],
    ["pages missing", incomplete, `No part of the rules on the pages that were read matched zoek: try another word. ${WRO_SKIPPED}`],
    ["pages missing and no rules seen", both, `${unrecognised} ${NO_RULES_SKIPPED}`],
    ["no rules", { r: noRules }, `${unrecognised} ${NO_RULES_SKIPPED}`],
    ["an empty list", { r: reply(made()) }, unrecognised],
  ])("%s", async (_label, fake, said) => {
    const out = await call("dso_text", { document: WRO, zoek: "zzzzzz" }, fake);
    expect(out.treffers).toBeUndefined();
    expect(out.let_op).toContain(said);
  });

  test("a word that only the toelichting has: it is named as not read", async () => {
    const r = reply(made(["Regels"], ["Artikel 1 A", "Regels"], ["Toelichting"], ["Windmolens", "Toelichting"]));
    const out = await call("dso_text", { document: WRO, zoek: "windmolens" }, { r });
    expect(notes(out)).toContain("No part of the rules of this plan matched zoek. That does not mean it does not cover it: try another word. Not read here: Toelichting.");
  });
});

describe("dso_text of a document: what is not there", () => {
  test.each(["toelichting", "artikel 999 onder a"])("%s is not said to be missing from the document", async (onderdeel) => {
    const e = await fails("dso_text", { document: UTRECHT_PLAN, onderdeel });
    expect(e.message).toBe(`No part that is read here is called ${onderdeel}. A toelichting is not read here.`);
    expect(e.hint).toContain("leave onderdeel out");
  });

  test.each([
    ["artikel 4.9 onder a", "artikel 4.9 "],
    ["artikel 4.9, eerste lid", "artikel 4.9 "],
    ["artikel 4.9 aanhef en onder a", "artikel 4.9 "],
    ["artikel 4.9, lid 77", "artikel 4.9 "],
    ["artikel 4.9 lid 1 onder a", "artikel 4.9 lid 1"],
  ])("%s shows the part above", async (onderdeel, shown) => {
    const out = await call("dso_text", { document: UTRECHT_PLAN, onderdeel });
    expect(out.onderdeel).toStartWith(shown);
    expect(notes(out)).toContain(`No part that was read is called ${onderdeel}: shown is the part above it.`);
  });
});

describe("dso_text of an old plan: above when pages are missing", () => {
  const incomplete = { r: endless(articles) };

  test.each(["artikel 4.2.1 onder a", "artikel 4 lid a", "artikel 4.2.9 onder a"])("%s is said as on a complete plan", async (onderdeel) => {
    const out = await call("dso_text", { document: WRO, onderdeel }, incomplete);
    expect(notes(out)).toContain(`No part that was read is called ${onderdeel}: shown is the part above it.`);
  });
});

describe("dso_text of an old plan: several parts above", () => {
  const r = reply(made(["Regels"], ["Artikel 2 A", "Regels"], ["Artikel 2 B", "Regels"]));
  const rows = ["artikel 2 #1", "artikel 2 #2"];

  test.each(["artikel 2 onder a", "artikel 2.1"])("%s gives the parts above", async (onderdeel) => {
    const out = await call("dso_text", { document: WRO, onderdeel }, { r });
    expect(out.meerdere.map((row: Obj) => row.onderdeel)).toEqual(rows);
    expect(notes(out)).toContain(`No part that was read is called ${onderdeel}: these are the parts above it. Give one of the onderdeel values.`);
    expect(notes(out)).not.toContain("Several parts match");
  });

  test("the parts themselves match", async () => {
    const out = await call("dso_text", { document: WRO, onderdeel: "artikel 2" }, { r });
    expect(notes(out)).toContain("Several parts match artikel 2: give one of the onderdeel values.");
  });
});

describe("dso_text of an old plan: only the bijlagen of the rules", () => {
  test("zoek without hits says that those were searched", async () => {
    const r = reply(made(["Bijlagen bij regels"], ["Bijlage 1 Staat", "Bijlagen bij regels"]));
    const out = await call("dso_text", { document: WRO, zoek: "zzzzzz" }, { r });
    expect(out.let_op).toContain("No bijlage that was read matched zoek; the rules of this plan were not searched: none were recognised.");
  });
});

describe("dso_text of a document: names of leden and several parts", () => {
  /** Two articles 1.1, the second with a lid. */
  const twice = {
    p: (q: Request) => {
      if (!q.path.endsWith("/documentstructuur")) return undefined;
      const part = (type: string, identificatie: string, nummer: string, children: object[] = []) => ({ type, identificatie, kop: `<Kop><Nummer>${nummer}</Nummer></Kop>`, _embedded: { documentComponenten: children } });
      return { _embedded: { documentComponenten: [part("ARTIKEL", "a", "1.1"), part("ARTIKEL", "b", "1.1", [part("LID", "l", "1.")])] } };
    },
  };

  test("a row of meerdere names a lid by its article, and that name is accepted", async () => {
    const out = await call("dso_text", { document: UTRECHT_PLAN, onderdeel: "artikel 1.1 lid 1" }, twice);
    expect(out.onderdeel).toBe("artikel 1.1 #2 lid 1");
    const again = await call("dso_text", { document: UTRECHT_PLAN, onderdeel: out.onderdeel }, twice);
    expect(again.onderdeel).toBe("artikel 1.1 #2 lid 1");
  });

  test.each(["artikel 1.1", "artikel 1.1 onder a", "artikel 1.1 lid 77"])("%s gives the choice", async (onderdeel) => {
    const out = await call("dso_text", { document: UTRECHT_PLAN, onderdeel }, twice);
    expect(out.meerdere.map((r: Obj) => r.onderdeel)).toEqual(["artikel 1.1 #1", "artikel 1.1 #2"]);
    const said = onderdeel === "artikel 1.1" ? `Several parts match ${onderdeel}: give one of the onderdeel values.` : `No part that was read is called ${onderdeel}: these are the parts above it. Give one of the onderdeel values.`;
    expect(notes(out)).toContain(said);
  });

  test("a reference is made shorter at most ten times", async () => {
    const near = await call("dso_text", { document: UTRECHT_PLAN, onderdeel: `artikel 4.9${".1".repeat(10)}` });
    expect(near.onderdeel).toStartWith("artikel 4.9 ");
    const e = await fails("dso_text", { document: UTRECHT_PLAN, onderdeel: `artikel 4.9${".1".repeat(11)}` });
    expect(e.message).toStartWith("No part that is read here is called");
  });
});
