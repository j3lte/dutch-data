/** Links from the APIs: only to the official hosts that a user can open without a key. */
import { describe, expect, test } from "bun:test";
import { usableLink } from "../../../src/sources/dso/links.ts";
import { documents } from "./helpers.ts";
import { call, INSIDE, notes, OUTSIDE, planList, plans, regelingen, type Obj, type Request } from "./helpers.ts";

const STAD = "NL.IMRO.0344.BPSTADSKANTOVTERM-0601";
const EVIL = "https://evil.example/a";
const PLAN = "/akn/nl/act/gm0344/2020/omgevingsplan";

describe("usableLink", () => {
  test.each([
    "https://identifier.overheid.nl/akn/nl/act/gm0344/2020/omgevingsplan",
    "https://overheid.nl/x",
    "https://www.ruimtelijkeplannen.nl/documents/a.pdf",
    "https://ruimtelijkeplannen.nl/documents/a.html",
    "https://zoek.officielebekendmakingen.nl/stcrt-2026-1.html",
  ])("keeps %s", (link) => {
    expect(usableLink(link)).toBe(link);
  });

  test.each([
    "javascript:alert(1)",
    "data:text/html,x",
    "http://identifier.overheid.nl/x",
    EVIL,
    "https://overheid.nl.evil.example/x",
    "https://eviloverheid.nl/x",
    "https://user:pw@identifier.overheid.nl/x",
    "https://service.omgevingswet.overheid.nl/publiek/x",
    "https://ruimte.omgevingswet.overheid.nl/ruimtelijke-plannen/api/x",
    "not a url",
    "",
    undefined,
    42,
  ])("drops %p", (link) => {
    expect(usableLink(link)).toBe("");
  });
});

const evilPlan = (): Obj => ({
  ...(plans().find((p) => p.id === STAD) as Obj),
  verwijzingNaarVaststellingsbesluit: "javascript:alert(1)",
  heeftOnderdelen: [{ type: "regels", externeReferenties: [EVIL, "javascript:alert(1)"], heeftObjectgerichteTeksten: [] }],
});

describe("a plan or document without a usable link", () => {
  const r = (q: Request) => (q.path === "/plannen/_zoek" ? planList([evilPlan() as never]) : q.path === `/plannen/${STAD}` ? evilPlan() : undefined);

  test("dso_zoning leaves the link out and says so", async () => {
    const out = await call("dso_zoning", { locatie: OUTSIDE }, { r });
    expect(out.plannen[0].link).toBeUndefined();
    expect(out.plannen[0].opmerking).toContain("This plan gives no usable link.");
  });

  test("dso_text of an old plan too", async () => {
    const out = await call("dso_text", { document: STAD }, { r });
    expect(out.link).toBeUndefined();
    expect(notes(out)).toContain("This plan gives no usable link.");
  });

  test("a later usable candidate is taken", async () => {
    const good = "https://www.ruimtelijkeplannen.nl/documents/b.pdf";
    const plan = { ...evilPlan(), verwijzingNaarVaststellingsbesluit: good };
    const out = await call("dso_text", { document: STAD }, { r: (q) => (q.path === `/plannen/${STAD}` ? plan : undefined) });
    expect(out.link).toBe(good);
  });

  test("a text part drops its own bad link", async () => {
    const tekst = { _embedded: { teksten: [{ id: "a", titel: "Artikel 1 Begrippen", inhoud: "<p>x</p>", volgnummer: 1, kruimelpad: [{ titel: "Regels" }], externeReferentie: { href: EVIL } }] }, _links: {} };
    const out = await call("dso_text", { document: STAD }, { r: (q) => (q.path.endsWith("/teksten") ? tekst : undefined) });
    expect(JSON.stringify(out)).not.toContain("evil.example");
  });

  test("dso_text of a document", async () => {
    const doc = { ...(regelingen(documents()).find((d) => d.identificatie === PLAN) as Obj), publicatieID: EVIL };
    const out = await call("dso_text", { document: PLAN }, { p: (q) => (q.path.startsWith("/regelingen/_akn") && !q.path.endsWith("/documentstructuur") ? doc : undefined) });
    expect(out.link).toBeUndefined();
    expect(notes(out)).toContain("This document gives no usable link.");
  });

  test("a TAM plan with good links keeps them", async () => {
    const out = await call("dso_zoning", { locatie: INSIDE });
    for (const p of out.plannen) expect(p.link).toStartWith("https://");
  });
});
