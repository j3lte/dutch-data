/** dso_text: the text of one document or old plan. */
import { describe, expect, test } from "bun:test";
import { fixture } from "./fixtures.ts";
import { call, fails, notes, ONLY_P, ONLY_R, P_HOST, plans, R_HOST, requests, TODAY, UTRECHT_PLAN, type Obj, type Request } from "./helpers.ts";

const WRO = "NL.IMRO.0344.BPSTADSKANTOVTERM-0601";
const PDF = "NL.IMRO.03440000VIGBPH11-";
const URI = "_akn_nl_act_gm0344_2020_omgevingsplan";
const tekst = (q: Request) => q.path.endsWith("/teksten");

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
    expect(notes(out)).toContain("Artikel 4.9 lid 77 is not in this document: shown is the part above it");
    const e = await fails("dso_text", { document: UTRECHT_PLAN, onderdeel: "artikel 999" });
    expect(e.hint).toContain("leave onderdeel out");
  });

  test("zoek lists the parts with the words", async () => {
    const out = await call("dso_text", { document: UTRECHT_PLAN, zoek: "voorrangsbepaling" });
    expect(out.treffers.map((t: Obj) => t.onderdeel)).toEqual(["artikel 22.1"]);
    expect(out.treffers[0].fragment.length).toBeGreaterThan(0);
    const none = await call("dso_text", { document: UTRECHT_PLAN, zoek: "zzzzzz" });
    expect(none.treffers).toBeUndefined();
    expect(notes(none)).toContain("No part of this document matched");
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
    expect(notes(out)).toContain("Artikel 4.2.9 is not in this document: shown is the part above it");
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
    const page = (n: number) => {
      const base = fixture("texts-actualisering-1") as Obj;
      const self = (i: number) => ({ href: `https://x/teksten?page=${i}` });
      return { ...base, _links: { self: self(n), next: self(n + 1), ...(n > 1 ? { prev: self(n - 1) } : {}) } };
    };
    const out = await call("dso_text", { document: WRO }, { r: (q) => (tekst(q) ? page(Number(q.url.searchParams.get("page") ?? 1)) : undefined) });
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
