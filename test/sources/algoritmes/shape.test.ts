import { describe, expect, test } from "bun:test";
import { countsOf, detailOf, pageOf, plain, publicUrl, summaryRow, textOf } from "../../../src/sources/algoritmes/shape.ts";
import { DETAIL, FACETS, FUZZY, SEARCH, type Obj } from "./helpers.ts";

describe("summaryRow", () => {
  const rec = (SEARCH.results as Obj[])[0] as Obj;
  test("a real record becomes a uniform summary row with the built public url", () => {
    const row = summaryRow(rec);
    expect(row).toMatchObject({ lars: "91425951", naam: "hzk-regeling CAF - UHT", organisatie: "Dienst Toeslagen", orgId: "117418", status: "In gebruik", publicatiecategorie: "Impactvolle algoritmes", categorie: "Sociale zekerheid", begin: "2026-01", geregistreerd: "2026-12-16", url: "https://algoritmes.overheid.nl/nl/algoritme/91425951" });
    expect(row.impacttoetsen).toBe("Impact Assessment Mensenrechten en Algoritmes (IAMA)");
    expect(Object.keys(summaryRow({ lars: "1" }))).toEqual(Object.keys(row));
  });
  test("the register page is built from lars, never the record's own url", () => {
    expect(summaryRow({ lars: "71964919", url: "https://www.uwv.nl/x" }).url).toBe("https://algoritmes.overheid.nl/nl/algoritme/71964919");
    expect(publicUrl("71964919")).toBe("https://algoritmes.overheid.nl/nl/algoritme/71964919");
  });
  test("zero-width spaces and edge blanks leave the name; several categories and toetsen are joined", () => {
    const row = summaryRow({ lars: "5", name: "\u200b\u200bBepalen vergoeding (DGS)\u200b ", category: ["Recht", "Werk"], impacttoetsen_grouping: [{ title: "DPIA", link: null }, { title: "IAMA", link: null }] });
    expect(row.naam).toBe("Bepalen vergoeding (DGS)");
    expect(row.categorie).toBe("Recht; Werk");
    expect(row.impacttoetsen).toBe("DPIA; IAMA");
  });
  test("the summary is cut at 300 characters with an ellipsis", () => {
    expect(summaryRow({ lars: "5", description_short: "a".repeat(400) }).samenvatting).toBe(`${"a".repeat(300)}…`);
    expect(summaryRow({ lars: "5", description_short: "<p>Uitleg &amp; meer</p>" }).samenvatting).toBe("Uitleg & meer");
    expect(summaryRow({ lars: "5" }).samenvatting).toBeNull();
  });
  test('a begin_date of "-" is empty; a month name stays', () => {
    expect(summaryRow({ lars: "5", begin_date: "-" }).begin).toBeNull();
    expect(summaryRow({ lars: "5", begin_date: "Januari" }).begin).toBe("Januari");
  });
});

describe("pageOf", () => {
  test("keeps the real total; a matched search is not fuzzy, similar words are", () => {
    const page = pageOf(SEARCH, { page: 1, limit: 2, searchtext: "fraude" });
    expect(page).toMatchObject({ totaal: 84, fuzzy: false });
    expect(page.rows).toHaveLength(2);
    expect(pageOf(FUZZY, { page: 1, limit: 3, searchtext: "risicoprofilering" }).fuzzy).toBe(true);
  });
  test("names the asked-for organisation from the answer's own facet", () => {
    expect(pageOf(FACETS, { page: 1, limit: 1, organisation: "mnre1090" }).org).toEqual({ naam: "Ministerie van Financiën", heeftOnderdelen: true });
    expect(pageOf(FACETS, { page: 1, limit: 1, organisation: "gm9999" }).org).toBeUndefined();
  });
});

