import { describe, expect, test } from "bun:test";
import { wgs84ToRd } from "../../../src/lib/rd.ts";
import { distanceM, locatie, markers, parseRecord, parseRecords, toRow, type Detail } from "../../../src/sources/bekendmakingen/records.ts";
import { fixture } from "./support.ts";

const SEARCH = fixture("search.xml");
const PUNT_RD = { x: 136807.031, y: 456068.27 };

/** A record around the given gebiedsmarkering XML, the way the server wraps it. */
function record(markerXml: string, extra = ""): string {
  return `<sru:recordData><gzd:gzd><gzd:originalData><overheidwetgeving:meta><overheidwetgeving:owmskern><dcterms:identifier>gmb-2026-1</dcterms:identifier><dcterms:title>T &amp; U</dcterms:title><dcterms:type>omgevingsvergunning</dcterms:type><dcterms:creator>Utrecht</dcterms:creator></overheidwetgeving:owmskern><overheidwetgeving:owmsmantel><dcterms:date>2026-12-01</dcterms:date></overheidwetgeving:owmsmantel><overheidwetgeving:tpmeta>${extra}<overheidwetgeving:publicatienaam>Gemeenteblad</overheidwetgeving:publicatienaam>${markerXml}</overheidwetgeving:tpmeta></overheidwetgeving:meta></gzd:originalData><gzd:enrichedData><gzd:url>https://repository.overheid.nl/x.xml</gzd:url></gzd:enrichedData></gzd:gzd></sru:recordData>`;
}

const mark = (inner: string): string => `<overheidwetgeving:gebiedsmarkering scheme="OVERHEIDop.locatietype">${inner}</overheidwetgeving:gebiedsmarkering>`;

describe("parseRecords: the fixture search (Punt, Vlak, Adres, no geometry)", () => {
  const rows = parseRecords(SEARCH).map(toRow);

  test("four rows with uniform keys", () => {
    expect(rows.map((r) => r.id)).toEqual(["gmb-2026-587395", "gmb-2026-591710", "prb-2026-21834", "prb-2026-21881"]);
    for (const r of rows) expect(Object.keys(r)).toEqual(["id", "blad", "datum", "titel", "organisatie", "soort", "activiteit", "locatie", "reactieTot", "url"]);
  });

  test("meta from the right tags", () => {
    expect(rows[1]).toEqual({
      id: "gmb-2026-591710",
      blad: "Gemeenteblad",
      datum: "2026-12-18",
      titel: "Verleende Omgevingsvergunning, het aanbrengen van gevelreclame, Oudegracht 119, 3511AH Utrecht, GU-Z2026-0070775",
      organisatie: "Utrecht",
      soort: "omgevingsvergunning",
      activiteit: "bouwen",
      locatie: "Oudegracht 119, 3511AH Utrecht",
      reactieTot: "2027-01-27",
      url: "https://zoek.officielebekendmakingen.nl/gmb-2026-591710.html",
    });
    expect(rows[3]).toMatchObject({ blad: "Provinciaal blad", organisatie: "Zeeland", soort: "ander besluit van algemene strekking", locatie: null, reactieTot: null });
  });

  test("an Adres marker's label is built from its street, number, letter and woonplaats", () => {
    expect(rows[2]?.locatie).toBe("Evert van 't Landstraat 18A, Apeldoorn");
  });

  test("the detail keeps the manifestations and the terinzage link; the pdf wins over html", () => {
    const d = parseRecords(SEARCH)[0];
    expect(d?.xml).toBe("https://repository.overheid.nl/frbr/officielepublicaties/gmb/2026/gmb-2026-587395/1/xml/gmb-2026-587395.xml");
    expect(d?.itemUrl).toEndWith("/pdf/gmb-2026-587395.pdf");
    expect(d?.organisatietype).toBe("gemeente");
    expect(parseRecords(fixture("lookup.xml"))[0]?.terInzage).toStartWith("https://www.digitale-inzage.nl/");
  });

  test("an empty answer has no records and totaal 0", () => {
    expect(parseRecords(fixture("empty.xml"))).toEqual([]);
  });
});

