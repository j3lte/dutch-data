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
    expect(motieParts(t, [], false).dictum).toEqual(["vraagt de regering Y"]);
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
