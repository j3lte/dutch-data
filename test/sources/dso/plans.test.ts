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
      isHistorisch: false,
      regelStatus: "geldend",
      regelBinding: "burgerbindend",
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

  // the parts of NL.IMRO.0995.BHV01-VG01, a plan whose decision is listed before its rules
  test("links the rules before the besluitdocument", () => {
    const at = (file: string) => `https://www.ruimtelijkeplannen.nl/documents/${file}`;
    const part = (type: string, file: string) => ({ type, externeReferenties: [at(file)] });
    const json = { verwijzingNaarVaststellingsbesluit: at("vb.pdf"), heeftOnderdelen: [part("besluitdocument", "d.html"), part("voorschriften/regels", "r.html")] };
    expect(toPlan(json).link).toBe(at("r.html"));
    expect(toPlan({ ...json, heeftOnderdelen: [part("besluitdocument", "d.html")] }).link).toBe(at("d.html"));
  });

  test("does not claim PDF only when the reply says nothing about the parts", () => {
    expect(toPlan({ id: "x" })).toEqual({ id: "x", naam: "", type: "", soort: "", tam: false, status: "", datum: "", eigenaar: "", alleenPdf: false });
    expect(toPlan(null).id).toBe("");
  });
});

describe("replacedByPons", () => {
  test("replaces the plans with these ids, whatever their type, and never a TAM plan", () => {
    const got = replacedByPons(utrecht, utrecht.filter((p) => p.tam || p.soort === "paraplubestemmingsplan").map((p) => p.id));
    expect(got.vervangen.map((p) => p.soort)).toEqual(["paraplubestemmingsplan", "paraplubestemmingsplan"]);
    expect(got.gelden.map((p) => p.soort)).toEqual(["TAM-omgevingsplan", "bestemmingsplan", "gemeentelijk plan; bestemmingsplan artikel 10"]);
  });

  test("keeps everything without ids", () => {
    expect(replacedByPons(utrecht, []).gelden).toHaveLength(5);
  });
});

describe("ponsBoxes", () => {
  const box = (minX: number) => ({ minX, minY: 0, maxX: minX + 10, maxY: 10 });
  const documents = (...pons: unknown[]) => ({ _embedded: { regelingen: pons.map((p) => ({ _embedded: { pons: p } })) } });

  test("gives the boxes of the areas a pons covers", () => {
    expect(ponsBoxes(fixture("documents-groningen"))).toEqual({ boxes: [[234576.416, 581812.891, 235784.183, 582819.107]], zonderBox: false });
    const pons = ponsBoxes(fixture("documents-utrecht"));
    expect(pons.boxes[0]).toEqual([136155.442, 457514.131, 136331.767, 457656.964]);
    expect(inPonsBox([[136200, 457600]], pons)).toBe("mogelijk");
    expect(inPonsBox([[100000, 400000]], pons)).toBe("nee");
    expect(ponsBoxes(fixture("documents-lelystad")).boxes).toHaveLength(12);
  });

  test("takes the box of the whole pons when its parts have none", () => {
    expect(ponsBoxes(documents({ boundingBox: box(1) }))).toEqual({ boxes: [[1, 0, 11, 10]], zonderBox: false });
    expect(ponsBoxes(undefined)).toEqual({ boxes: [], zonderBox: false });
  });

  test("takes the box of the whole pons when one of its parts has none", () => {
    const pons = { boundingBox: box(0), _embedded: { omvat: [{ boundingBox: box(100) }, {}] } };
    expect(ponsBoxes(documents(pons)).boxes).toEqual([[0, 0, 10, 10]]);
  });

  test("keeps the boxes it has, and says that one is missing", () => {
    const pons = { _embedded: { omvat: [{ boundingBox: box(100) }, {}] } };
    expect(ponsBoxes(documents(pons))).toEqual({ boxes: [[100, 0, 110, 10]], zonderBox: true });
  });

  test.each([{}, { _embedded: { omvat: [{}] } }, { boundingBox: { minX: 1 } }])("a pons without any box is unknown, not absent: %j", (pons) => {
    expect(inPonsBox([[0, 0]], ponsBoxes(documents(pons)))).toBe("onbekend");
  });

  test("any point of the place in a box means possibly", () => {
    const pons = ponsBoxes(documents({ boundingBox: box(0) }, {}));
    expect(inPonsBox([[50, 5], [5, 5]], pons)).toBe("mogelijk");
    expect(inPonsBox([[50, 5]], pons)).toBe("onbekend");
  });
});

describe("the link of a plan whose parts are all typed regels", () => {
  test("is that of the rules, not of the toelichting", () => {
    const link = utrecht.find((p) => p.id === "NL.IMRO.0344.BPSTADSKANTOVTERM-0601")?.link;
    expect(link).toContain("/r_NL.IMRO.0344.BPSTADSKANTOVTERM-0601");
  });
});

describe("the link of a structuurvisie", () => {
  test("is the document itself, not the decision", () => {
    const plan = toPlan({ id: "x", verwijzingNaarVaststellingsbesluit: "https://www.ruimtelijkeplannen.nl/vb.pdf", heeftOnderdelen: [{ type: "document", externeReferenties: ["https://www.ruimtelijkeplannen.nl/d.pdf"] }] });
    expect(plan.link).toBe("https://www.ruimtelijkeplannen.nl/d.pdf");
  });
});
