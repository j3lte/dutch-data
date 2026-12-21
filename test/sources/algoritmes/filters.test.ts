import { describe, expect, test } from "bun:test";
import { impactAssessment, isOrgId, ministry, organisationType, pickOne, pickOrganisation, resolvedFilters, type OrgRow } from "../../../src/sources/algoritmes/filters.ts";
import { orgRows } from "../../../src/sources/algoritmes/shape.ts";
import { FACETS } from "./helpers.ts";

const ROWS: OrgRow[] = orgRows(FACETS as never);

function message(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    return JSON.stringify(e);
  }
  return "";
}

describe("isOrgId", () => {
  test.each(["gm0344", "GM0344", "pv26", "mnre1090", "so0854", "zb000312", "189378", "oorg10004"])("%s is an org id", (s) => expect(isOrgId(s)).toBe(true));
  test.each(["Belastingdienst", "Utrecht", "Gemeente Utrecht", "Den Haag", "Rijkswaterstaat", "g"])("%s is a name", (s) => expect(isOrgId(s)).toBe(false));
});

describe("pickOrganisation", () => {
  test("an exact name, ignoring case", () => {
    expect(pickOrganisation("belastingdienst", ROWS).row?.key).toBe("189378");
    expect(pickOrganisation("Gemeente Den Haag", ROWS).row?.key).toBe("gm0518");
  });
  test("Gemeente <name> wins and Provincie <name> is named in a note (Utrecht, Groningen)", () => {
    const utrecht = pickOrganisation("Utrecht", ROWS);
    expect(utrecht.row?.key).toBe("gm0344");
    expect(utrecht.note).toContain("Provincie Utrecht (pv26)");
    expect(pickOrganisation("Groningen", ROWS).row?.key).toBe("gm0014");
  });
  test("organisatietype steers: provincie + Utrecht is Provincie Utrecht, without a note", () => {
    const p = pickOrganisation("Utrecht", ROWS, "provincie");
    expect(p.row?.key).toBe("pv26");
    expect(p.note).toBeUndefined();
    expect(pickOrganisation("Utrecht", ROWS, "gemeente").row?.key).toBe("gm0344");
  });
  test("a common name goes through the place alias: Den Bosch → Gemeente 's-Hertogenbosch", () => {
    expect(pickOrganisation("Den Bosch", ROWS).row?.key).toBe("gm0796");
  });
  test("the one organisation containing all words is picked", () => {
    expect(pickOrganisation("Toeslagen", ROWS).row?.key).toBe("117418");
    expect(pickOrganisation("Financiën", ROWS).row?.key).toBe("mnre1090");
  });
  test("several candidates: an input error listing label, key and count, biggest first", () => {
    // waterschap steers to prefixes that do not exist here, so "Utrecht" is only contained in several names
    const t = message(() => pickOrganisation("Utrecht", ROWS, "waterschap"));
    expect(t).toContain("matches 5 organisations");
    expect(t.indexOf("Gemeente Utrecht (gm0344, 45)")).toBeLessThan(t.indexOf("Provincie Utrecht (pv26, 8)"));
  });
  test("nothing matches: no row, and the names that share a word as suggestions", () => {
    const p = pickOrganisation("Zorgverzekeraar Groningen", ROWS);
    expect(p.row).toBeUndefined();
    expect(p.suggestions?.[0]).toBe("Gemeente Groningen (gm0014, 15)");
    expect(pickOrganisation("Zorgverzekeraar", ROWS).suggestions).toEqual([]);
  });
});

describe("closed lists", () => {
  test("impact assessments: short form, full label, any case, unique part", () => {
    expect(impactAssessment("IAMA")).toBe("Impact Assessment Mensenrechten en Algoritmes (IAMA)");
    expect(impactAssessment("dpia")).toBe("Data Protection Impact Assessment (DPIA)");
    expect(impactAssessment("Pre-scan DPIA")).toBe("Pre-scan DPIA");
    expect(impactAssessment("Uthiek")).toBe("Utrecht Uthiek Assessment");
    expect(impactAssessment("FRAIA")).toBe("Fundamentele Rechten en Algoritme Impact Assessment (FRAIA)");
    expect(message(() => impactAssessment("xyz"))).toContain("IAMA");
  });
  test("categories resolve ignoring case and a unique part; an unknown one lists all 16", () => {
    expect(resolvedFilters({ categorie: "verkeer" }).category).toBe("Verkeer");
    expect(resolvedFilters({ categorie: "sociale zekerheid" }).category).toBe("Sociale zekerheid");
    expect(resolvedFilters({ categorie: "veiligheid" }).category).toBe("Openbare orde en veiligheid");
    const t = message(() => pickOne("auto", ["Verkeer", "Wonen"], "categorie"));
    expect(t).toContain("is not a known value");
    expect(t).toContain("Verkeer; Wonen");
  });
  test("ministerie: key, full name or part → the relatie_ministerie key", () => {
    expect(ministry("Financiën")).toBe("Financiën");
    expect(ministry("ministerie van financien")).toBe("Financiën");
    expect(ministry("Sociale Zaken en Werkgelegenheid")).toBe("Sociale Zaken en Werkgelegenheid");
    expect(ministry("Economische Zaken")).toBe("Economische Zaken");
    expect(ministry("Economische Zaken en Klimaat")).toBe("Economische Zaken en Klimaat");
    expect(ministry("Justitie")).toBe("Justitie en Veiligheid");
    expect(message(() => ministry("Defensie"))).toContain("Financiën");
  });
  test("organisatietype: key, label, hyphens; unknown lists the 30", () => {
    expect(organisationType("gemeente")).toBe("gemeente");
    expect(organisationType("Zelfstandig bestuursorgaan")).toBe("zelfstandig_bestuursorgaan");
    expect(organisationType("regionaal-samenwerkingsorgaan")).toBe("regionaal_samenwerkingsorgaan");
    expect(message(() => organisationType("bedrijf"))).toContain("nationaal_overig");
  });
  test("resolvedFilters builds the upstream keys and trims; leverancier is sent as given", () => {
    expect(resolvedFilters({ zoek: " fraude ", organisatietype: "provincie", ministerie: "Financiën", status: "In gebruik", publicatiecategorie: "Overige algoritmes", leverancier: "Xxllnc" })).toEqual({
      searchtext: "fraude",
      organisationtype: "provincie",
      relatie_ministerie: "Financiën",
      status: "In gebruik",
      publicationcategory: "Overige algoritmes",
      provider: "Xxllnc",
    });
    expect(resolvedFilters({})).toEqual({});
  });
  test("zoek over 1 000 characters is refused", () => {
    expect(message(() => resolvedFilters({ zoek: "x".repeat(1001) }))).toContain("1000");
  });
});
