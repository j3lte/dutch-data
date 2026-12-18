import { describe, expect, test } from "bun:test";
import { accidentRow, GROUP_VALUES } from "../../../src/sources/rws/accidents.ts";

describe("accidentRow", () => {
  test("uniform keys, lat/lon from [lon, lat], null for missing", () => {
    const f = {
      geometry: { type: "Point", coordinates: [5.136, 52.1027] },
      properties: { jaar_ongeval: 2024, verkeersongeval_afloop: "Letsel", aard_ongeval: "Flank", partij_1_objecttype: "Personenauto", partij_2_objecttype: "Fiets", maximum_snelheid: 50, wegsituatie: "Kruispunt, 4 takken", lichtgesteldheid: "Daglicht", weersgesteldheid: "Droog", straatnaam: "Biltstraat", woonplaats: "Utrecht", gemeente: "Utrecht", wegbeheerder: "Gemeente", hectometer: null, bebouwde_kom: "Binnen" },
    };
    expect(accidentRow(f)).toEqual({ jaar: 2024, afloop: "Letsel", aard: "Flank", partijen: "Personenauto / Fiets", maximumSnelheid: 50, wegsituatie: "Kruispunt, 4 takken", bebouwdeKom: "Binnen", licht: "Daglicht", weer: "Droog", straatnaam: "Biltstraat", woonplaats: "Utrecht", gemeente: "Utrecht", wegbeheerder: "Gemeente", hectometer: null, lat: 52.1027, lon: 5.136 });
    const empty = accidentRow({ properties: {} });
    expect(Object.keys(empty)).toEqual(Object.keys(accidentRow(f)));
    expect(empty.lat).toBeNull();
    expect(empty.partijen).toBeNull();
  });
});

describe("GROUP_VALUES", () => {
  test("live domains (2026-12-18)", () => {
    expect(GROUP_VALUES.afloop).toEqual(["dodelijk", "letsel", "ums"]);
    expect(GROUP_VALUES.provincie).toHaveLength(12);
    expect(GROUP_VALUES.provincie).toContain("Friesland");
    expect(GROUP_VALUES.aard).toHaveLength(10);
    expect(GROUP_VALUES.wegbeheerder).toEqual(["Rijk", "Provincie", "Gemeente", "Waterschap", "Overig"]);
  });
});
