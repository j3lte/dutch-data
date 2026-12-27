import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { type Artikel, isToestand, parseToestand, selectArtikel } from "../../../src/sources/wetten/toestand.ts";

function fixture(name: string): string {
  return readFileSync(new URL(`../../fixtures/wetten/${name}`, import.meta.url), "utf8");
}
const small = fixture("toestand-small.xml");
const PEIL = "2026-12-11";

function find(xml: string, peil: string, nr: string, bijlage = false): Artikel {
  const a = parseToestand(xml, peil).artikelen.find((x) => x.nr === nr && x.inBijlage === bijlage);
  if (!a) throw new Error(`artikel ${nr} not found`);
  return a;
}

test("isToestand", () => {
  expect(isToestand(small)).toBe(true);
  expect(isToestand(fixture("not-toestand.html"))).toBe(false);
  expect(isToestand("")).toBe(false);
  // cut off mid-document (e.g. a truncated download): never a toestand
  const cut = small.slice(0, small.indexOf("</artikel>") + "</artikel>".length);
  expect(cut).toContain("<artikel");
  expect(isToestand(cut)).toBe(false);
  expect(isToestand(`${small}\n\n`)).toBe(true);
  expect(isToestand("<toestand></toestand>")).toBe(false);
  expect(isToestand('<?xml version="1.0"?><toestand><regeling/></toestand>')).toBe(true);
});

test("artikelen and citeertitel", () => {
  const t = parseToestand(small, PEIL);
  expect(t.citeertitel).toBe("Algemene wet bestuursrecht");
  expect(t.artikelen.map((a) => a.nr)).toEqual(["1:1", "3:4", "3:30", "9:36", "1", "Bijlage"]);
});

test("pad, label, kop and bijlage", () => {
  expect(find(small, PEIL, "1:1").pad).toBe("Hoofdstuk 1 › Titeldeel 1.1");
  expect(find(small, PEIL, "9:36").pad).toBe("Hoofdstuk 9 › Titeldeel 9.2 › Afdeling 9.2.3");
  expect(find(small, PEIL, "3:4").label).toBe("Artikel 3:4");
  const b = find(small, PEIL, "1", true);
  expect(b).toMatchObject({ inBijlage: true, pad: "Bijlage 2 › Divisie 1", kop: "Geen beroep", label: "Artikel 1" });
  expect(find(small, PEIL, "3:4").inBijlage).toBe(false);
  expect(find(small, PEIL, "3:4").bron).toBe("Stb.1994-1");
  expect(find(small, PEIL, "3:4").inWerking).toBe("1994-01-01");
});

test("three statuses", () => {
  expect(find(small, PEIL, "3:4").status).toBe("geldend");
  expect(find(small, PEIL, "3:30").status).toBe("vervallen");
  expect(find(small, "2026-05-01", "9:36").status).toBe("nog niet in werking");
  expect(find(small, "2026-06-04", "9:36").status).toBe("geldend");
});

test("leden and lijst/li text", () => {
  const a = find(small, PEIL, "1:1");
  expect(a.leden.map((l) => l.nr)).toEqual(["1", "2", "3", "4"]);
  expect(a.leden[0]?.tekst).toBe(
    "Onder bestuursorgaan wordt verstaan:\na. een orgaan van een rechtspersoon die krachtens publiekrecht is ingesteld, of\nb. een ander persoon of college, met enig openbaar gezag bekleed.",
  );
  expect(a.tekst.startsWith("1. Onder bestuursorgaan")).toBe(true);
  expect(a.tekst).toContain("\n\n2. ");
  const b = find(small, PEIL, "1", true);
  expect(b.leden).toEqual([]);
  expect(b.tekst).toStartWith("Tegen een besluit");
});

test("nested lijst inside li stays linear and complete", () => {
  const xml = `<toestand><artikel bwb-ng-variabel-deel="/Hoofdstuk1/Artikel1" label="Artikel 1" status="goed"><kop><nr>1</nr></kop>
    <lid><lidnr>1</lidnr><al>Intro</al><lijst><li><li.nr>a.</li.nr><al>eerst</al><lijst><li><li.nr>1°.</li.nr><al>diep</al></li></lijst></li>
    <li><li.nr>b.</li.nr><al>tweede</al></li></lijst></lid></artikel></toestand>`;
  const a = find(xml, PEIL, "1");
  expect(a.leden[0]?.tekst).toBe("Intro\na. eerst\n1°. diep\nb. tweede");
});