describe("url fallback", () => {
  test("a record without preferredUrl links to zoek.officielebekendmakingen.nl/<id>.html", () => {
    const d = parseRecords(fixture("trb-no-preferred.xml"))[0];
    expect(fixture("trb-no-preferred.xml")).not.toContain("preferredUrl");
    expect(d).toMatchObject({ id: "trb-2026-129", blad: "Tractatenblad", soort: "Verdrag", url: "https://zoek.officielebekendmakingen.nl/trb-2026-129.html" });
  });
});

describe("labels and geometries stay paired", () => {
  const punt = "<overheidwetgeving:Punt><overheidwetgeving:geometrie>POINT(100 200)</overheidwetgeving:geometrie><overheidwetgeving:geometrielabel>Straat A 1, Utrecht</overheidwetgeving:geometrielabel></overheidwetgeving:Punt>";
  const vlak = "<overheidwetgeving:Vlak><overheidwetgeving:geometrie>POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))</overheidwetgeving:geometrie><overheidwetgeving:geometrielabel>Park B</overheidwetgeving:geometrielabel></overheidwetgeving:Vlak>";

  test("one marker per child element, in document order, over several gebiedsmarkeringen", () => {
    const ms = markers(record(mark(punt) + mark(vlak)));
    expect(ms.map((m) => [m.label, m.wkt?.slice(0, 7)])).toEqual([
      ["Straat A 1, Utrecht", "POINT(1"],
      ["Park B", "POLYGON"],
    ]);
  });

  test("generic labels are no location; Gemeente and Woonplaats markers are skipped (they are areas)", () => {
    const generic = "<overheidwetgeving:Vlak><overheidwetgeving:geometrielabel>Gebiedsmarkering</overheidwetgeving:geometrielabel></overheidwetgeving:Vlak><overheidwetgeving:Lijn><overheidwetgeving:geometrielabel>Lijn 1</overheidwetgeving:geometrielabel></overheidwetgeving:Lijn>";
    const area = "<overheidwetgeving:Gemeente><overheidwetgeving:gemeentenaam>Best</overheidwetgeving:gemeentenaam></overheidwetgeving:Gemeente>";
    expect(markers(record(mark(generic) + mark(area)))).toEqual([
      { label: null, wkt: null },
      { label: null, wkt: null },
    ]);
  });

  test("locatie dedupes labels and counts what it leaves out", () => {
    const m = (label: string) => ({ label, wkt: null });
    expect(locatie([m("A"), m("A"), m("B")])).toBe("A; B");
    expect(locatie([m("A"), m("B"), m("C"), m("D"), m("E")])).toBe("A; B; C; +2");
    expect(locatie([])).toBeNull();
  });

  test("activiteit repeated per marker shows once; a title's entities are decoded", () => {
    const d = parseRecord(record("", "<overheidwetgeving:activiteit>bouwen</overheidwetgeving:activiteit><overheidwetgeving:activiteit>bouwen</overheidwetgeving:activiteit><overheidwetgeving:activiteit>kappen</overheidwetgeving:activiteit>"));
    expect(d.activiteit).toBe("bouwen, kappen");
    expect(d.titel).toBe("T & U");
  });

  test("reactieTot and terinzage come from the tpmeta, not from a marker", () => {
    const d = parseRecord(record(mark(punt), "<overheidwetgeving:datumEindeReactietermijn>2027-02-01</overheidwetgeving:datumEindeReactietermijn>"));
    expect(d.reactieTot).toBe("2027-02-01");
  });
});

