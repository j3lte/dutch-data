/** Station file reducer, on lines cut from the real data.overheid.nl CSVs (test/fixtures/kiesraad/stations). */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { readStationZip, reduceStations, stationReducer, StationFileError } from "../../../src/sources/kiesraad/station-file.ts";
import { makeZip } from "../tk/tk-helpers.ts";

function fixture(name: string): Uint8Array {
  return readFileSync(join(import.meta.dirname, "..", "..", "fixtures", "kiesraad", "stations", name));
}

const HEAD = "GemeenteCode;GemeenteNaam;Postcode;StembureauNaam;StembureauCode;PartijNaam;AantalStemmen";

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function csv(...rows: string[]): Uint8Array {
  return bytes([HEAD, ...rows].join("\n"));
}

describe("reduceStations", () => {
  test("CRLF, quoted and unquoted values; code padded, postcode suffix and prefix removed", () => {
    const text = fixture("tk2025.csv");
    expect(Buffer.from(text).includes("\r\n")).toBe(true);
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

  test("a gemeente whose station repeats a nameless blank list is left out: per-candidate rows, no party", () => {
    const file = reduceStations(fixture("gr2014-blanco.csv"));
    expect(Object.keys(file)).toEqual(["0003"]);
  });

  test("one nameless blank row in a station is kept; other lists with one name are added up", () => {
    const file = reduceStations(csv("14;Groningen;;A;SB1;Blanco (lijst );2", "14;Groningen;;B;SB2;Blanco (lijst );3", "14;Groningen;;A;SB1;CDA;1", "14;Groningen;;A;SB1;CDA;4"));
    expect(file["0014"]?.groepen[0]?.stembureaus.map((s) => s.stemmen)).toEqual([
      [2, 5],
      [3, 0],
    ]);
  });

  test("a file of only unusable gemeenten is an empty result, not an error", () => {
    expect(reduceStations(csv("81;L;;A;SB1;Blanco (lijst );1", "81;L;;A;SB1;Blanco (lijst );1"))).toEqual({});
  });

  test("names beyond ASCII survive, on every line", () => {
    const rows = Array.from({ length: 3000 }, (_, i) => `14;Súdwest-Fryslân;;Dorpshûs € 𝔸 ${i};SB${i};Appèl;1`);
    const gemeente = reduceStations(csv(...rows))["0014"];
    expect(gemeente?.naam).toBe("Súdwest-Fryslân");
    expect(gemeente?.groepen[0]?.lijsten).toEqual(["Appèl"]);
    expect(gemeente?.groepen[0]?.stembureaus.filter((s, i) => s.naam !== `Dorpshûs € 𝔸 ${i}`)).toEqual([]);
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
    const groep = reduceStations(bytes(text))["0014"]?.groepen[0];
    expect(groep?.lijsten).toEqual(["CDA", "VVD"]);
    expect(groep?.stembureaus.map((s) => s.stemmen)).toEqual([
      [3, 0],
      [0, 4],
    ]);
  });

  test("a byte order mark is skipped", () => {
    expect(reduceStations(bytes(`\uFEFF${HEAD}\n14;Groningen;;A;SB1;CDA;1`))["0014"]?.naam).toBe("Groningen");
  });

  test("the same result however the bytes are cut, also inside a character or a CRLF", () => {
    const whole = fixture("tk2025.csv");
    const accents = new TextEncoder().encode(`\uFEFF${HEAD}\r\n14;Súdwest;;Dorpshûs € 𝔸;SB1;Appèl;1\r\n`);
    const expected = reduceStations(accents);
    for (let cut = 1; cut < accents.length; cut++) {
      const reducer = stationReducer();
      reducer.push(accents.subarray(0, cut));
      reducer.push(accents.subarray(cut));
      expect(reducer.finish()).toEqual(expected);
    }
    const single = stationReducer();
    for (let i = 0; i < whole.length; i++) single.push(whole.subarray(i, i + 1));
    expect(single.finish()).toEqual(reduceStations(whole));
    expect(reduceStations(accents)["0014"]?.groepen[0]?.stembureaus[0]?.naam).toBe("Dorpshûs € 𝔸");
  });

  test("keeps nothing of the chunk it was given", () => {
    const chunk = Uint8Array.from(csv("14;Groningen;;A;SB1;CDA;1"));
    const reducer = stationReducer();
    reducer.push(chunk);
    chunk.fill(0);
    expect(reducer.finish()["0014"]?.naam).toBe("Groningen");
  });

  test("a file without newlines is refused, not buffered", () => {
    const reducer = stationReducer();
    expect(() => {
      for (let i = 0; i < 10; i++) reducer.push(new Uint8Array(32 * 1024).fill(65));
    }).toThrow("a line over");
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
    ["a cut-off row", [HEAD, "14;Groningen;;A;SB1;CDA;1", "14;Groningen;;A"].join("\n"), "line 3"],
    ["a count that is no number", [HEAD, "14;Groningen;;A;SB1;CDA;x"].join("\n"), "line 2"],
    ["an empty count", [HEAD, "14;Groningen;;A;SB1;CDA;"].join("\n"), "line 2"],
    ["a gemeente code that is no code", [HEAD, "G14;Groningen;;A;SB1;CDA;1"].join("\n"), "line 2"],
  ])("fails on %s", (_label, text, message) => {
    expect(() => reduceStations(bytes(text))).toThrow(StationFileError);
    expect(() => reduceStations(bytes(text))).toThrow(message);
  });
});

describe("readStationZip", () => {
  /** A one-entry stored ZIP. */
  function zip(name: string, data: Uint8Array): Uint8Array {
    return makeZip({ [name]: Buffer.from(data).toString("utf8") }, false);
  }

  test("reads the per-station entry, under either of its names", async () => {
    for (const name of ["TK2025_Stemmen_Per_Lijst_Per_Stembureau.csv", "GR2018_Stemmen_Per_Lijst_Per_Gemeente_Per_Stembureau.csv"]) {
      expect(await Effect.runPromise(readStationZip(zip(name, fixture("tk2025.csv"))))).toEqual(reduceStations(fixture("tk2025.csv")));
    }
  });

  test.each([
    ["no such entry", zip("uitslag.csv", csv("14;G;;A;SB1;CDA;1")), "ZipError"],
    ["a bad row", zip("x_Per_Stembureau.csv", csv("14;G;;A")), "StationFileError"],
    ["no rows", zip("x_Per_Stembureau.csv", bytes(HEAD)), "StationFileError"],
  ])("fails typed: %s", async (_label, input, tag) => {
    const error = await Effect.runPromise(Effect.flip(readStationZip(input)));
    expect<string>(error._tag).toBe(tag);
  });
});