test("selectArtikel narrows to lid and onderdeel", () => {
  const t = parseToestand(small, PEIL);
  const lid2 = selectArtikel(t, { artikel: "3:4", lid: "2" });
  expect("artikel" in lid2 && lid2.tekst).toStartWith("De voor een of meer belanghebbenden");
  expect("artikel" in lid2 && lid2.tekst).not.toContain("Het bestuursorgaan weegt");
  const ond = selectArtikel(t, { artikel: "1:1", lid: "1", onderdeel: "b" });
  expect("artikel" in ond && ond.tekst).toBe("b. een ander persoon of college, met enig openbaar gezag bekleed.");
  const whole = selectArtikel(t, { artikel: "3:4" });
  expect("artikel" in whole && whole.tekst).toContain("1. Het bestuursorgaan");
});

test("selectArtikel suggestions", () => {
  const t = parseToestand(small, PEIL);
  expect(selectArtikel(t, { artikel: "3:5" })).toEqual({ suggestions: ["3:4", "3:30"] });
  expect(selectArtikel(t, { artikel: "77:1" })).toEqual({ suggestions: [] });
  expect(selectArtikel(t, { artikel: "3:4", lid: "9" })).toEqual({ suggestions: ["3:4 lid 1", "3:4 lid 2"] });
});

function art(variabel: string, nr: string, lid = ""): string {
  return `<artikel bwb-ng-variabel-deel="${variabel}" label="Artikel ${nr}" status="goed"><kop><nr>${nr}</nr></kop><lid><lidnr>1</lidnr><al>Intro</al><lijst><li><li.nr>a.</li.nr><al>${lid}x</al></li><li><li.nr>b.</li.nr><al>y</al><lijst><li><li.nr>1°.</li.nr><al>z</al></li></lijst></li><li><li.nr>c.</li.nr><al>w</al></li></lijst></lid></artikel>`;
}

test("selectArtikel prefers the body over a bijlage with the same number", () => {
  const xml = `<toestand>${art("/Bijlage1/Artikel1", "1", "bijlage-")}${art("/Hoofdstuk1/Artikel1", "1", "body-")}</toestand>`;
  const r = selectArtikel(parseToestand(xml, PEIL), { artikel: "1" });
  expect("artikel" in r && r.artikel.inBijlage).toBe(false);
  expect("artikel" in r && r.tekst).toContain("body-x");
});

test("selectArtikel is case-insensitive and reports missing onderdelen", () => {
  const xml = `<toestand>${art("/Hoofdstuk1/Artikel1a", "1a")}</toestand>`;
  const t = parseToestand(xml, PEIL);
  const hit = selectArtikel(t, { artikel: "1A", lid: "1", onderdeel: "B" });
  // b. runs to the next letter marker; its nested 1°. belongs to it
  expect("artikel" in hit && hit.tekst).toBe("b. y\n1°. z");
  expect(selectArtikel(t, { artikel: "1a", lid: "1", onderdeel: "q" })).toEqual({
    suggestions: ["1a lid 1 sub a", "1a lid 1 sub b", "1a lid 1 sub 1", "1a lid 1 sub c"],
  });
});

test.each([
  ["2.8", ["2.7", "2.9", "2.13a"]],
  ["16.77", ["16.77a"]],
  ["11a.3", ["11a.2"]],
  ["6.1.6", ["6.1.5"]],
  ["4.13", ["4.13a"]],
  ["9.1", []],
])("suggestions for dotted numbering: missing %p", (missing, want) => {
  const nrs = ["2.13a", "2.7", "2.9", "16.77a", "11a.2", "6.1.5", "4.13a", "7.7"];
  const xml = `<toestand>${nrs.map((n) => art(`/H/Artikel${n}`, n)).join("")}</toestand>`;
  const r = selectArtikel(parseToestand(xml, PEIL), { artikel: missing });
  expect(r).toEqual({ suggestions: want });
});

test("adjacent cells, rows and line breaks do not glue together", () => {
  const xml = `<toestand><artikel bwb-ng-variabel-deel="/H/Artikel1"><kop><nr>1</nr></kop><table><row><entry>a</entry><entry>b</entry></row><row><entry>c</entry></row></table><al>x<br/>y</al></artikel></toestand>`;
  expect(find(xml, PEIL, "1").tekst).toBe("a | b\nc\nx\ny");
});

