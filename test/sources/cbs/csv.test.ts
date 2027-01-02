/** The CSV of a table: its header from the query, its rows, and the source below it. */
import { describe, expect, test } from "bun:test";
import { BOM } from "../../../src/lib/csv-write.ts";
import { csvColumns, csvFooter, csvHeader, csvRows } from "../../../src/sources/cbs/csv.ts";
import type { Dim, Measure, Query, Result } from "../../../src/sources/cbs/types.ts";

const REGIONS: Dim = { id: "RegioS", title: "Regio's", kind: "GeoDimension" };
const YEARS: Dim = { id: "Perioden", title: "Perioden", kind: "TimeDimension" };

function query(measures: Measure[], dims: Dim[] = [REGIONS, YEARS]): Query {
  return { meta: { dims }, sel: {}, measures } as unknown as Query;
}

function measure(key: string, title: string, o: Partial<Measure> = {}): Measure {
  return { id: key, key, title, ...o };
}

function header(q: Query, varying = q.meta.dims): string {
  return csvHeader(csvColumns(q, varying));
}

describe("header", () => {
  test("a varying dimension has its code and its title, a measure its title and unit", () => {
    expect(header(query([measure("a", "Bevolking", { unit: "aantal" }), measure("b", "Naam")]))).toBe(`${BOM}Regio's (code);Regio's;Perioden (code);Perioden;Bevolking (aantal);Naam\r\n`);
  });
  test("a fixed dimension has no column", () => {
    expect(header(query([measure("a", "Bevolking")]), [REGIONS])).toBe(`${BOM}Regio's (code);Regio's;Bevolking\r\n`);
  });
  test("a name used twice gets its group in front", () => {
    const twice = [measure("a", "Totaal", { group: "Mannen" }), measure("b", "Totaal", { group: "Vrouwen" })];
    expect(header(query(twice), [])).toBe(`${BOM}Mannen › Totaal;Vrouwen › Totaal\r\n`);
  });
  test("when the group does not help, the key goes behind it", () => {
    const twice = [measure("totaal", "Totaal", { group: "A" }), measure("totaal_2", "Totaal", { group: "A" }), measure("p", "Perioden")];
    expect(header(query(twice), [YEARS])).toBe(`${BOM}Perioden (code);Perioden [Perioden];A › Totaal [totaal];A › Totaal [totaal_2];Perioden [p]\r\n`);
  });
});

test("rows follow the columns, through the CSV rules", () => {
  const columns = csvColumns(query([measure("a", "Aantal"), measure("b", "Naam")], [REGIONS]), [REGIONS]);
  const rows = [
    { RegioS: "GM0014", RegioS_titel: "Groningen", a: 1.5, b: "=x" },
    { RegioS: "0738", RegioS_titel: "Oud;dorp", a: null, b: "" },
  ];
  expect(csvRows(columns, rows)).toBe(`GM0014;Groningen;1,5;'=x\r\n"=""0738""";"Oud;dorp";;\r\n`);
  expect(csvRows(columns, [])).toBe("");
});

function result(more: Partial<Result> = {}): Result {
  return { tabel: "03759ned", titel: "Bevolking", bron: "https://opendata.cbs.nl/statline/#/CBS/nl/dataset/03759ned/table", api: "v4", vast: {}, kolommen: {}, rijen: [], ...more };
}

describe("footer", () => {
  test("source and licence after one empty row", () => {
    expect(csvFooter(query([]), result(), "2027-01-02")).toBe(
      [
        "",
        "Bron;Centraal Bureau voor de Statistiek (CBS), StatLine",
        "Tabel;03759ned: Bevolking",
        "StatLine;https://opendata.cbs.nl/statline/#/CBS/nl/dataset/03759ned/table",
        "Licentie;CC BY 4.0;https://creativecommons.org/licenses/by/4.0/",
        'Opgehaald op;"=""2027-01-02"""',
        "",
      ].join("\r\n"),
    );
  });
  test("the date of CBS, the fixed dimensions, provisional periods, notes and empty rows", () => {
    const text = csvFooter(query([]), result({ gewijzigd: "2026-06-01", vast: { RegioS: "Nederland (NL01)" }, voorlopig: ["2025", "2026"], let: "first; second", legeRijenWeggelaten: 3 }), "2027-01-02");
    expect(text.split("\r\n").slice(6)).toEqual([
      'Door CBS gewijzigd op;"=""2026-06-01"""',
      "Vast: Regio's;Nederland (NL01)",
      "Voorlopige cijfers;2025, 2026",
      'Let op;"first; second"',
      "Lege rijen weggelaten;3",
      "",
    ]);
  });
  test("no provisional periods, no line for them", () => {
    expect(csvFooter(query([]), result({ voorlopig: [] }), "2027-01-02")).not.toContain("Voorlopig");
  });
});
