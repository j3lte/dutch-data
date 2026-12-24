/** dso's old plans: what kind each is, whether only a PDF exists, and what a pons replaces. */
import { describe, expect, test } from "bun:test";
import { inPonsBox, ponsBoxes, replacedByPons, toPlan, type Plan } from "../../../src/sources/dso/plans.ts";
import { fixture } from "./fixtures.ts";

function plans(name: string): Plan[] {
  return (fixture(name) as { _embedded: { plannen: unknown[] } })._embedded.plannen.map(toPlan);
}

const utrecht = plans("plans-utrecht");

describe("toPlan", () => {
  test("reads the row of a plan", () => {
    expect(utrecht[3]).toEqual({
      id: "NL.IMRO.0344.BPSTADSKANTOVTERM-0601",
      naam: "Stadskantoor en OV-terminal",
      type: "bestemmingsplan",
      soort: "bestemmingsplan",
      tam: false,
      status: "onherroepelijk",
      datum: "2011-03-15",
      eigenaar: "gemeente Utrecht",
      link: expect.stringMatching(/^https:\/\/ruimtelijkeplannen\.nl\/documents\/NL\.IMRO\.0344\.BPSTADSKANTOVTERM-0601\/.*_index\.html$/),
      alleenPdf: false,
    });
  });

  test("names TAM and paraplu plans", () => {
    expect(utrecht.map((p) => p.soort)).toEqual([
      "TAM-omgevingsplan",
      "paraplubestemmingsplan",
      "paraplubestemmingsplan",
      "bestemmingsplan",
      "gemeentelijk plan; bestemmingsplan artikel 10",
    ]);
  });

  test("says that a plan exists only as PDF, and links the rules", () => {
    expect(utrecht.filter((p) => p.alleenPdf).map((p) => p.id)).toEqual(["NL.IMRO.03440000VIGBPH11-"]);
    const lelystad = plans("plans-lelystad").filter((p) => p.alleenPdf);
    expect(lelystad.map((p) => p.id)).toEqual(["NL.IMRO.09950000BPPP17-"]);
    expect(lelystad[0]?.link).toEndWith(".pdf");
  });

  test("reads the plans of Eindhoven, Groningen and two merged municipalities", () => {
    expect(plans("plans-eindhoven").map((p) => p.soort)).toEqual([
      "TAM-omgevingsplan",
      "paraplubestemmingsplan",
      "paraplubestemmingsplan",
      "paraplubestemmingsplan",
      "bestemmingsplan",
    ]);
    const consolidated = plans("plans-groningen").find((p) => p.status === "geconsolideerd");
    expect(consolidated).toMatchObject({ id: "NL.IMRO.0014.BP574BinnenstadGV-gv02", alleenPdf: false });
    expect(consolidated?.link).toEndWith(".html");
    expect(plans("plans-hellevoetsluis").map((p) => p.eigenaar)).toEqual(["gemeente Voorne aan Zee", "gemeente Voorne aan Zee"]);
    // the decisions of a court or a voorbereidingsbesluit are a PDF and nothing else
    expect(plans("plans-dijkenwaard").filter((p) => p.alleenPdf).map((p) => p.soort)).toEqual(["voorbereidingsbesluit", "gerechtelijke uitspraak", "gerechtelijke uitspraak"]);
  });

  test("does not claim PDF only when the reply says nothing about the parts", () => {
    expect(toPlan({ id: "x" })).toEqual({ id: "x", naam: "", type: "", soort: "", tam: false, status: "", datum: "", eigenaar: "", alleenPdf: false });
    expect(toPlan(null).id).toBe("");
  });
});

describe("replacedByPons", () => {
  test("replaces the named kinds and never a TAM plan", () => {
    const got = replacedByPons(utrecht, ["bestemmingsplan", "gemeentelijk plan; bestemmingsplan artikel 10"]);
    expect(got.gelden.map((p) => p.soort)).toEqual(["TAM-omgevingsplan"]);
    expect(got.vervangen).toHaveLength(4);
  });

  test("keeps a kind the pons does not name", () => {
    const got = replacedByPons(plans("plans-lelystad"), ["bestemmingsplan"]);
    expect(got.gelden.map((p) => p.type)).toEqual(["beheersverordening", "gemeentelijk plan; bestemmingsplan artikel 10"]);
    expect(got.vervangen).toHaveLength(3);
  });
});

describe("ponsBoxes", () => {
  test("gives the boxes of the areas a pons covers", () => {
    expect(ponsBoxes(fixture("documents-groningen"))).toEqual([[234576.416, 581812.891, 235784.183, 582819.107]]);
    const boxes = ponsBoxes(fixture("documents-utrecht"));
    expect(boxes[0]).toEqual([136155.442, 457514.131, 136331.767, 457656.964]);
    expect(inPonsBox([136200, 457600], boxes)).toBe(true);
    expect(inPonsBox([100000, 400000], boxes)).toBe(false);
    expect(ponsBoxes(fixture("documents-lelystad"))).toHaveLength(12);
  });

  test("takes the box of the whole pons when its parts have none", () => {
    const json = { _embedded: { regelingen: [{ _embedded: { pons: { boundingBox: { minX: 1, minY: 2, maxX: 3, maxY: 4 } } } }] } };
    expect(ponsBoxes(json)).toEqual([[1, 2, 3, 4]]);
    expect(ponsBoxes(undefined)).toEqual([]);
  });
});
