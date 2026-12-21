import { describe, expect, test } from "bun:test";
import { nameVariants, orgId, pickOrganisation, type OrgRow } from "../../../src/sources/algoritmes/organisation-name.ts";
import { countsOf, orgRows } from "../../../src/sources/algoritmes/shape.ts";
import { FACETS, thrown } from "./helpers.ts";

const ROWS: OrgRow[] = orgRows(countsOf(FACETS, { page: 1, limit: 1 }));

describe("orgId", () => {
  test.each([
    ["gm0344", "gm0344"],
    ["GM0344", "gm0344"],
    ["mnre1090", "mnre1090"],
    ["189378", "189378"],
    ["oorg10004", "oorg10004"],
    ["Gemeente Utrecht (gm0344)", "gm0344"],
    ["Gemeente Utrecht (gm0344, 45)", "gm0344"],
  ])("%s → %s", (s, id) => expect(orgId(s)).toBe(id));
  test.each(["Belastingdienst", "Gemeente Utrecht", "Autoriteit Consument en Markt (ACM)", "Regionale uitvoeringsdienst Utrecht 2.0", "g"])("%s is a name", (s) => expect(orgId(s)).toBeUndefined());
});

describe("pickOrganisation", () => {
  test.each([
    ["belastingdienst", "189378"],
    ["Gemeente Den Haag", "gm0518"],
    ["Den Haag", "gm0518"],
    ["'s-Gravenhage", "gm0518"],
    ["Gemeente 's-Gravenhage", "gm0518"],
    ["The Hague", "gm0518"],
    ["Den Bosch", "gm0796"],
    ["Gemeente Den Bosch", "gm0796"],
    ["Friesland", "pv21"],
    ["Provincie Friesland", "pv21"],
    ["UWV", "zb000117"],
    ["OCW", "mnre1109"], // not the Inspectie van het Onderwijs (OCW)
    ["LVVN", "mnre1153"],
    ["Uitvoeringsinstituut Werknemersverzekeringen (UWV)", "zb000117"],
    ["UWV (Uitvoeringsinstituut Werknemersverzekeringen)", "zb000117"],
    ["Ministerie van Economische Zaken en Klimaat (EZK)", "mnre1045"],
    ["Inspectie van het Onderwijs (OCW)", "oorg12355"],
    ["Ministerie van OCW", "mnre1109"],
    ["Ministerie VWS", "mnre1025"],
    ["Ministerie van Landbouw, Visserij, Voedselzekerheid en Natuur", "mnre1153"],
    ["Ministerie van Economische Zaken", "mnre1045"],
    ["Financiën", "mnre1090"],
  ])("%s → %s, without a note", (name, key) => {
    const pick = pickOrganisation(name, ROWS);
    expect(pick.row?.key).toBe(key);
    expect(pick.note).toBeUndefined();
  });

  test("Gemeente <name> wins and Provincie <name> is named in a note (Utrecht, Groningen)", () => {
    const utrecht = pickOrganisation("Utrecht", ROWS);
    expect(utrecht.row?.key).toBe("gm0344");
    expect(utrecht.note).toContain("Provincie Utrecht (pv26)");
    expect(pickOrganisation("Groningen", ROWS).row?.key).toBe("gm0014");
  });

  test.each([
    ["Utrecht", "provincie", "pv26"],
    ["Utrecht", "gemeente", "gm0344"],
    ["Haaglanden", "omgevingsdienst", "so0700"],
    ["IJsselland", "GGD", "so0670"],
  ])("organisatietype steers: %s + %s → %s, without a note", (name, type, key) => {
    const pick = pickOrganisation(name, ROWS, type);
    expect(pick.row?.key).toBe(key);
    expect(pick.note).toBeUndefined();
  });

  test.each([
    ["Toeslagen", "117418"],
    ["Rijk", "so0840"],
    ["GGD", "so0670"],
    ["Waterschap De Stichtse Rijnlanden", "ws0636"],
  ])("%s is only part of one name (%s): picked, and the note says as what", (name, key) => {
    const pick = pickOrganisation(name, ROWS);
    expect(pick.row?.key).toBe(key);
    expect(pick.note).toContain(`is taken as ${pick.row?.label}`);
  });

  test("several candidates: an input error listing label, key and count, biggest first; a candidate can be sent back", () => {
    // waterschap steers to prefixes that do not exist here, so "Utrecht" is only contained in several names
    const t = thrown(() => pickOrganisation("Utrecht", ROWS, "waterschap"));
    expect(t).toContain("matches 5 organisations");
    expect(t.indexOf("Gemeente Utrecht (gm0344, 45)")).toBeLessThan(t.indexOf("Provincie Utrecht (pv26, 8)"));
    expect(orgId("Gemeente Utrecht (gm0344, 45)")).toBe("gm0344");
  });

  test("nothing matches: no row, and suggestions only from distinctive words", () => {
    const p = pickOrganisation("Zorgverzekeraar Groningen", ROWS);
    expect(p.row).toBeUndefined();
    expect(p.suggestions?.[0]).toBe("Gemeente Groningen (gm0014, 15)");
    expect(pickOrganisation("Gemeente Blaricum", ROWS).suggestions).toEqual([]);
  });
});

describe("nameVariants", () => {
  test("no duplicates, no blanks; an abbreviation is replaced, not added", () => {
    expect(nameVariants("Gemeente Utrecht")).toEqual(["gemeente utrecht"]);
    expect(nameVariants("!!")).toEqual([]);
    expect(nameVariants("SVB")).toEqual(["sociale verzekeringsbank"]);
  });
});
