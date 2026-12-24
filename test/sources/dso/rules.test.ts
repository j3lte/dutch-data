/** dso's three classes of rules at a point, at article level. */
import { describe, expect, test } from "bun:test";
import { reduceAnnotations, type Annotations, type RuleAnnotation } from "../../../src/sources/dso/annotations.ts";
import { selectRules } from "../../../src/sources/dso/rules.ts";
import { reduceStructure, type Part } from "../../../src/sources/dso/structure.ts";
import { fixture } from "./fixtures.ts";

const utrecht = reduceStructure(fixture("structure-utrecht"));
const atUtrecht = reduceAnnotations(fixture("annotations-utrecht"));
const eindhoven = reduceStructure(fixture("structure-eindhoven"));
const atEindhoven = reduceAnnotations(fixture("annotations-eindhoven"));

const HERE = { naam: "hier", heleGebied: false };
const ALL = { naam: "gemeente", heleGebied: true };

function part(wId: string, soort: string, nummer: string, more: Partial<Part> = {}): Part {
  return { wId, soort, nummer, titel: "", tekst: "x", ...more };
}

function rule(wId: string, eigen: RuleAnnotation["eigen"] = [], activiteit: RuleAnnotation["activiteit"] = [], buiten?: string[]): RuleAnnotation {
  return { wId, eigen, activiteit, ...(buiten ? { buiten } : {}) };
}

