import { describe, expect, test } from "bun:test";
import { isKnown, match, SUPPORTED } from "../../../src/sources/cbg/excipients.ts";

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
  "MALTODEXTRINE",
  "CYCLODEXTRINE, GAMMA",
  "SUIKERZETMEELBOLLETJES",
  "STARCH, PREGELATINISED (NOT FROM WHEAT STARCH)",
  "PLANTAARDIGE OLIE, GEHYDREERD",
  "GELATINE (E 441)",
  "GELATINE, GEHYDROLYSEERD, AFKOMSTIG VAN VARKEN",
  "BUTTER TOFFEE FLAVOUR PHL-135461 (Givaudan)",
  "ZWAVELDIOXIDE (E 220)",
  "ZWAVELZUUR (E 513)",
  "POLYSORBAAT 80 (E 433)",
  "KALIUMSORBAAT (E 202)",
  "AMANDELOLIE",
  "NOOTMUSKAATOLIE",
  "TARTRAZINE (E 102)",
  "ALLURAROOD AC (E 129)",
  "BRILJANTBLAUW FCF (E 133)",
  "SORBITOL (E 420)",
  "SACCHAROIDE NATRIUM X-WATER (E 954)",
  "ASPARTAAM (E 951)",
  "CASTOROLIE, GEHYDROGENEERD",
  "MACROGOLGLYCEROLRICINOLEAAT",
  "TRICINE",
];

function found(term: string): { has: string[]; unclear: string[] } {
  const m = match(term, NAMES);
  return { has: [...m.ids].map((i) => NAMES[i] as string), unclear: [...m.unclear.keys()].map((i) => NAMES[i] as string) };
}

describe("excipient terms", () => {
  test("a Dutch plural matches what the singular does: never only the one name that is written in the plural", () => {
    const sulfites = [...NAMES.slice(0, 2), "ZWAVELDIOXIDE (E 220)"];
    expect(found("sulfieten").has).toEqual(sulfites);
    expect(found("sulfites").has).toEqual(sulfites);
    expect(found("benzoaten").has).toContain("NATRIUMBENZOAAT (E 211)");
  });

  test("fish is not viscose; milk is casein and milk protein, not lactic acid", () => {
    expect(found("vis").has).toEqual(["GELATINE, AFKOMSTIG VAN VIS"]);
    expect(found("fish").has).toEqual(["GELATINE, AFKOMSTIG VAN VIS"]);
    expect(found("melk").has).toEqual(["FORMALDEHYD-CASEIN (RI)", "CASEÏNE HYDROLYSAAT", "MELK EIWITTEN CONCENTRAAT", "LACTOSE 1-WATER"]);
  });

  test("lecithin and vegetable oil of unnamed origin may be soya; lecithin may be egg", () => {
    expect(found("soja")).toEqual({ has: ["LECITHINE, SOYA (E 322)"], unclear: ["LECITHINE (E 322)", "PLANTAARDIGE OLIE, GEHYDREERD"] });
    expect(found("ei")).toEqual({ has: ["EI FOSFATIDEN, GEZUIVERD", "LECITHINE, EI (E 322)"], unclear: ["LECITHINE (E 322)"] });
    expect(found("pinda").unclear).toEqual(["PLANTAARDIGE OLIE, GEHYDREERD"]);
    expect(found("sesam").unclear).toEqual(["PLANTAARDIGE OLIE, GEHYDREERD"]);
  });

  test("starch, dextrin and sugar spheres of an unnamed plant may be wheat; cyclodextrin and 'not from wheat' are not", () => {
    for (const term of ["gluten", "tarwe", "wheat", "coeliakie"])
      expect(found(term)).toEqual({ has: ["TARWEZETMEEL"], unclear: ["ZETMEEL, GEPREGELATINEERD", "MALTODEXTRINE", "SUIKERZETMEELBOLLETJES"] });
  });

  test("gelatin of unnamed origin may be fish, pig gelatin is not", () => {
    expect(found("vis")).toEqual({ has: ["GELATINE, AFKOMSTIG VAN VIS"], unclear: ["GELATINE (E 441)"] });
    expect(found("gelatine").has).toHaveLength(3);
    expect(found("gelatine").has).not.toContain("ZETMEEL, GEPREGELATINEERD");
  });

  test("a flavour named after butter or cream may hold milk", () => {
    expect(found("melk").unclear).toEqual(["BUTTER TOFFEE FLAVOUR PHL-135461 (Givaudan)"]);
  });

  test("other allergens", () => {
    expect(found("alcohol").has).toEqual(["ETHANOL 96 %"]);
    expect(found("parabenen").has).toEqual(["METHYLPARAHYDROXYBENZOAAT (E 218)"]);
    expect(found("pinda").has).toEqual(["ARACHIDEOLIE"]);
    expect(found("sulfiet").has).toContain("ZWAVELDIOXIDE (E 220)");
    expect(found("sulfiet").has).not.toContain("ZWAVELZUUR (E 513)");
    expect(found("sorbinezuur").has).toEqual(["KALIUMSORBAAT (E 202)"]);
    expect(found("noten").has).toEqual(["AMANDELOLIE"]);
    expect(found("azokleurstoffen").has).toEqual(["TARTRAZINE (E 102)", "ALLURAROOD AC (E 129)"]);
    expect(found("fructose").has).toEqual(["SUIKERZETMEELBOLLETJES", "SORBITOL (E 420)"]);
    expect(found("fenylalanine").has).toEqual(["ASPARTAAM (E 951)"]);
    expect(found("wonderolie").has).toEqual(["CASTOROLIE, GEHYDROGENEERD", "MACROGOLGLYCEROLRICINOLEAAT"]);
    expect([isKnown("Gluten"), isKnown("glutn")]).toEqual([true, false]);
  });

  test("every supported allergen is a known term with a reason for what it calls unclear", () => {
    expect(SUPPORTED.length).toBeGreaterThan(25);
    for (const name of SUPPORTED) {
      expect(isKnown(name)).toBe(true);
      const m = match(name, NAMES);
      if (m.unclear.size) expect(m.why).toBeTruthy();
    }
  });
});

