// Offline parsing tests: Atom feed, ruling XML (synthetic + live capture), value lists, Open Rechtspraak JSON, XML helpers.
import { describe, expect, test } from "bun:test";
import { parseDoc, sectionsByRole } from "../../../src/sources/rechtspraak/document.ts";
import { parseRechter, parseRechterUitspraak, type OrsPerson, type OrsVerdict } from "../../../src/sources/rechtspraak/judges.ts";
import { parseCodes, parseInstanties, parseRechtsgebieden } from "../../../src/sources/rechtspraak/lists.ts";
import { parseFeed, splitTitle } from "../../../src/sources/rechtspraak/search.ts";
import { decode } from "../../../src/lib/xml.ts";
import { attr, elements, firstText, plainText, rootElement } from "../../../src/sources/rechtspraak/xml.ts";
import { fixture, fixtureJson } from "./fixtures.ts";

describe("Atom feed", () => {
  const f = parseFeed(fixture("feed-synthetic.xml").replace(/^\uFEFF/, ""));
  test("total + entries", () => {
    expect(f.totaal).toBe(2071);
    expect(f.hits.length).toBe(3);
  });
  test("title split into court, ISO date, case numbers (commas kept)", () => {
    expect(f.hits[0]).toMatchObject({ ecli: "ECLI:NL:RBAMS:2026:12150", instantie: "Rechtbank Amsterdam", datum: "2026-10-30", zaaknummer: "12353171 KK EXPL 26-523" });
    expect(f.hits[0]?.url).toContain("details?id=ECLI:NL:RBAMS:2026:12150");
    expect(f.hits[1]?.zaaknummer).toBe("AWB 26/13883, AWB 26/13927");
  });
  test("'-' summary → null, missing link → null, deleted flag kept", () => {
    expect(f.hits[1]?.samenvatting).toBeNull();
    expect(f.hits[1]?.url).toBeNull();
    expect(f.hits[2]).toMatchObject({ verwijderd: "ecli", instantie: null, datum: null, zaaknummer: null });
    expect(f.hits[0]?.verwijderd).toBeUndefined();
  });
  test("live capture: 5 entries, uniform keys", () => {
    const live = parseFeed(fixture("feed.xml"));
    expect(live.totaal).toBe(4733);
    expect(live.hits.length).toBe(5);
    for (const h of live.hits) {
      expect(h.ecli).toStartWith("ECLI:NL:RBAMS:2025:");
      expect(h.datum).toMatch(/^2025-\d\d-\d\d$/);
      expect(Object.keys(h).sort()).toEqual(["datum", "ecli", "gewijzigd", "instantie", "samenvatting", "url", "zaaknummer"]);
    }
  });
  test("splitTitle without the ECLI prefix", () => {
    expect(splitTitle("X", "Hoge Raad, 02-07-2024, 22/01514")).toEqual({ instantie: "Hoge Raad", datum: "2024-07-02", zaaknummer: "22/01514" });
  });
});

