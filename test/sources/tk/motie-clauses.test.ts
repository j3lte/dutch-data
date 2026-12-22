// Offline: where a motie's clauses start and end.
import { describe, expect, test } from "bun:test";
import { motieParts } from "../../../src/sources/tk/xml.ts";

describe("motieParts clause ends", () => {
  const comma = "overwegende dat de wachttijden oplopen,\nverzoekt de regering die te halveren,\nen gaat over tot de orde van de dag.";
  test.each([false, true])("a comma before the dictum does not swallow it (visual lines: %p)", (visual) => {
    expect(motieParts(comma, [], visual)?.dictum).toEqual(["verzoekt de regering die te halveren,"]);
  });

  test.each([false, true])("two requests ending in commas stay two (visual lines: %p)", (visual) => {
    const two = "constaterende dat X,\nverzoekt de regering A te doen,\nverzoekt de regering tevens B te doen,\nen gaat over tot de orde van de dag.";
    expect(motieParts(two, [], visual)?.dictum).toHaveLength(2);
  });

  test("XML: every opener line opens a clause", () => {
    const t = "overwegende dat X\nvraagt de regering Y\nen gaat over tot de orde van de dag.";
    expect(motieParts(t).dictum).toEqual(["vraagt de regering Y"]);
  });

  test.each(["verzoekt de regering Y te doen, en gaat over tot de orde van de dag.", "verzoekt de regering Y te doen, en gaat\nover tot de orde van de dag."])(
    "the closing formula inside a line: %j",
    (dictum) => {
      expect(motieParts(`overwegende dat X;\n${dictum}\nVan der Plas`, [], true)?.dictum).toEqual(["verzoekt de regering Y te doen,"]);
    },
  );

  test("a scan whose text is out of order gives no clauses", () => {
    const scan = "overwegende dat X;\nverzoekt de regering routes voor\nen gaat over tot de orde van de dag.\nVan der Plas\nwerken, waaronder tenminste een brief aan jongeren,";
    expect(motieParts(scan, [], true)).toBeUndefined();
  });

  test.each(["en gaat\nover tot de orde van de dag.", "en gaat over\ntot de orde van de\ndag."])("a wrapped closing formula with signatories is in order: %j", (slot) => {
    expect(motieParts(`verzoekt de regering Y te doen,\n${slot}\nVan der Plas\nde Groot`, [], true)?.dictum).toEqual(["verzoekt de regering Y te doen,"]);
  });

  test("page footers inside a clause are left out", () => {
    const page = "constaterende dat de richtlijnen verplichten\n\nkst-36984-35\nISSN 0921 - 7371\n’s-Gravenhage 2026\n\nTweede Kamer, vergaderjaar 2026–2027, 36 984 (R2222), nr. 35\n\n1\n\ntot bescherming;\nverzoekt de regering B te doen,\nen gaat over tot de orde van de dag.";
    expect(motieParts(page, [], true)?.constaterende).toEqual(["constaterende dat de richtlijnen verplichten tot bescherming;"]);
  });
});

describe("motieParts dictum openers inside a sentence (PDF lines)", () => {
  const motie = (body: string) => motieParts(`${body}\nen gaat over tot de orde van de dag.`, [], true);

  test.each([
    "overwegende dat de stikstofuitstoot sterk\ndraagt bij aan de druk op de natuur;",
    "constaterende dat de Kamer een motie aannam die\nverzoekt de regering de norm te halen;",
    "overwegende dat het besluit veel\nroept vragen op bij gemeenten;",
    "overwegende dat de minister in de brief\nspreekt over uitstel en het verdrag uit 1951;",
    "overwegende dat de minister, anders dan in de brief,\nspreekt over uitstel en het verdrag uit 1951;",
  ])("a wrapped line stays in its clause: %j", (body) => {
    const r = motie(body);
    expect(r?.dictum).toEqual([]);
    expect([...(r?.constaterende ?? []), ...(r?.overwegende ?? [])]).toEqual([body.replace("\n", " ")]);
  });

  test.each([
    "verzoekt de regering de norm te halen;",
    "verzoekt het kabinet de norm te halen;",
    "verzoekt de Voorzitter de norm te halen;",
    "verzoekt de ministers de norm te halen;",
    "verzoekt de bewindspersonen de norm te halen;",
    "verzoekt de staatssecretarissen de norm te halen;",
    "vraagt de regering de norm te halen;",
    "roept het kabinet op de norm te halen;",
    "spreekt als haar mening\nuit dat de norm gehaald moet worden;",
    "spreekt uit dat de norm gehaald moet worden;",
    "spreekt haar zorgen uit over de norm;",
    "verzoekt de demissionaire regering de norm te halen;",
    "verzoekt het demissionaire kabinet de norm te halen;",
    "roept de demissionaire regering op de norm te halen;",
    "verzoekt de informateur de norm te halen;",
    "verzoekt alle ministers de norm te halen;",
    "verzoekt de Algemene Rekenkamer de norm te onderzoeken;",
    "verzoekt de vaste commissie de norm te bespreken;",
    "spreekt de wens uit dat de norm gehaald wordt;",
    "spreekt zijn afkeuring uit over de norm;",
    "zegt het vertrouwen in de minister op;",
    "spreekt zich uit voor de norm;",
  ])("after a comma the dictum opens: %j", (dictum) => {
    expect(motie(`overwegende dat de uitstoot oploopt,\n${dictum}`)?.dictum).toEqual([dictum.replace("\n", " ")]);
  });
});

describe("motieParts around page footers", () => {
  const clauses = (body: string) => motieParts(`${body}\nen gaat over tot de orde van de dag.`, [], true);
  const FOOT = "kst-36984-35\nISSN 0921 - 7371";

  test.each(["’s-Gravenhage 2026", "‘s-Gravenhage 2026", "'s-Gravenhage 2026"])("footer %j", (town) => {
    expect(clauses(`overwegende dat de\n\n${town}\n\nnorm geldt;`)?.overwegende).toEqual(["overwegende dat de norm geldt;"]);
  });

  test("a page number on its own before the footer is left out", () => {
    expect(clauses(`overwegende dat de\n\n1\n\n${FOOT}\n\nnorm geldt;`)?.overwegende).toEqual(["overwegende dat de norm geldt;"]);
  });

  test("a number that ends a line of the sentence before the footer stays", () => {
    expect(clauses(`overwegende dat de norm van\n30\n${FOOT}\n\ndagen geldt;`)?.overwegende).toEqual(["overwegende dat de norm van 30 dagen geldt;"]);
  });

  test("a number after the footer with text right after it stays", () => {
    expect(clauses(`overwegende dat de norm van\n\n${FOOT}\n\n30\ndagen geldt;`)?.overwegende).toEqual(["overwegende dat de norm van 30 dagen geldt;"]);
  });

  test("only one number after a footer is a page number", () => {
    expect(clauses(`overwegende dat de norm van\n\n${FOOT}\n\n2\n\n30\n\ndagen geldt;`)?.overwegende).toEqual(["overwegende dat de norm van 30 dagen geldt;"]);
  });
});