describe("a flavouring or a derived substance is not the thing itself", () => {
  const names = ["SACCHAROSE", "HONINGSMAAKSTOF 503666 A Firmenich", "HONING", "POLYDEXTROSE (E 1200)", "SACCHAROSELAURAAT (E 473)", "SUCROSESTEARAAT (E 473)", "MACROGOL 120 METHYL GLUCOSE DIOLAAT", "POLYOXYETHYLEEN (40) SORBITOLSEPTAOLEAAT", "HAVERSTROO FLAVOUR ZD 49284", "TARWEZETMEEL", "SORBITOL (E 420)", "GLUCOSE 1-WATER"];
  const of = (term: string) => {
    const m = match(term, names);
    return { has: [...m.ids].map((i) => names[i]), unclear: [...m.unclear.keys()].map((i) => names[i]) };
  };

  test("sugars", () => {
    expect(of("suiker")).toEqual({ has: ["SACCHAROSE", "HONING", "GLUCOSE 1-WATER"], unclear: ["HONINGSMAAKSTOF 503666 A Firmenich", "POLYDEXTROSE (E 1200)", "SACCHAROSELAURAAT (E 473)", "SUCROSESTEARAAT (E 473)"] });
    expect(of("saccharose")).toEqual({ has: ["SACCHAROSE"], unclear: ["SACCHAROSELAURAAT (E 473)", "SUCROSESTEARAAT (E 473)"] });
    expect(of("glucose")).toEqual({ has: ["GLUCOSE 1-WATER"], unclear: ["POLYDEXTROSE (E 1200)"] });
    expect(of("fructose")).toEqual({ has: ["SACCHAROSE", "HONING", "SORBITOL (E 420)"], unclear: ["HONINGSMAAKSTOF 503666 A Firmenich", "SACCHAROSELAURAAT (E 473)", "SUCROSESTEARAAT (E 473)"] });
    expect(of("sorbitol")).toEqual({ has: ["SORBITOL (E 420)"], unclear: [] });
  });

  test("oat straw flavouring", () => {
    expect(of("gluten")).toEqual({ has: ["TARWEZETMEEL"], unclear: ["HAVERSTROO FLAVOUR ZD 49284"] });
  });
});