test("real table artikel keeps one row per line", () => {
  const a = find(fixture("toestand-table.xml"), PEIL, "1", true);
  expect(a.tekst.split("\n").slice(0, 3)).toEqual(["Tabel:", "Feitnr. | Omschrijving | Artikel | Tarieftekst", "| | | | 1 | 2 | 3 | 4"]);
});

test("a 3.4 MB toestand parses linearly", () => {
  const start = small.indexOf("<artikel");
  const end = small.lastIndexOf("</artikel>") + "</artikel>".length;
  const body = small.slice(start, end);
  const reps = Math.ceil(3_400_000 / body.length);
  const xml = `${small.slice(0, start)}${body.repeat(reps)}${small.slice(end)}`;
  expect(xml.length).toBeGreaterThan(3_400_000);
  const t0 = performance.now();
  const t = parseToestand(xml, PEIL);
  const ms = performance.now() - t0;
  expect(t.artikelen.length).toBe(5 * reps + 1); // and the bijlage's own unit
  expect(ms).toBeLessThan(500);
});

test("meta-data (bron publications, dates) never reaches the text or the citeertitel", () => {
  const meta = `<meta-data><brondata><oorspronkelijk><publicatie soort="Stb"><publicatiejaar>1991</publicatiejaar><publicatienr>600</publicatienr><uitgiftedatum isodatum="1991-12-18">18-12-1991</uitgiftedatum></publicatie></oorspronkelijk></brondata></meta-data>`;
  const xml = `<toestand><citeertitel status="officieel">Burgerlijk Wetboek Boek 6${meta}</citeertitel>
    <artikel bwb-ng-variabel-deel="/Boek6/Artikel1" label="Artikel 1"><kop><label>Artikel</label><nr>1</nr></kop><al>Verbintenissen kunnen slechts ontstaan, indien dit uit de wet voortvloeit.</al>${meta}</artikel>
    <artikel bwb-ng-variabel-deel="/Boek6/Artikel2" label="Artikel 2"><kop><nr>2</nr></kop><lid><lidnr>1</lidnr><al>Eerste lid.</al>${meta}</lid></artikel></toestand>`;
  const t = parseToestand(xml, PEIL);
  expect(t.citeertitel).toBe("Burgerlijk Wetboek Boek 6");
  expect(t.artikelen[0]?.tekst).toBe("Verbintenissen kunnen slechts ontstaan, indien dit uit de wet voortvloeit.");
  expect(t.artikelen[1]?.tekst).toBe("1. Eerste lid.");
});

const WITH_LIJST = `<toestand><wetgeving><citeertitel>Opiumwet</citeertitel>
<artikel label="Artikel 2"><kop><nr>2</nr></kop><al>Verboden is een middel van lijst I.</al></artikel>
<bijlage bwb-ng-variabel-deel="/BijlageI" label="Lijst I" inwerking="2026-11-26" bron="Stb.2026-405">
<kop><label>Lijst</label><nr>I</nr></kop>
<table><tgroup><tbody><row><entry><al>heroïne</al></entry><entry><al>diamorfine</al></entry></row></tbody></tgroup></table>
</bijlage>
<bijlage bwb-ng-variabel-deel="/Bijlage2" label="Bijlage 2"><kop><label>Bijlage</label><nr>2</nr><titel>Regeling</titel></kop>
<divisie><kop><titel>Kop</titel></kop><artikel label="Artikel 1"><kop><nr>1</nr></kop><al>Tekst een.</al></artikel></divisie>
</bijlage>
</wetgeving></toestand>`;

test("bijlage text outside artikelen is a unit of its own, named by its label", () => {
  const t = parseToestand(WITH_LIJST, PEIL);
  // Bijlage 2 holds only artikelen: its unit is the headings and their names
  expect(t.artikelen.map((a) => a.nr)).toEqual(["2", "1", "Lijst I", "Bijlage 2"]);
  expect(t.artikelen[2]).toMatchObject({ label: "Lijst I", pad: "bijlage", inBijlage: true, tekst: "heroïne | diamorfine", status: "geldend", inWerking: "2026-11-26", bron: "Stb.2026-405" });
});