function at(...regels: RuleAnnotation[]): Annotations {
  return { regels, zonderTekst: 0, normen: [], aanwijzingen: [], inPons: "nee" };
}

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

  test("says which leden apply and which do not", () => {
    const got = selectRules(atUtrecht, utrecht).hierSpecifiek;
    expect(got.map((r) => [r.artikel, r.leden, r.ledenNietHier])).toEqual([
      ["4.9", ["1"], ["2", "3", "4", "5"]],
      ["6.76", ["1"], ["2", "3"]],
      ["6.77", ["1", "2", "3", "4", "5", "6", "7", "8"], undefined],
      ["6.78", undefined, undefined],
      ["8.1", undefined, undefined],
      ["9.12", ["2"], ["1", "3"]],
    ]);
  });

  // made up after Eindhoven article 5.15, whose lid 3 applies at the point only through its activity
  test.each([
    ["a smaller location", HERE],
    ["the whole area", ALL],
  ])("lists a lid that applies only through its activity apart, next to leden of %s", (_name, own) => {
    const delen = [part("a", "artikel", "5.15"), ...["1", "2", "3", "4", "5"].map((n) => part(`l${n}`, "lid", `${n}.`, { ouder: "a" }))];
    const got = selectRules(at(rule("l1", [own]), rule("l2", [own]), rule("l3", [], [ALL], ["elders"]), rule("l4")), { delen });
    const main = got.hierSpecifiek[0] ?? got.heleGebiedTreffers?.[0];
    if (own.heleGebied) expect(got.heleGebied).toEqual([{ hoofdstuk: "buiten de hoofdstukken", artikelen: 1, deels: 1 }]);
    else expect(main).toMatchObject({ leden: ["1", "2"], ledenAlleenActiviteit: ["3"], ledenZonderPlaats: ["4"], ledenNietHier: ["5"] });
    expect(got.alleenActiviteit).toEqual([
      { artikel: "5.15", titel: "", wId: "a", geldtOp: [], tekens: expect.any(Number), leden: ["3"], ledenNietHier: ["5"], ledenZonderPlaats: ["4"], eigenLocaties: ["elders"], activiteitOp: ["gemeente"] },
    ]);
  });

  test("a lid with a rule of its own location and one of an activity applies", () => {
    const delen = [part("a", "artikel", "1"), part("l1", "lid", "1.", { ouder: "a" })];
    const got = selectRules(at(rule("l1", [HERE]), rule("l1", [], [ALL], ["elders"])), { delen });
    expect(got.hierSpecifiek[0]?.leden).toEqual(["1"]);
    expect(got.alleenActiviteit).toEqual([]);
  });

  test("counts partial articles among the general ones", () => {
    const got = selectRules(reduceAnnotations(fixture("annotations-eindhoven")), eindhoven, { zoek: "1.8" });
    expect(got.hierSpecifiek[0]?.ledenNietHier).toEqual(["11"]);
    const delen = [part("a", "artikel", "1"), part("l1", "lid", "1.", { ouder: "a" }), part("l2", "lid", "2.", { ouder: "a" })];
    expect(selectRules(at(rule("l1", [ALL])), { delen }).heleGebied).toEqual([{ hoofdstuk: "buiten de hoofdstukken", artikelen: 1, deels: 1 }]);
  });

  test("counts reserved and lapsed articles apart, and marks their rows", () => {
    const delen = [part("a", "artikel", "1"), part("b", "artikel", "2", { gereserveerd: true }), part("c", "artikel", "3", { vervallen: true }), part("d", "artikel", "4", { vervallen: true })];
    const got = selectRules(at(rule("a", [ALL]), rule("b", [ALL]), rule("c", [ALL]), rule("d", [HERE])), { delen });
    expect(got.heleGebied).toEqual([{ hoofdstuk: "buiten de hoofdstukken", artikelen: 1, gereserveerd: 1, vervallen: 1 }]);
    expect(got.hierSpecifiek[0]).toMatchObject({ artikel: "4", vervallen: true });
  });

  test("keeps a rule on a part above article level", () => {
    const delen = [part("h", "hoofdstuk", "3", { titel: "Geluid", tekst: "" }), part("a", "artikel", "3.1", { ouder: "h" })];
    expect(selectRules(at(rule("h", [HERE])), { delen }).hierSpecifiek.map((r) => r.artikel)).toEqual(["hoofdstuk 3"]);
    // its own heading is searched: it must not vanish from a search without a count
    expect(selectRules(at(rule("h", [HERE])), { delen }, { zoek: "geluid" }).hierSpecifiek.map((r) => r.artikel)).toEqual(["hoofdstuk 3"]);
    expect(selectRules(at(rule("h", [ALL])), { delen }, { zoek: "geluid" }).heleGebiedTreffers).toHaveLength(1);
    expect(selectRules(at(rule("h", [HERE])), { delen }, { zoek: "water" }).hierSpecifiek).toEqual([]);
  });

  test("caps the general hits too", () => {
    const delen = Array.from({ length: 5 }, (_, i) => part(`a${i}`, "artikel", `${i}`, { tekst: "geluid" }));
    const got = selectRules(at(...delen.map((d) => rule(d.wId, [ALL]))), { delen }, { zoek: "geluid", max: 3 });
    expect(got.heleGebiedTreffers).toHaveLength(3);
    expect(got.nietGetoond.heleGebied).toBe(2);
  });

  test("a search of punctuation only is no search", () => {
    const got = selectRules(atUtrecht, utrecht, { zoek: "?!" });
    expect(got.hierSpecifiek).toHaveLength(6);
    expect(got.heleGebiedTreffers).toBeUndefined();
  });

  test("shows the qualifications of the activities at the point", () => {
    const rows = selectRules(atUtrecht, utrecht).hierSpecifiek;
    expect(rows.find((r) => r.artikel === "9.12")?.kwalificaties).toEqual(["gebod"]);
    expect(rows.find((r) => r.artikel === "8.1")?.kwalificaties).toBeUndefined();
    expect(selectRules(atEindhoven, eindhoven).alleenActiviteit[0]?.kwalificaties).toEqual(["vergunningplicht"]);
  });

  test("names the articles of a norm", () => {
    const annotations = { ...at(rule("l1", [HERE])), normen: [{ naam: "hoogte", waarde: "3", locaties: ["hier"], regels: ["l1", "weg"] }] };
    const delen = [part("a", "artikel", "2.4"), part("l1", "lid", "1.", { ouder: "a" })];
    expect(selectRules(annotations, { delen }).normen).toEqual([{ naam: "hoogte", waarde: "3", locaties: ["hier"], artikelen: ["2.4"] }]);
  });
});