describe("document (synthetic)", () => {
  const xml = fixture("doc-synthetic.xml");
  const d = parseDoc(xml);
  test("register metadata", () => {
    expect(d).toMatchObject({
      ecli: "ECLI:NL:HR:2024:1000",
      type: "Uitspraak",
      instantie: "Hoge Raad",
      instantieUri: "http://standaarden.overheid.nl/owms/terms/Hoge_Raad_der_Nederlanden",
      datum: "2024-07-02",
      zaaknummers: ["22/01514"],
      procedures: ["Cassatie"],
      rechtsgebieden: ["Strafrecht"],
      zittingsplaats: "Den Haag",
      alias: "Witwaszaak",
      vindplaatsen: ["Rechtspraak.nl", "RvdW 2024/724"],
      url: "http://deeplink.rechtspraak.nl/uitspraak?id=ECLI:NL:HR:2024:1000",
    });
  });
  test("key order: identity first, absent fields omitted (not undefined)", () => {
    expect(Object.keys(d).slice(0, 4)).toEqual(["ecli", "type", "instantie", "instantieUri"]);
    expect("vervangt" in d).toBe(false);
    expect("vervangenDoor" in d).toBe(false);
  });
  test("publicatiedatum = issued of the text description, not the register's ECLI-creation date", () => {
    expect(d.publicatiedatum).toBe("2024-07-02");
    const metaOnly = xml.replace(/<rdf:Description rdf:about[\s\S]*?<\/rdf:Description>/, "");
    const m = parseDoc(metaOnly);
    expect(m.publicatiedatum).toBeUndefined();
    expect(m.url).toBeUndefined();
  });
  test("law references: Juriconnect id + wetten.overheid.nl link, duplicates dropped", () => {
    expect(d.verwijzingen).toEqual([
      {
        soort: "wet",
        tekst: "Wetboek van Strafrecht 420bis",
        id: "jci1.31:c:BWBR0001854&artikel=420bis&g=2024-07-02",
        url: "https://wetten.overheid.nl/jci1.31:c:BWBR0001854&artikel=420bis&g=2024-07-02",
      },
    ]);
  });
  test("delen by section role (nested sections stay inside, unmarked sections ignored) + images", () => {
    expect(Object.keys(d.delen ?? {})).toEqual(["overwegingen", "beslissing"]);
    expect(d.delen?.overwegingen).toContain("Het hof heeft geoordeeld.");
    expect(d.delen?.overwegingen).toContain("Genest deel.");
    expect(d.delen?.overwegingen).not.toContain("verwerpt");
    expect(d.delen?.beslissing).toBe("3 Beslissing\nDe Hoge Raad verwerpt het beroep.");
    expect(d.afbeeldingen).toEqual(["https://data.rechtspraak.nl/uitspraken/image?id=3d324ce8-4589"]);
  });
  test("relations", () => {
    expect(d.relaties[0]).toEqual({ ecli: "ECLI:NL:PHR:2024:482", soort: "conclusie", aanleg: "eerdereAanleg", gevolg: null, label: "Conclusie: ECLI:NL:PHR:2024:482" });
    expect(d.relaties[1]).toMatchObject({ ecli: "ECLI:NL:GHDHA:2022:1", soort: "hogerBeroep", gevolg: "bekrachtiging/bevestiging" });
  });
  test("summary + text as plain paragraphs", () => {
    expect(d.samenvatting).toBe("Gewoontewitwassen & bewijs.\nHR: art. 81.1 RO.");
    expect(d.tekst).toContain("HOGE RAAD\n");
    expect(d.tekst).toContain("1 Procesverloop\n");
    expect(d.tekst).toContain("Nummer 22/01514");
    expect(d.tekst).toContain("- eerste");
  });
  test("not a document", () => expect(() => parseDoc("<feed/>")).toThrow(/not an open-rechtspraak document/));
});

describe("document (live capture ECLI:NL:HR:2024:1000)", () => {
  test("full document: three marked parts, decision text, conclusie relation", () => {
    const d = parseDoc(fixture("hr-2024-1000.xml"));
    expect(d.procedures).toEqual(["Artikel 81 RO-zaken", "Cassatie"]);
    expect(d.publicatiedatum).toBe("2024-07-02");
    expect(d.relaties).toEqual([{ ecli: "ECLI:NL:PHR:2024:482", soort: "conclusie", aanleg: "eerdereAanleg", gevolg: null, label: "Conclusie: ECLI:NL:PHR:2024:482" }]);
    expect(Object.keys(d.delen ?? {})).toEqual(["procesverloop", "overwegingen", "beslissing"]);
    expect(d.delen?.beslissing).toContain("vermindert deze in die zin dat deze 50 maanden beloopt");
    expect(d.delen?.beslissing).toContain("gewezen door de vice-president V. van den Brink");
    expect(d.samenvatting).toStartWith("Gewoontewitwassen van woning in Spanje");
  });
  test("return=META: no text, summary from the abstract", () => {
    const m = parseDoc(fixture("hr-2024-1000-meta.xml"));
    expect(m.tekst).toBeUndefined();
    expect(m.delen).toBeUndefined();
    expect(m.samenvatting).toStartWith("Gewoontewitwassen van woning in Spanje");
    expect(m.datum).toBe("2024-07-02");
  });
});