describe("text helpers", () => {
  test("plain trims and drops empties; textOf converts HTML", () => {
    expect(plain("  a \u200b b ")).toBe("a b");
    expect(plain("  ")).toBeNull();
    expect(plain(5)).toBeNull();
    expect(textOf("<div><p>Wet &amp; regel</p><p>· Awb</p></div>")).toBe("Wet & regel\n· Awb");
    expect(textOf("<div></div>")).toBeNull();
  });
});

describe("countsOf", () => {
  const body = { page: 1, limit: 1 };
  test("counts of 0 are dropped, labels trimmed, keys kept as they are, has_children kept", () => {
    const c = countsOf({ total_count: 3, filter_data: { organisation: [{ key: "a ", label: " A ", count: 3, has_children: true }, { key: "b", label: "B", count: 0 }, { label: "no key", count: 1 }] } }, body);
    expect(c).toEqual({ totaal: 3, fuzzy: false, facets: { organisation: [{ waarde: "a ", label: "A", aantal: 3, hasChildren: true }] } });
  });
  test("the real facets: the organisation type whose key and label differ keeps both", () => {
    expect(countsOf(FACETS, body).facets.organisationtype?.find((r) => r.waarde === "veiligheidsregio")?.label).toBe("Regionaal samenwerkingsorgaan");
  });
});

describe("detailOf", () => {
  const d = detailOf(DETAIL);
  test("identity, built url, no null fields", () => {
    expect(d).toMatchObject({ lars: "91425951", naam: "hzk-regeling CAF - UHT", organisatie: "Dienst Toeslagen", orgId: "117418", begin: "2026-01", geregistreerd: "2026-12-16", contact: "algoritmeregister@toeslagen.nl", website: "https://hzkregeling.nl/", url: "https://algoritmes.overheid.nl/nl/algoritme/91425951" });
    for (const v of Object.values(d)) expect(v).not.toBeNull();
    expect(d.einde).toBeUndefined();
  });
  test("sections are plain text; the lawful basis carries its links; impact assessments are named", () => {
    expect(String(d.doel).startsWith("Het doel van het algoritme")).toBe(true);
    expect(String(d.doel)).not.toContain("<p>");
    expect(String(d.wettelijkeGrondslag)).toContain("Wetten Overheid: https://wetten.overheid.nl/BWBR0047436/2026-04-01#Hoofdstuk3");
    expect(String(d.impacttoetsen)).toContain("Impact Assessment Mensenrechten en Algoritmes (IAMA)");
    expect(String(d.tags)).toContain("huurtoeslag");
  });
  test("a long section is cut at 4 000 characters and named in notities", () => {
    const long = detailOf({ ...DETAIL, goal: `<p>${"x".repeat(5000)}</p>` });
    expect(String(long.doel).length).toBe(4001);
    expect(String(long.doel).endsWith("…")).toBe(true);
    expect(long.notities).toEqual(["Cut at 4000 characters: doel. Full text: https://algoritmes.overheid.nl/nl/algoritme/91425951"]);
    expect(d.notities).toBeUndefined();
  });
  test("cutting a section keeps its links whole", () => {
    const d2 = detailOf({ ...DETAIL, lawful_basis: "x".repeat(5000), lawful_basis_grouping: [{ title: "Awb", link: "https://wetten.overheid.nl/BWBR0005537" }] });
    expect(String(d2.wettelijkeGrondslag)).toBe(`${"x".repeat(4000)}…\nAwb: https://wetten.overheid.nl/BWBR0005537`);
    expect(JSON.stringify(d2.notities)).toContain("wettelijkeGrondslag");
  });
  test("the body's own page, source code and processing register are kept", () => {
    expect(detailOf({ ...DETAIL, url: "https://www.uwv.nl/x", publiccode: "https://github.com/x/y", process_index_url: "https://avg.example.nl" })).toMatchObject({ eigenPagina: "https://www.uwv.nl/x", broncode: "https://github.com/x/y", verwerkingsregister: "https://avg.example.nl" });
  });
});
