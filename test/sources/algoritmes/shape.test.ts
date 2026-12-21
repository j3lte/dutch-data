import { describe, expect, test } from "bun:test";
import { detailOf, facetRows, pageOf, plain, publicUrl, summaryRow, textOf } from "../../../src/sources/algoritmes/shape.ts";
import { DETAIL, FACETS, SEARCH, type Obj } from "./helpers.ts";

describe("summaryRow", () => {
  const rec = (SEARCH.results as Obj[])[0] as Obj;
  test("a real record becomes a uniform summary row with the built public url", () => {
    const row = summaryRow(rec);
    expect(row).toMatchObject({ lars: "91425951", naam: "hzk-regeling CAF - UHT", organisatie: "Dienst Toeslagen", orgId: "117418", status: "In gebruik", publicatiecategorie: "Impactvolle algoritmes", categorie: "Sociale zekerheid", begin: "2026-01", geregistreerd: "2026-12-16", url: "https://algoritmes.overheid.nl/nl/algoritme/91425951" });
    expect(row.impacttoetsen).toBe("Impact Assessment Mensenrechten en Algoritmes (IAMA)");
    expect(Object.keys(summaryRow({ lars: "1" }))).toEqual(Object.keys(row));
  });
  test("the record's own url is null upstream; the page is built from lars", () => {
    expect(rec.url).toBeNull();
    expect(publicUrl("71964919")).toBe("https://algoritmes.overheid.nl/nl/algoritme/71964919");
  });
  test("zero-width spaces and edge blanks leave the name; several categories and toetsen are joined", () => {
    const row = summaryRow({ lars: "5", name: "\u200b\u200bBepalen vergoeding (DGS)\u200b ", category: ["Recht", "Werk"], impacttoetsen_grouping: [{ title: "DPIA", link: null }, { title: "IAMA", link: null }] });
    expect(row.naam).toBe("Bepalen vergoeding (DGS)");
    expect(row.categorie).toBe("Recht; Werk");
    expect(row.impacttoetsen).toBe("DPIA; IAMA");
  });
  test("the summary is cut at 300 characters with an ellipsis; description is the fallback", () => {
    expect(summaryRow({ lars: "5", description_short: "a".repeat(400) }).samenvatting).toBe(`${"a".repeat(300)}…`);
    expect(summaryRow({ lars: "5", description_short: null, description: "<p>Uitleg &amp; meer</p>" }).samenvatting).toBe("Uitleg & meer");
    expect(summaryRow({ lars: "5" }).samenvatting).toBeNull();
  });
  test("pageOf keeps the real total", () => {
    const page = pageOf(SEARCH as never);
    expect(page.totaal).toBe(84);
    expect(page.rows).toHaveLength(2);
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

describe("facetRows", () => {
  test("counts of 0 are dropped, labels trimmed, has_children kept", () => {
    const rows = facetRows({ filter_data: { organisation: [{ key: "a", label: " A ", count: 3, has_children: true }, { key: "b", label: "B", count: 0 }, { label: "no key", count: 1 }] } }, "organisation");
    expect(rows).toEqual([{ waarde: "a", label: "A", aantal: 3, hasChildren: true }]);
  });
  test("the real facets: organisation key and label mismatch of the organisation type is kept", () => {
    const rows = facetRows(FACETS as never, "organisationtype");
    expect(rows.find((r) => r.waarde === "veiligheidsregio")?.label).toBe("Regionaal samenwerkingsorgaan");
  });
});

describe("detailOf", () => {
  const d = detailOf(DETAIL);
  test("identity, built url, no null fields", () => {
    expect(d).toMatchObject({ lars: "91425951", naam: "hzk-regeling CAF - UHT", organisatie: "Dienst Toeslagen", orgId: "117418", begin: "2026-01", geregistreerd: "2026-12-16", contact: "algoritmeregister@toeslagen.nl", website: "https://hzkregeling.nl/", url: "https://algoritmes.overheid.nl/nl/algoritme/91425951" });
    for (const v of Object.values(d)) expect(v).not.toBeNull();
    expect(d.einde).toBeUndefined();
    expect(d.bezwaarprocedure).toBeUndefined();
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
});
