/** The texts of an answer that depend on what was left out and on how a thing ended. */
import { describe, expect, test } from "bun:test";
import { moreObjects } from "../../../src/sources/kadaster/notes.ts";
import { administratief, areaNotes, dateNotes, registerNotes, stateNotes } from "../../../src/sources/kadaster/answer.ts";
import type { PandFacts } from "../../../src/sources/kadaster/model.ts";
import type { Row } from "../../../src/sources/kadaster/timeline.ts";

const TODAY = "2026-07-01";

function row(vanaf: string, tot: string | null, status: string, geregistreerd = vanaf): Row<PandFacts> {
  return { vanaf, tot, nu: tot === null, facts: { status, bouwjaar: 1893 }, gewijzigd: "status", document: "DOC-1", geregistreerd, inOnderzoek: [] };
}

describe("administratief: what was left out, and why", () => {
  test("nothing left out gives no text", () => {
    expect(administratief({ aantal: 0, anders: [] })).toBeUndefined();
  });

  test("one version is no plural", () => {
    expect(administratief({ aantal: 1, anders: ["document"] })).toBe("1 version left out: differing in document only");
  });

  test("the reasons: what differs, only the registration, or valid for no day", () => {
    expect(administratief({ aantal: 2, anders: [] })).toBe("2 versions left out: differing in the registration only");
    expect(administratief({ aantal: 2, anders: ["zelfde dag"] })).toBe("2 versions left out: valid for no day");
    expect(administratief({ aantal: 3, anders: ["document", "zelfde dag"] })).toBe("3 versions left out: differing in document only, or valid for no day");
  });
});

describe("how a thing ended and when it began", () => {
  const rows = [row("2010-06-10", "2018-03-13", "Pand in gebruik"), row("2018-03-13", null, "Pand gesloopt")];

  test("the end counts on the days asked, without naming values the thing does not have", () => {
    const pand = { id: "0344100000131504", rows };
    expect(stateNotes("pand", pand, ["2015-01-01"])).toEqual([]);
    const [text] = stateNotes("pand", pand, [TODAY]);
    expect(text).toBe('The pand 0344100000131504 has the status "Pand gesloopt" from 2018-03-13. The other values of that row are the last registered ones.');
    expect(text).not.toMatch(/area|use\b/);
  });

  test("an end with its own end is a period, also by mistake or never built", () => {
    const closed = (status: string) => stateNotes("pand", { id: "p", rows: [row("2018-03-13", "2019-01-01", status)] }, ["2018-06-01"])[0];
    expect(closed("Pand gesloopt")).toBe('The pand p has the status "Pand gesloopt" from 2018-03-13 until 2019-01-01. The other values of that row are the last registered ones.');
    expect(closed("Pand ten onrechte opgevoerd")).toBe('The pand p was registered by mistake ("Pand ten onrechte opgevoerd" from 2018-03-13 until 2019-01-01).');
    expect(closed("Niet gerealiseerd pand")).toBe('The pand p was planned and never built ("Niet gerealiseerd pand" from 2018-03-13 until 2019-01-01).');
  });

  test("a day in a gap or after the end has no version", () => {
    const rows = [row("2010-01-01", "2011-01-01", "Pand in gebruik"), row("2012-01-01", "2013-01-01", "Pand in gebruik")];
    const gap = "The register has no version of it that counted on 2011-06-01.";
    expect(dateNotes(rows, "2011-06-01")).toEqual([gap]);
    expect(dateNotes(rows, "2014-01-01")).toEqual(["The register has no version of it that counted on 2014-01-01."]);
    expect(dateNotes(rows, "2012-06-01")).toEqual([]);
  });

  test.each(["Pand ten onrechte opgevoerd", "Niet gerealiseerd pand"])("a day with the status %s says it", (status) => {
    expect(dateNotes([row("2010-01-01", null, status)], "2012-01-01")).toEqual([`On 2012-01-01 the register had it as "${status}".`]);
  });

  test("at most five other objects of an address are named", () => {
    const others = [1, 2, 3, 4, 5, 6, 7].map((i) => `o${i}`);
    expect(moreObjects("me", "s", others)).toBe('8 objects have this address. The answer follows me ("s"). The others: o1, o2, o3, o4, o5 and 2 more.');
    expect(moreObjects("me", "s", others.slice(0, 5))).toEndWith("o4, o5.");
  });

  test("an area of 1 m2 is mostly a placeholder, not always", () => {
    const objects = [{ ...row("2010-01-01", null, "s"), facts: { status: "s", oppervlakteM2: 1, gebruiksdoelen: [], panden: [], hoofdadres: "" } }];
    expect(areaNotes("verblijfsobject", objects)[0]).toStartWith("An area of 1 m2 is mostly a placeholder");
  });

  test("a first row from before the register says nothing about the start", () => {
    expect(registerNotes(rows).some((n) => n.includes("before its `vanaf`"))).toBe(true);
    expect(registerNotes([row("2019-02-04", null, "Pand in gebruik")])).toEqual([]);
  });
});