test.each(["Lijst I", "lijst i", "bijlage I"])("selectArtikel reads the bijlage asked as %s", (artikel) => {
  const r = selectArtikel(parseToestand(WITH_LIJST, PEIL), { artikel });
  expect("artikel" in r && r.artikel.label).toBe("Lijst I");
});

test("a bijlage that is not there suggests the ones that are", () => {
  expect(selectArtikel(parseToestand(WITH_LIJST, PEIL), { artikel: "Lijst IX" })).toEqual({ suggestions: ["Lijst I", "Bijlage 2"] });
});

const SUBS = `<toestand><artikel label="Artikel 2"><kop><nr>2</nr></kop><al>Onder rijden wordt verstaan:</al><lijst><li><li.nr>a.</li.nr><al>fietsen;</al></li><li><li.nr>b.</li.nr><al>lopen.</al></li></lijst></artikel>
<artikel label="Artikel 3"><kop><nr>3</nr></kop><lid><lidnr>1</lidnr><al>Niets.</al></lid><lid><lidnr>2</lidnr><al>Verboden:</al><lijst><li><li.nr>b.</li.nr><al>zwemmen.</al></li></lijst></lid></artikel></toestand>`;

test("sub on an artikel without leden selects from the artikel text", () => {
  const t = parseToestand(SUBS, PEIL);
  expect(selectArtikel(t, { artikel: "2", onderdeel: "b" })).toMatchObject({ tekst: "b. lopen." });
  expect(selectArtikel(t, { artikel: "2", onderdeel: "z" })).toEqual({ suggestions: ["2 sub a", "2 sub b"] });
});

test("sub without a lid on an artikel with leden names the leden that have it", () => {
  expect(selectArtikel(parseToestand(SUBS, PEIL), { artikel: "3", onderdeel: "b" })).toEqual({ suggestions: ["3 lid 2 sub b"] });
});

const units = (xml: string) => parseToestand(xml, PEIL).artikelen.filter((a) => a.pad === "bijlage");

test("a bijlage of artikelen is a unit too: its headings and the list of its artikelen", () => {
  const xml = `<toestand><bijlage label="Bijlage 2"><kop><label>Bijlage</label> <nr>2</nr> <titel>Bevoegdheid</titel></kop><divisie><kop><nr>1</nr>
    <titel>Geen beroep</titel></kop><artikel label="Artikel 5"><kop><nr>5</nr><titel>Termijn</titel></kop><al>Zes weken.</al></artikel></divisie></bijlage></toestand>`;
  expect(units(xml)).toMatchObject([{ nr: "Bijlage 2", kop: "Bevoegdheid", tekst: "1 Geen beroep\nArtikel 5 Termijn" }]);
});

test.each([
  ["<plaatje><illustratie naam='a.png'/></plaatje>", "(alleen afbeeldingen: zie de link)"],
  ["", "(geen tekst in deze versie)"],
])("a bijlage without text says so: %p", (body, tekst) => {
  expect(units(`<toestand><bijlage label="Bijlage 3"><kop><nr>3</nr></kop>${body}</bijlage></toestand>`)).toMatchObject([{ nr: "Bijlage 3", tekst }]);
});

test("unnumbered bijlagen get their own label each", () => {
  const xml = `<toestand><bijlage><al>een</al></bijlage><bijlage><al>twee</al></bijlage><bijlage label="Bijlage 1"><al>x</al></bijlage></toestand>`;
  expect(units(xml).map((a) => [a.nr, a.label, a.tekst])).toEqual([
    ["Bijlage (1)", "Bijlage (1)", "een"],
    ["Bijlage (2)", "Bijlage (2)", "twee"],
    ["Bijlage 1", "Bijlage 1", "x"],
  ]);
  const r = selectArtikel(parseToestand(xml, PEIL), { artikel: "bijlage (2)" });
  expect("artikel" in r && r.tekst).toBe("twee");
});

test("a kop further down is not the bijlage's own: the text before it stays", () => {
  const xml = `<toestand><bijlage label="Bijlage A"><al>Vooraf.</al><paragraaf><kop><titel>Deel</titel></kop><al>Daarna.</al></paragraaf></bijlage></toestand>`;
  expect(units(xml)[0]?.tekst).toBe("Vooraf.\nDeel\nDaarna.");
  expect(units(xml)[0]?.kop).toBeUndefined();
});

