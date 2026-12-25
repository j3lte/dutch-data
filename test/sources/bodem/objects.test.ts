/** objects: BRO characteristics XML to rows. */
import { describe, expect, test } from "bun:test";
import { parseObjects } from "../../../src/sources/bodem/objects.ts";
import { fixture, searchXml, type Kind } from "./helpers.ts";

describe("parseObjects", () => {
  test.each<[Kind, string, number, Record<string, unknown>]>([
    ["cpt", "search-cpt.xml", 7, { id: "CPT000000008607", lat: 52.08682704, lon: 5.1184356, diepteM: 19.98, datum: "1998-05-20", hoogteMNAP: 2.93, referentie: "maaiveld", kwaliteitsregime: "IMBRO/A", inOnderzoek: false }],
    ["bhrgt", "search-bhrgt.xml", 5, { id: "BHR000000347368", diepteM: 5, datum: "2021-06-18", hoogteMNAP: 1.742, kwaliteitsregime: "IMBRO" }],
    ["bhrp", "search-bhrp.xml", 4, { id: "BHR000000003842", diepteM: 1.5, datum: "1992-04", hoogteMNAP: 2.13 }],
    ["bhrg", "search-bhrg.xml", 4, { id: "BHR000000390516", diepteM: 4.6, datum: "2006-03-13", hoogteMNAP: 1.697 }],
  ])("%s fixture", (register, file, count, first) => {
    const r = parseObjects(fixture(file), register);
    expect(r.documents).toBe(count);
    expect(r.parsed).toBe(count);
    expect(r.objects[0]).toMatchObject({ register, ...first });
  });

  test("a CPT start time with clock keeps the day", () => {
    const r = parseObjects(searchXml("cpt", [{ id: "CPT1", lat: 52, lon: 5, date: "2019-03-13T09:51:00+01:00" }]), "cpt");
    expect(r.objects[0]?.datum).toBe("2019-03-13");
  });

  test.each<[string | undefined, string | null]>([
    ["1992", "1992"],
    ["1992-04", "1992-04"],
    ["1992-04-02", "1992-04-02"],
    [undefined, null],
  ])("drilling date %p", (date, want) => {
    const r = parseObjects(searchXml("bhrp", [{ id: "BHR1", lat: 52, lon: 5, date }]), "bhrp");
    expect(r.objects[0]?.datum).toBe(want as string);
  });

  test("unknown depth, under review, water bed; deregistered is counted as parsed and dropped", () => {
    const r = parseObjects(
      searchXml("cpt", [
        { id: "CPT1", lat: 52, lon: 5, underReview: true, referentie: "waterbodem" },
        { id: "CPT2", lat: 52, lon: 5, deregistered: true },
      ]),
      "cpt",
    );
    expect(r.parsed).toBe(2);
    expect(r.objects).toHaveLength(1);
    expect(r.objects[0]).toMatchObject({ diepteM: null, inOnderzoek: true, referentie: "waterbodem", datum: null });
  });

  test("without numberOfDocuments the count is null", () => {
    expect(parseObjects("<html/>", "cpt")).toEqual({ documents: null, parsed: 0, objects: [] });
  });
});

describe("parseObjects on hostile input", () => {
  // quadratic backtracking would take hours here: the normal test timeout is the check
  test("a long whitespace run after a date tag is read once", () => {
    const xml = searchXml("cpt", [{ id: "CPT1", lat: 52, lon: 5 }]).replace("<brocom:voidReason>onbekend</brocom:voidReason>", `${" ".repeat(4_000_000)}x`);
    expect(parseObjects(xml, "cpt").objects[0]?.datum).toBeNull();
  });
});