describe("value lists", () => {
  test("instanties (small + full live list)", () => {
    const small = parseInstanties(fixture("instanties-small.xml"));
    expect(small.length).toBe(7);
    expect(small[1]).toEqual({
      id: "http://standaarden.overheid.nl/owms/terms/Rechtbank_Utrecht",
      naam: "Rechtbank Utrecht",
      afkorting: "RBUTR",
      type: "Rechtbank",
      begin: "1913-01-01",
      eind: "2012-12-31",
    });
    expect(small[0]?.eind).toBeNull();
    const full = parseInstanties(fixture("instanties.xml"));
    expect(full.length).toBe(261);
    expect(full.some((i) => i.id === "http://psi.rechtspraak.nl/AG DH")).toBe(true); // the URI with a space
  });
  test("rechtsgebieden: two levels with parent", () => {
    const rg = parseRechtsgebieden(fixture("rechtsgebieden-small.xml"));
    expect(rg.map((r) => r.naam)).toEqual(["Bestuursrecht", "Belastingrecht", "Mededingingsrecht", "Civiel recht", "Mededingingsrecht", "Personen- en familierecht", "Strafrecht"]);
    expect(rg[1]?.ouder).toBe("Bestuursrecht");
    expect(rg[4]?.ouder).toBe("Civiel recht");
    expect(rg[6]?.ouder).toBeNull();
    const full = parseRechtsgebieden(fixture("rechtsgebieden.xml"));
    expect(full.length).toBe(32);
    expect(full.filter((r) => r.ouder === null).length).toBe(4);
  });
  test("codes", () => {
    expect(parseCodes("<L><P><Identifier>a#b</Identifier><Naam>B</Naam></P></L>", "P")).toEqual([{ id: "a#b", naam: "B" }]);
    const proc = parseCodes(fixture("procedures.xml"), "Proceduresoort");
    expect(proc.length).toBeGreaterThan(40);
    expect(proc.some((p) => p.naam === "Cassatie")).toBe(true);
  });
});

describe("openrechtspraak.nl", () => {
  test("judge: functions vs side jobs, current first, uniform rows, flags", () => {
    const r = parseRechter({
      id: "u1",
      toon_naam: "mr. A. Rechter",
      has_no_side_jobs: false,
      did_not_self_report_side_jobs: true,
      removed_from_rechtspraak_at: "2023-05-21T20:35:30",
      professional_details: [
        { function: "Rechter", organisation: "Rechtbank Haarlem", start_date: "2003-10-15T00:00:00", end_date: "2012-12-31T00:00:00", outside_of_judiciary: false, remarks: null },
        { function: "Rechter", organisation: "Rechtbank Noord-Holland", start_date: "2013-01-01T00:00:00", end_date: null, outside_of_judiciary: false, remarks: "" },
        { function: "Docent", organisation: "Universiteit", start_date: null, end_date: null, outside_of_judiciary: true, location: "Leiden" },
      ],
    });
    expect(r).toEqual({
      id: "u1",
      naam: "mr. A. Rechter",
      functies: [
        { functie: "Rechter", organisatie: "Rechtbank Noord-Holland", plaats: null, van: "2013-01-01", tot: null, opmerking: null },
        { functie: "Rechter", organisatie: "Rechtbank Haarlem", plaats: null, van: "2003-10-15", tot: "2012-12-31", opmerking: null },
      ],
      nevenfuncties: [{ functie: "Docent", organisatie: "Universiteit", plaats: "Leiden", van: null, tot: null, opmerking: null }],
      geenNevenfuncties: false,
      nevenfunctiesNietGemeld: true,
      vertrokken: "2023-05-21",
    });
  });
  test("judge: live capture", () => {
    const j = fixtureJson<{ count: number; data: OrsPerson[] }>("person.json");
    const r = parseRechter(j.data[0] as OrsPerson);
    expect(r.naam).toContain("van den Brink");
    expect(r.functies[0]?.tot).toBeNull(); // current first
    expect(r.vertrokken).toBeNull();
  });
  test("verdict: date from the title (issued is the register date), '-' summary → null", () => {
    const v = parseRechterUitspraak({
      ecli: "ECLI:NL:GHARN:2011:BR6965",
      title: "ECLI:NL:GHARN:2011:BR6965, Gerechtshof Arnhem, 23-08-2011, 21-002077-10",
      issued: "2013-04-05T00:00:00",
      procedure: "Hoger beroep",
      subject: "Strafrecht",
      summary: "-",
    });
    expect(v).toEqual({
      ecli: "ECLI:NL:GHARN:2011:BR6965",
      instantie: "Gerechtshof Arnhem",
      datum: "2011-08-23",
      zaaknummer: "21-002077-10",
      procedure: "Hoger beroep",
      rechtsgebied: "Strafrecht",
      samenvatting: null,
      url: "https://uitspraken.rechtspraak.nl/details?id=ECLI:NL:GHARN:2011:BR6965",
    });
    const live = fixtureJson<{ data: OrsVerdict[] }>("verdicts.json").data.map(parseRechterUitspraak);
    expect(live[0]).toMatchObject({ ecli: "ECLI:NL:HR:2026:1276", datum: "2026-07-14", instantie: "Hoge Raad" });
  });
});