describe("selectRules: rules on the article as a whole next to rules on leden", () => {
  const delen = [part("a", "artikel", "1"), part("l1", "lid", "1.", { ouder: "a" }), part("l2", "lid", "2.", { ouder: "a" }), part("l3", "lid", "3.", { ouder: "a" })];

  // Amsterdam 4.16: leden 1, 2, 4 and 5 apply everywhere, only lid 3 in a smaller location
  test("names the leden that apply everywhere, which the smaller location is not about", () => {
    const row = selectRules(at(rule("l1", [HERE]), rule("l2", [ALL]), rule("l3", [ALL])), { delen }).hierSpecifiek[0];
    expect(row).toMatchObject({ geldtOp: ["hier"], leden: ["1", "2", "3"], ledenHeleGebied: ["2", "3"] });
  });

  test("does not report leden as absent that a rule on the whole article covers", () => {
    const row = selectRules(at(rule("a", [ALL]), rule("l1", [HERE])), { delen }).hierSpecifiek[0];
    expect(row).toMatchObject({ leden: ["1", "2", "3"], ledenHeleGebied: ["2", "3"] });
    expect(row?.ledenNietHier).toBeUndefined();
  });

  test("a whole-article rule of another class covers the leden only in its own", () => {
    const got = selectRules(at(rule("a", [], [ALL], ["elders"]), rule("l1", [HERE])), { delen });
    expect(got.hierSpecifiek[0]).toMatchObject({ leden: ["1"], ledenAlleenActiviteit: ["2", "3"] });
    expect(got.alleenActiviteit[0]).toMatchObject({ leden: ["2", "3"] });
  });

  test("a rule on the whole article alone reports no lid as absent", () => {
    const row = selectRules(at(rule("a", [HERE])), { delen }).hierSpecifiek[0];
    expect(row?.ledenNietHier).toBeUndefined();
    expect(row?.leden).toBeUndefined();
  });

  test("shows the leden without a location on an activity row too", () => {
    const got = selectRules(at(rule("l1", [], [ALL], ["elders"]), rule("l2")), { delen });
    expect(got.alleenActiviteit[0]).toMatchObject({ leden: ["1"], ledenZonderPlaats: ["2"], ledenNietHier: ["3"] });
  });

  test.each([
    ["an activity", rule("l2", [], [ALL], ["elders"])],
    ["no location", rule("l2")],
  ])("counts an article as partial when a lid applies only by %s", (_name, second) => {
    const two = delen.slice(0, 3);
    expect(selectRules(at(rule("l1", [ALL]), second), { delen: two }).heleGebied[0]).toMatchObject({ artikelen: 1, deels: 1 });
  });

  test("a rule on another part inside an article is a rule of the article", () => {
    const inside = [part("a", "artikel", "1"), part("s", "begrippenlijst", "", { ouder: "a" })];
    expect(selectRules(at(rule("s", [HERE])), { delen: inside }).hierSpecifiek.map((r) => r.wId)).toEqual(["a"]);
  });

  test("marks a reserved article on its row", () => {
    const got = selectRules(at(rule("a", [HERE])), { delen: [part("a", "artikel", "1", { gereserveerd: true })] });
    expect(got.hierSpecifiek[0]?.gereserveerd).toBe(true);
  });

  test("a number with a lid searches the article", () => {
    const got = selectRules(at(rule("l1", [HERE])), { delen }, { zoek: "artikel 1 lid 2" });
    expect(got.hierSpecifiek.map((r) => r.wId)).toEqual(["a"]);
  });
});
