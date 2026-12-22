import { describe, expect, test } from "bun:test";
import { isKnown, match } from "../../../src/sources/cbg/excipients.ts";

/** Names as the register file writes them. */
const NAMES = [
  "NATRIUMMETABISULFIET (E 223)",
  "SULFIETEN INCLUSIEF METABISULFIETEN",
  "NATRIUMBENZOAAT (E 211)",
  "GELATINE, AFKOMSTIG VAN VIS",
  "VISCOSE",
  "FORMALDEHYD-CASEIN (RI)",
  "CASEÏNE HYDROLYSAAT",
  "MELKZUUR (E 270)",
  "MELK EIWITTEN CONCENTRAAT",
  "EI FOSFATIDEN, GEZUIVERD",
  "LECITHINE, SOYA (E 322)",
  "LECITHINE, EI (E 322)",
  "LECITHINE (E 322)",
  "TARWEZETMEEL",
  "ZETMEEL, GEPREGELATINEERD",
  "MAÏSZETMEEL",
  "BENZYLALCOHOL (E 1519)",
  "ETHANOL 96 %",
  "METHYLPARAHYDROXYBENZOAAT (E 218)",
  "ARACHIDEOLIE",
  "LACTOSE 1-WATER",
];

function found(term: string): { has: string[]; unclear: string[] } {
  const m = match(term, NAMES);
  return { has: [...m.ids].map((i) => NAMES[i] as string), unclear: [...m.unclear].map((i) => NAMES[i] as string) };
}

describe("excipient terms", () => {
  test("a Dutch plural matches what the singular does: never only the one name that is written in the plural", () => {
    expect(found("sulfieten").has).toEqual(NAMES.slice(0, 2));
    expect(found("sulfites").has).toEqual(NAMES.slice(0, 2));
    expect(found("benzoaten").has).toContain("NATRIUMBENZOAAT (E 211)");
  });

  test("fish is not viscose; milk is casein and milk protein, not lactic acid", () => {
    expect(found("vis").has).toEqual(["GELATINE, AFKOMSTIG VAN VIS"]);
    expect(found("fish").has).toEqual(["GELATINE, AFKOMSTIG VAN VIS"]);
    expect(found("melk").has).toEqual(["FORMALDEHYD-CASEIN (RI)", "CASEÏNE HYDROLYSAAT", "MELK EIWITTEN CONCENTRAAT", "LACTOSE 1-WATER"]);
  });

  test("lecithin of unnamed origin may be soya or egg", () => {
    expect(found("soja")).toEqual({ has: ["LECITHINE, SOYA (E 322)"], unclear: ["LECITHINE (E 322)"] });
    expect(found("ei")).toEqual({ has: ["EI FOSFATIDEN, GEZUIVERD", "LECITHINE, EI (E 322)"], unclear: ["LECITHINE (E 322)"] });
  });

  test("starch of an unnamed plant may be wheat", () => {
    for (const term of ["gluten", "tarwe", "wheat"]) expect(found(term)).toEqual({ has: ["TARWEZETMEEL"], unclear: ["ZETMEEL, GEPREGELATINEERD"] });
  });

  test("other allergens", () => {
    expect(found("alcohol").has).toEqual(["ETHANOL 96 %"]);
    expect(found("parabenen").has).toEqual(["METHYLPARAHYDROXYBENZOAAT (E 218)"]);
    expect(found("pinda").has).toEqual(["ARACHIDEOLIE"]);
    expect([isKnown("Gluten"), isKnown("glutn")]).toEqual([true, false]);
  });
});