describe("XML helpers", () => {
  test("decode", () => {
    expect(decode("&amp;&#233;&#x20AC;&unknown;")).toBe("&é€&unknown;");
    expect(decode("&#99999999;")).toBe("&#99999999;"); // out of range stays
  });
  test("plainText paragraphs, tables, numbered titles", () => {
    expect(plainText("<para>a</para><para/><para>b</para>")).toBe("a\n\nb");
    expect(plainText("<title><nr>4</nr>Beslissing</title><informaltable><row><entry>x</entry><entry>y</entry></row></informaltable>")).toBe("4 Beslissing\nx | y |");
  });
  test("elements: name boundary, self-closing, attributes", () => {
    const xml = `<id>A</id><identifier>B</identifier><id x="1"/><id>C</id>`;
    expect(elements(xml, "id").map((e) => e.inner)).toEqual(["A", "", "C"]);
    expect(attr(elements(xml, "id")[1]?.open ?? "", "x")).toBe("1");
    expect(attr(` psi:type="http://x/hogerBeroep" type="t"`, "type")).toBe("t");
    expect(attr(` psi:type="http://x/hogerBeroep" type="t"`, "psi:type")).toBe("http://x/hogerBeroep");
    expect(firstText("<a><b> x  <i>y</i> </b></a>", "b")).toBe("x y");
  });
  test("elements: an unclosed element stops the scan", () => {
    expect(elements("<p>a</p><p>b<p>c</p>", "p").map((e) => e.inner)).toEqual(["a", "b<p>c"]);
    expect(elements("<p>a</p><p>never closed", "p").map((e) => e.inner)).toEqual(["a"]);
  });
  test("rootElement: last closing tag, not <uitspraak.info>", () => {
    const r = rootElement(`<x/><uitspraak id="1"><uitspraak.info>i</uitspraak.info><p/></uitspraak>`, ["uitspraak", "conclusie"]);
    expect(r).toEqual({ name: "uitspraak", inner: "<uitspraak.info>i</uitspraak.info><p/>" });
    expect(rootElement("<conclusie>c</conclusie>", ["uitspraak", "conclusie"])?.inner).toBe("c");
    expect(rootElement("<uitspraak>unclosed", ["uitspraak"])).toBeUndefined();
  });
  test("sectionsByRole: self-closing and unknown roles skipped, same role joined", () => {
    const s = sectionsByRole(`<section role="beslissing"/><section role="x"><para>no</para></section><section role="beslissing"><para>a</para></section><section role="beslissing"><para>b</para></section>`);
    expect(s).toEqual({ beslissing: "a\n\nb" });
  });
  test("large input stays fast (linear scans)", () => {
    const entry = `<entry><id>ECLI:NL:HR:2024:1</id><title type="text">ECLI:NL:HR:2024:1, Hoge Raad, 01-01-2024, 1</title><summary>s</summary><updated>u</updated></entry>`;
    const feed = `<feed><subtitle>Aantal gevonden ECLI's: 20000</subtitle>${entry.repeat(20_000)}</feed>`;
    const t0 = performance.now();
    expect(parseFeed(feed).hits.length).toBe(20_000);
    const body = `<uitspraak>${"<section><para>x</para></section>".repeat(20_000)}<section role="beslissing"><para>y</para></section>`; // unclosed root
    expect(rootElement(body, ["uitspraak"])).toBeUndefined();
    expect(sectionsByRole(body)).toEqual({ beslissing: "y" });
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});