const IN_BIJLAGE = `<toestand><artikel label="Artikel 1" bwb-ng-variabel-deel="/Artikel1"><kop><nr>1</nr></kop><al>Wet.</al></artikel>
<bijlage label="Bijlage 2"><artikel label="Artikel 1" bwb-ng-variabel-deel="/Bijlage2/Artikel1"><kop><nr>1</nr></kop><al>Bijlage een.</al></artikel>
<artikel label="Artikel 5" bwb-ng-variabel-deel="/Bijlage2/Artikel5"><kop><nr>5</nr></kop><al>Bijlage vijf.</al></artikel></bijlage></toestand>`;

test("a number found only in a bijlage is marked as such", () => {
  const t = parseToestand(IN_BIJLAGE, PEIL);
  expect(selectArtikel(t, { artikel: "5" })).toMatchObject({ tekst: "Bijlage vijf.", buiten: "Bijlage 2" });
  expect(selectArtikel(t, { artikel: "1" })).not.toHaveProperty("buiten");
});

test("an artikel of a named bijlage", () => {
  const t = parseToestand(IN_BIJLAGE, PEIL);
  const r = selectArtikel(t, { artikel: "1", bijlage: "bijlage 2" });
  expect(r).toMatchObject({ tekst: "Bijlage een." });
  expect(r).not.toHaveProperty("buiten");
  expect(selectArtikel(t, { artikel: "9", bijlage: "Bijlage 2" })).toEqual({ suggestions: ["Bijlage 2 artikel 5", "Bijlage 2 artikel 1"] });
});

test("a table keeps one line per row and its empty cells", () => {
  const xml = `<toestand><artikel label="Artikel 1"><kop><nr>1</nr></kop><table><row><entry><al>zink</al></entry><entry/><entry><al>5</al>
    <al>mg</al></entry></row><row><entry></entry><entry>lood</entry><entry> </entry></row><row><entry/><entry/></row></table></artikel></toestand>`;
  expect(find(xml, PEIL, "1").tekst).toBe("zink | | 5 mg\n| lood |");
});

test.each(["[Vervallen]", "[Vervallen.]", "Vervallen", "Door vernummering vervallen.", "[Door vernummering vervallen]"])("%s is vervallen", (al) => {
  expect(find(`<toestand><artikel label="Artikel 1"><kop><nr>1</nr></kop><al>${al}</al></artikel></toestand>`, PEIL, "1").status).toBe("vervallen");
});

const tgroup = (rows: string) =>
  `<toestand><artikel label="Artikel 1"><kop><nr>1</nr></kop><table><tgroup cols="3"><colspec colname="c1" colnum="1"/><colspec colname="c2" colnum="2"/><colspec colname="c3" colnum="3"/><tbody>${rows}</tbody></tgroup></table></artikel></toestand>`;

test.each([
  ["a cell that names a later column", '<row><entry colname="c1">zink</entry><entry colname="c3">5</entry></row>', "zink | | 5"],
  ["a cell over two columns", '<row><entry namest="c1" nameend="c2">zware metalen</entry><entry>mg</entry></row>', "zware metalen | | mg"],
  [
    "a cell over three rows",
    '<row><entry morerows="2">zink</entry><entry>lucht</entry><entry>5</entry></row><row><entry>water</entry><entry>6</entry></row><row><entry colname="c3">7</entry></row><row><entry>lood</entry></row>',
    "zink | lucht | 5\n| water | 6\n| | 7\nlood",
  ],
])("%s keeps every value in its column", (_name, rows, tekst) => {
  expect(find(tgroup(rows), PEIL, "1").tekst).toBe(tekst);
});

describe("a table with odd column names keeps every cell", () => {
  const table = (specs: string, cells: string) =>
    parseToestand(`<toestand><artikel label="Artikel 1" bwb-ng-variabel-deel="/Artikel1"><kop><nr>1</nr></kop><table><tgroup>${specs}<tbody><row>${cells}</row></tbody></tgroup></table></artikel></toestand>`, "2026-12-22").artikelen[0]?.tekst;
  const cell = (name: string, tekst: string) => `<entry${name ? ` colname="${name}"` : ""}><al>${tekst}</al></entry>`;

  test.each([
    // Omgevingsregeling, tabel 4.26a: the column "Periode" was lost
    ["a colnum given twice", '<colspec colname="col1" colnum="1"/><colspec colname="col2" colnum="2"/><colspec colname="col3" colnum="2"/>', cell("col1", "a") + cell("col2", "b") + cell("col3", "c")],
    ["columns without a name", "<colspec/><colspec/><colspec/>", cell("", "a") + cell("", "b") + cell("", "c")],
    ["a name used twice in a row", '<colspec colname="c1"/><colspec colname="c2"/><colspec colname="c3"/>', cell("c1", "a") + cell("c1", "b") + cell("c3", "c")],
    ["names no column has", "", cell("x", "a") + cell("y", "b") + cell("z", "c")],
  ])("%s", (_, specs, cells) => {
    expect(table(specs, cells)).toBe("a | b | c");
  });
});

