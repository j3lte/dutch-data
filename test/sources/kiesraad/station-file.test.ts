/** Station file reducer, on lines cut from the real data.overheid.nl CSVs (test/fixtures/kiesraad/stations). */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { reduceStations, StationFileError } from "../../../src/sources/kiesraad/station-file.ts";

function fixture(name: string): string {
  return readFileSync(join(import.meta.dirname, "..", "..", "fixtures", "kiesraad", "stations", name), "utf8");
}

const HEAD = "GemeenteCode;GemeenteNaam;Postcode;StembureauNaam;StembureauCode;PartijNaam;AantalStemmen";

function csv(...rows: string[]): string {
  return [HEAD, ...rows].join("\n");
}

describe("reduceStations", () => {
  test("CRLF, quoted and unquoted values; code padded, postcode suffix and prefix removed", () => {
    const text = fixture("tk2025.csv");
    expect(text).toContain("\r\n");
    expect(reduceStations(text)).toEqual({
      "0014": {
        naam: "Groningen",
        groepen: [
          {
            waterschap: null,
            lijsten: ["BBB", "CDA", "VVD"],
            stembureaus: [
              { code: "SB100", naam: "Stadhuis", postcode: "9712HN", stemmen: [5, 123, 160] },
              { code: "SB101", naam: "Stadhuis", postcode: "9712HN", stemmen: [5, 121, 166] },
            ],
          },
        ],
      },
    });
  });

  test("no postcode, LF, a quote inside a quoted name", () => {
    expect(reduceStations(fixture("tk2010.csv"))["1699"]?.groepen[0]?.stembureaus).toEqual([
      { code: "SB6", naam: 'Obs "het Valkhof"', postcode: null, stemmen: [136] },
    ]);
  });

  test("two stations of one gemeente with the same code stay apart", () => {
    expect(reduceStations(fixture("tk2021-shared-code.csv"))["0277"]?.groepen[0]?.stembureaus).toEqual([
      { code: "SB1", naam: "Maandag", postcode: "6981CM", stemmen: [69, 19] },
      { code: "SB1", naam: "Gemeentehuis", postcode: "6981CL", stemmen: [50, 28] },
    ]);
  });

  test("several lists with one name in a station are added up", () => {
    const groep = reduceStations(fixture("gr2014-blanco.csv"))["0081"]?.groepen[0];
    expect(groep?.lijsten).toEqual(["Blanco (lijst )"]);
    expect(groep?.stembureaus[0]?.stemmen).toEqual([106]);
  });

  test("waterschappen: a group per waterschap with its own lists; an unnamed list keeps its votes", () => {
    const file = reduceStations(fixture("ab2023.csv"));
    expect(file["0014"]?.groepen.map((g) => [g.waterschap, g.lijsten, g.stembureaus.map((s) => s.stemmen)])).toEqual([
      ["AB2023_HunzeenAas", ["Water Natuurlijk", "VVD"], [[229, 82]]],
      ["AB2023_Noorderzijlvest", ["Water Natuurlijk", "VVD"], [[146, 26]]],
    ]);
    const borsele = file["0654"]?.groepen[0];
    expect(borsele?.lijsten).toEqual(["CDA", "(lijst zonder naam)"]);
    // one "Stembureau " is the file's own; a second one is part of the name the gemeente gave
    expect(borsele?.stembureaus[0]?.naam).toBe("Stembureau Heinkenszand, De Stenge");
  });

  test.each([
    ["Stembureau Gemeentehuis (postcode: 671BV)", "Gemeentehuis"],
    ["Stembureau Sportivo (postcode: 4731 LV Oude)", "Sportivo"],
    ["Stembureau Stadhuis (links) (postcode: 7001)", "Stadhuis (links)"],
    ["Gemeentehuis MB", "Gemeentehuis MB"],
    ["Stembureau", "Stembureau"],
    ["Stembureau (postcode: 9712 HN)", "Stembureau"],
    ["(postcode: 9712 HN)", "(postcode: 9712 HN)"],
    ["Stembureau_2 De Kiezel", "Stembureau_2 De Kiezel"],
  ])("station name %p is %p", (raw, naam) => {
    expect(reduceStations(csv(`14;Groningen;;${raw};SB1;CDA;1`))["0014"]?.groepen[0]?.stembureaus[0]?.naam).toBe(naam);
  });

  test.each([
    ["", null],
    ["9712 hn", "9712HN"],
    ["7437  VD", "7437VD"],
    ["4731HVOude", "4731HV"],
    ["6921", "6921"],
  ])("postcode %p is %p", (raw, postcode) => {
    expect(reduceStations(csv(`14;Groningen;${raw};A;SB1;CDA;1`))["0014"]?.groepen[0]?.stembureaus[0]?.postcode).toBe(postcode);
  });

  test("columns are read by name, in any order; blank lines and a missing list row are fine", () => {
    const text = "AantalStemmen;PartijNaam;StembureauCode;StembureauNaam;Postcode;GemeenteNaam;GemeenteCode\n\n3;CDA;SB1;A;;Groningen;14\n4;VVD;SB2;B;;Groningen;14\n\n";
    const groep = reduceStations(text)["0014"]?.groepen[0];
    expect(groep?.lijsten).toEqual(["CDA", "VVD"]);
    expect(groep?.stembureaus.map((s) => s.stemmen)).toEqual([
      [3, 0],
      [0, 4],
    ]);
  });

  test("a byte order mark is skipped", () => {
    expect(reduceStations(`\uFEFF${csv("14;Groningen;;A;SB1;CDA;1")}`)["0014"]?.naam).toBe("Groningen");
  });

  test("survives JSON unchanged", () => {
    const file = reduceStations(fixture("ab2023.csv"));
    expect(JSON.parse(JSON.stringify(file))).toEqual(file);
  });

  test.each([
    ["an empty file", "", "column"],
    ["another header", "Gemeente;Code;Partij\nA;G1;CDA", "column GemeenteCode"],
    ["a comma-separated file", HEAD.replaceAll(";", ","), "column"],
    ["only a header", `${HEAD}\n`, "no rows"],
    ["a cut-off row", csv("14;Groningen;;A;SB1;CDA;1", "14;Groningen;;A"), "line 3"],
    ["a count that is no number", csv("14;Groningen;;A;SB1;CDA;x"), "line 2"],
    ["an empty count", csv("14;Groningen;;A;SB1;CDA;"), "line 2"],
    ["a gemeente code that is no code", csv("G14;Groningen;;A;SB1;CDA;1"), "line 2"],
  ])("fails on %s", (_label, text, message) => {
    expect(() => reduceStations(text)).toThrow(StationFileError);
    expect(() => reduceStations(text)).toThrow(message);
  });
});
