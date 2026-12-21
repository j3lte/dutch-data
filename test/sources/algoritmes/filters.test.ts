import { describe, expect, test } from "bun:test";
import { KNOWN, impactAssessment, ministry, organisationType, pickOne, provider, resolvedFilters } from "../../../src/sources/algoritmes/filters.ts";
import { countsOf, providerRows } from "../../../src/sources/algoritmes/shape.ts";
import { FACETS, thrown } from "./helpers.ts";

describe("closed lists", () => {
  test("impact assessments: short form, full label, any case, unique part", () => {
    expect(impactAssessment("IAMA")).toBe("Impact Assessment Mensenrechten en Algoritmes (IAMA)");
    expect(impactAssessment("dpia")).toBe("Data Protection Impact Assessment (DPIA)");
    expect(impactAssessment("Pre-scan DPIA")).toBe("Pre-scan DPIA");
    expect(impactAssessment("Uthiek")).toBe("Utrecht Uthiek Assessment");
    expect(impactAssessment("FRAIA")).toBe("Fundamentele Rechten en Algoritme Impact Assessment (FRAIA)");
    expect(thrown(() => impactAssessment("xyz"))).toContain("IAMA");
  });
  test("categories resolve ignoring case and a unique part; an unknown one lists all 16", () => {
    expect(resolvedFilters({ categorie: "verkeer" }).body.category).toBe("Verkeer");
    expect(resolvedFilters({ categorie: "sociale zekerheid" }).body.category).toBe("Sociale zekerheid");
    expect(resolvedFilters({ categorie: "veiligheid" }).body.category).toBe("Openbare orde en veiligheid");
    const t = thrown(() => pickOne("auto", ["Verkeer", "Wonen"], "categorie"));
    expect(t).toContain("is not a known value");
    expect(t).toContain("Verkeer; Wonen");
  });
  test.each([
    ["Financiën", "Financiën"],
    ["ministerie van financien", "Financiën"],
    ["SZW", "Sociale Zaken en Werkgelegenheid"],
    ["Ministerie van SZW", "Sociale Zaken en Werkgelegenheid"],
    ["Ministerie van Financiën (FIN)", "Financiën"],
    ["Justitie", "Justitie en Veiligheid"],
    ["Landbouw, Natuur en Voedselkwaliteit", "Landbouw, Visserij, Voedselzekerheid en Natuur"],
    ["LVVN", "Landbouw, Visserij, Voedselzekerheid en Natuur"],
  ])("ministerie %s → key %s", (value, key) => expect(ministry(value)).toEqual({ key }));
  test("a ministry filed under two keys: the named one is used and the note gives the other", () => {
    expect(ministry("Economische Zaken en Klimaat")).toMatchObject({ key: "Economische Zaken en Klimaat", note: expect.stringContaining('under "Economische Zaken"') });
    expect(ministry("Ministerie van Economische Zaken en Klimaat").key).toBe("Economische Zaken");
    expect(ministry("EZ")).toMatchObject({ key: "Economische Zaken", note: expect.stringContaining('under "Economische Zaken en Klimaat"') });
  });
  test("a ministry without related bodies: the choices, and the way to its own algorithms", () => {
    const t = thrown(() => ministry("Defensie"));
    expect(t).toContain("Financiën");
    expect(t).toContain("own algorithms use organisatie");
  });
  test("organisatietype: key, label, hyphens; an unknown one lists the types in use", () => {
    expect(organisationType("gemeente")).toEqual({ key: "gemeente" });
    expect(organisationType("Zelfstandig bestuursorgaan")).toEqual({ key: "zelfstandig_bestuursorgaan" });
    const t = thrown(() => organisationType("bedrijf"));
    expect(t).toContain("adviescollege");
    expect(t).not.toContain("ggdregio");
  });
  test.each(["omgevingsdienst", "GGD", "ggdregio", "regionaal_samenwerkingsverband", "Regionaal samenwerkingsorgaan"])("organisatietype %s goes to veiligheidsregio, with a note (upstream: 0 hits or a 500)", (type) => {
    expect(organisationType(type)).toEqual({ key: "veiligheidsregio", note: expect.stringContaining("under veiligheidsregio") });
  });
  test("resolvedFilters builds the upstream keys in one order, whatever the order of the input", () => {
    const { body, notes } = resolvedFilters({ status: "In gebruik", publicatiecategorie: "Overige algoritmes", ministerie: "Financiën", organisatietype: "provincie", zoek: "fraude" });
    expect(JSON.stringify(body)).toBe('{"searchtext":"fraude","organisationtype":"provincie","relatie_ministerie":"Financiën","status":"In gebruik","publicationcategory":"Overige algoritmes"}');
    expect(notes).toEqual([]);
    expect(resolvedFilters({})).toEqual({ body: {}, notes: [] });
  });
  test("a value only the live lists have is accepted with those lists", () => {
    const live = { ...KNOWN, categories: [...KNOWN.categories, "Ruimtevaart"] };
    expect(thrown(() => resolvedFilters({ categorie: "Ruimtevaart" }))).toContain("not a known value");
    expect(resolvedFilters({ categorie: "ruimtevaart" }, live).body.category).toBe("Ruimtevaart");
  });
});

describe("provider", () => {
  const rows = providerRows(countsOf(FACETS, { page: 1, limit: 1 }));
  test("the exact spelling wins, the others are named with their counts and blanks", () => {
    const p = provider("Microsoft", rows);
    expect(p.key).toBe("Microsoft");
    expect(p.note).toContain('Only leverancier "Microsoft" (33) is counted');
    expect(p.note).toContain('"Microsoft " (3)');
    expect(provider("Microsoft ", rows).key).toBe("Microsoft ");
    expect(provider("xxllnc", rows)).toMatchObject({ key: "xxllnc", note: expect.stringContaining('"Xxllnc" (70)') });
  });
  test("another case picks the most used spelling, also with variants that differ only in case or non-breaking spaces", () => {
    expect(provider("pinkroccade local government", [...rows].reverse()).key).toBe("PinkRoccade Local Government");
  });
  test("one spelling: no note; an unknown name is sent as typed, with what looks like it", () => {
    expect(provider("Zivver", rows)).toEqual({ key: "Zivver" });
    expect(provider("Government", rows)).toMatchObject({ key: "Government", note: expect.stringContaining("similar: \"PinkRoccade Local Government\" (90)") });
    expect(provider("Foobar", rows)).toEqual({ key: "Foobar", note: 'No leverancier like "Foobar" in the register.' });
    expect(provider("??", rows).note).toContain("No leverancier like");
  });
  test("a long list of look-alikes is bounded", () => {
    const many = Array.from({ length: 14 }, (_, n) => ({ key: `Acme ${n}`, aantal: 1 }));
    expect(provider("acme", many).note).toContain("and 4 more");
  });
});