describe("elements that are never closed", () => {
  function law(body: string): string {
    return `<toestand><artikel><kop><nr>1</nr></kop><al>begin</al>${body}</artikel></toestand>`;
  }
  test.each([
    ["row", "<row><entry>a</entry>", "begin\na"],
    ["entry", "<row><entry>a</entry><entry>b</row>", "begin\na"],
    ["lidnr", "<lidnr>1</lidnr><lidnr>2<al>a</al>", "begin\n2\na"],
    ["meta-data", "<meta-data>x</meta-data>a<meta-data>b", "begin\nab"],
    ["a tag", "a<al b", "begin\na<al b"],
  ])("%s", (_name, body, want) => {
    expect(parseToestand(law(body), PEIL).artikelen[0]?.tekst).toBe(want);
  });

  test.each(["<row>", "<row ", "<entry>", "<entry ", "<tgroup>", "<lidnr>", "<meta-data>", "<al ", "<"])("a large document of %j is read", (open) => {
    for (const body of [open.repeat(200_000), `<row>${open.repeat(200_000)}</row>`]) {
      expect(parseToestand(law(body), PEIL).artikelen[0]?.tekst).toStartWith("begin");
      expect(parseToestand(`<toestand><bijlage><al>begin</al>${body}</bijlage></toestand>`, PEIL).artikelen[0]?.tekst).toStartWith("begin");
    }
  });
  test.each(["<kop>", "<kop ", "<artikel>", "<artikel "])("a large bijlage of %j is read", (open) => {
    expect(parseToestand(`<toestand><bijlage><al>begin</al>${open.repeat(200_000)}</bijlage></toestand>`, PEIL).artikelen.at(-1)?.tekst).toStartWith("begin");
  });
  test("a table's columns go by its cells, however high it numbers them", () => {
    function table(specs: string, rows: string): string {
      return parseToestand(law(`<tgroup>${specs}${rows}</tgroup>`), PEIL).artikelen[0]?.tekst ?? "";
    }
    const high = '<colspec colname="a" colnum="900000000"/><colspec colname="b" colnum="1e400"/><colspec colname="c"/>';
    expect(table(high, '<row><entry colname="a">x</entry><entry colname="c">y</entry></row>')).toBe("begin\nx | | y");
    expect(table(high, '<row><entry namest="a" nameend="c" morerows="900000000">x</entry></row><row><entry>y</entry></row>')).toBe("begin\nx\n| | | y");
    const n = 2_000;
    const specs = Array.from({ length: n }, (_, i) => `<colspec colname="k${i}"/>`).join("");
    const last = table(specs, `<row><entry colname="k${n - 1}">x</entry></row>`.repeat(n)).split("\n");
    expect(last).toHaveLength(n + 1);
    expect(last[n]?.length).toBeLessThan(1_000);
    const wide = table("", `<row>${'<entry morerows="9">x</entry>'.repeat(n)}</row><row><entry>y</entry></row>`).split("\n");
    expect(wide[1]?.split(" | ")).toEqual(Array(n).fill("x"));
    expect(wide[2]?.length).toBeLessThan(1_000);
  });
  test("equal artikelen in several bijlagen each keep their own", () => {
    const same = "<artikel><kop><nr>1</nr></kop><al>a</al></artikel>";
    const t = parseToestand(`<toestand><bijlage label="Bijlage A">${same}${same}</bijlage><bijlage label="Bijlage B">${same}</bijlage></toestand>`, PEIL);
    expect(t.artikelen.filter((a) => a.nr === "1").map((a) => a.pad)).toEqual(["Bijlage A", "Bijlage A", "Bijlage B"]);
  });
});