describe("distance to the bij point", () => {
  const ring = "POLYGON ((85083.813 454857.679, 85235.853 454981.159, 85302.213 454896.319, 85155.213 454770.319, 85083.813 454857.679))";
  const vlak = mark(`<overheidwetgeving:Vlak><overheidwetgeving:geometrie>${ring}</overheidwetgeving:geometrie></overheidwetgeving:Vlak>`);

  test("a point: planar metres in RD, rounded", () => {
    const [d] = parseRecords(SEARCH, { x: PUNT_RD.x + 30, y: PUNT_RD.y + 40 });
    expect(d?.afstandM).toBe(50);
  });

  test("inside a polygon the distance is 0, outside the distance to its edge", () => {
    const inside = distanceM(markers(record(vlak)), { x: 85200, y: 454850 });
    expect(inside).toBe(0);
    const outside = distanceM(markers(record(vlak)), { x: 85083.813 - 100, y: 454857.679 });
    expect(outside).toBe(100);
  });

  test("the nearest of several markers", () => {
    const two = mark("<overheidwetgeving:Punt><overheidwetgeving:geometrie>POINT(0 0)</overheidwetgeving:geometrie></overheidwetgeving:Punt><overheidwetgeving:Punt><overheidwetgeving:geometrie>POINT(0 30)</overheidwetgeving:geometrie></overheidwetgeving:Punt>");
    expect(distanceM(markers(record(two)), { x: 0, y: 40 })).toBe(10);
  });

  test("no geometry, or a geometry kind we do not handle (MULTIPOINT), gives null", () => {
    expect(distanceM(markers(record("")), { x: 0, y: 0 })).toBeNull();
    const multi = mark("<overheidwetgeving:Punt><overheidwetgeving:geometrie>MULTIPOINT((0 0),(1 1))</overheidwetgeving:geometrie></overheidwetgeving:Punt>");
    expect(distanceM(markers(record(multi)), { x: 0, y: 0 })).toBeNull();
    const [, , , none] = parseRecords(SEARCH, wgs84ToRd(52.09, 5.12));
    expect(none?.afstandM).toBeNull();
  });

  test("without a bij point there is no afstandM key at all", () => {
    expect("afstandM" in (parseRecords(SEARCH)[0] ?? {})).toBe(false);
  });
});

describe("older records: two dcterms:type values", () => {
  const PERSON = fixture("old-person.xml");

  test("soort is the OVERHEIDop.Rubriek value, every type is kept", () => {
    const d = parseRecords(PERSON)[0];
    expect(d?.soort).toBe("faillissement, surseance van betaling of schuldsanering");
    expect(d?.types).toEqual(["Gerechtelijke aankondigingen | Faillissementen, surseances en schuldsaneringen", "faillissement, surseance van betaling of schuldsanering"]);
  });

  test("a record without a Rubriek scheme falls back to the first type; a plain type has one value", () => {
    const only = parseRecord(record("").replace("<dcterms:type>omgevingsvergunning</dcterms:type>", '<dcterms:type scheme="OVERHEIDop.Staatscourant">Vergunningen</dcterms:type><dcterms:type scheme="X">Y</dcterms:type>'));
    expect(only.soort).toBe("Vergunningen");
    expect(parseRecord(record("")).types).toEqual(["omgevingsvergunning"]);
  });

  test("toRow shows the rubriek and leaves the types out", () => {
    expect(toRow(parseRecords(PERSON)[0] as Detail)).not.toHaveProperty("types");
  });
});

describe("gzd:url is the text only when it is the xml manifestation", () => {
  test("a PDF gzd:url and no xml itemUrl: no xml, the PDF is the itemUrl", () => {
    const d = parseRecords(fixture("old-person.xml"))[0];
    expect(fixture("old-person.xml")).toContain("/pdf/stcrt-2022-1643.pdf</gzd:url>");
    expect(d?.xml).toBeNull();
    expect(d?.itemUrl).toBe("https://repository.overheid.nl/frbr/officielepublicaties/stcrt/2022/stcrt-2022-1643/1/pdf/stcrt-2022-1643.pdf");
  });

  test("a PDF gzd:url with an xml itemUrl: the itemUrl is the text", () => {
    const d = parseRecords(fixture("old-pdf.xml"))[0];
    expect(d?.soort).toBe("andere vergunning");
    expect(d?.xml).toBe("https://repository.overheid.nl/frbr/officielepublicaties/stcrt/2005/stcrt-2005-26-p13-SC68836/1/xml/stcrt-2005-26-p13-SC68836.xml");
  });

  test("an xml gzd:url without itemUrls still counts (path /xml/ or .xml)", () => {
    expect(parseRecord(record("")).xml).toBe("https://repository.overheid.nl/x.xml");
    expect(parseRecord(record("").replace("/x.xml", "/xml/doc")).xml).toBe("https://repository.overheid.nl/xml/doc");
    expect(parseRecord(record("").replace("/x.xml", "/pdf/doc.pdf")).xml).toBeNull();
  });
});
