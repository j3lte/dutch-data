/** dso's three classes of rules at a point, at article level. */
import { describe, expect, test } from "bun:test";
import { reduceAnnotations } from "../../../src/sources/dso/annotations.ts";
import { selectRules } from "../../../src/sources/dso/rules.ts";
import { reduceStructure } from "../../../src/sources/dso/structure.ts";
import { fixture } from "./fixtures.ts";

const utrecht = reduceStructure(fixture("structure-utrecht"));
const atUtrecht = reduceAnnotations(fixture("annotations-utrecht"));
const eindhoven = reduceStructure(fixture("structure-eindhoven"));
const atEindhoven = reduceAnnotations(fixture("annotations-eindhoven"));

describe("selectRules", () => {
  test("shows the articles with a smaller location and counts the general ones per chapter", () => {
    const got = selectRules(atUtrecht, utrecht);
    expect(got.hierSpecifiek.map((r) => r.artikel)).toEqual(["4.9", "6.76", "6.77", "6.78", "8.1", "9.12"]);
    expect(got.hierSpecifiek[2]).toMatchObject({ artikel: "6.77", titel: "Wonen", geldtOp: ["tijdelijke deel van het omgevingsplan"] });
    expect(got.heleGebied).toEqual([
      { hoofdstuk: "Hoofdstuk 1 Algemene bepalingen", artikelen: 1 },
      { hoofdstuk: "Hoofdstuk 22 Activiteiten", artikelen: 2 },
      { hoofdstuk: "Hoofdstuk 23 Slotbepalingen", artikelen: 1 },
    ]);
    expect(got.alleenActiviteit).toEqual([]);
    expect(got.heleGebiedTreffers).toBeUndefined();
    expect([got.zonderTekst, got.zonderPlaats]).toEqual([0, 0]);
  });

  test("counts the general articles where no article has a smaller location", () => {
    const got = selectRules(reduceAnnotations(fixture("annotations-giethoorn")), reduceStructure(fixture("structure-giethoorn")));
    expect(got.hierSpecifiek).toEqual([]);
    expect(got.heleGebied).toEqual([
      { hoofdstuk: "Hoofdstuk 1 Algemene bepalingen", artikelen: 1 },
      { hoofdstuk: "Hoofdstuk 22 ACTIVITEITEN", artikelen: 3 },
    ]);
  });

  test("lists a rule that applies only through its activity apart, with its own location", () => {
    const got = selectRules(atEindhoven, eindhoven);
    expect(got.hierSpecifiek.map((r) => r.artikel)).toEqual(["1.8", "3.5", "22.271"]);
    expect(got.alleenActiviteit).toHaveLength(1);
    expect(got.alleenActiviteit[0]).toMatchObject({
      artikel: "8.4",
      geldtOp: [],
      eigenLocaties: ["ruimtelijke regels tijdelijk deel vervallen"],
      activiteitOp: ["Ambtsgebied Gemeente Eindhoven"],
    });
  });

  test("searches number, title and text of all rules, the general ones too", () => {
    const got = selectRules(atUtrecht, utrecht, { zoek: "voorrangsbepaling" });
    expect(got.hierSpecifiek).toEqual([]);
    expect(got.heleGebiedTreffers?.map((r) => r.artikel)).toEqual(["22.1"]);
    expect(got.heleGebied).toEqual([{ hoofdstuk: "Hoofdstuk 22 Activiteiten", artikelen: 1 }]);
    expect(selectRules(atUtrecht, utrecht, { zoek: "9.12" }).hierSpecifiek.map((r) => r.artikel)).toEqual(["9.12"]);
  });

  test("says how many the cap left out, per class", () => {
    const got = selectRules(atEindhoven, eindhoven, { max: 2 });
    expect(got.hierSpecifiek.map((r) => r.artikel)).toEqual(["1.8", "3.5"]);
    expect(got.alleenActiviteit).toEqual([]);
    expect(got.nietGetoond).toEqual({ hierSpecifiek: 1, heleGebied: 0, alleenActiviteit: 1 });
  });

  test("cuts at 40 rows unless told otherwise", () => {
    const delen = Array.from({ length: 41 }, (_, i) => ({ wId: `a${i}`, soort: "artikel", nummer: `${i}`, titel: "", tekst: "x" }));
    const regels = delen.map((d) => ({ wId: d.wId, eigen: [{ naam: "hier", heleGebied: false }], activiteit: [] }));
    const got = selectRules({ ...atUtrecht, regels }, { delen });
    expect(got.hierSpecifiek).toHaveLength(40);
    expect(got.nietGetoond.hierSpecifiek).toBe(1);
  });

  test("counts rules whose text is not in the document", () => {
    const got = selectRules(atUtrecht, { delen: [] });
    expect(got.hierSpecifiek).toEqual([]);
    expect(got.zonderTekst).toBe(atUtrecht.regels.length);
  });

  test("counts a rule that hits the point by no location at all", () => {
    const got = selectRules({ ...atUtrecht, regels: [{ wId: "a", eigen: [], activiteit: [] }] }, { delen: [{ wId: "a", soort: "artikel", nummer: "1", titel: "", tekst: "" }] });
    expect(got.zonderPlaats).toBe(1);
    expect([got.hierSpecifiek, got.alleenActiviteit, got.heleGebied]).toEqual([[], [], []]);
  });
});
