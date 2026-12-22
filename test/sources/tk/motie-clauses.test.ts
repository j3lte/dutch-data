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
    "spreekt zich uit voor de norm;",
  ])("after a comma the dictum opens: %j", (dictum) => {
    expect(motie(`overwegende dat de uitstoot oploopt,\n${dictum}`)?.dictum).toEqual([dictum.replace("\n", " ")]);
  });
});
