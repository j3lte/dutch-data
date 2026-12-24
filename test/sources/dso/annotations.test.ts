/** dso's reduction of a regeltekstannotaties reply: what hits the point. */
import { describe, expect, test } from "bun:test";
import { reduceAnnotations } from "../../../src/sources/dso/annotations.ts";
import { fixture } from "./fixtures.ts";

const eindhoven = reduceAnnotations(fixture("annotations-eindhoven"));

describe("reduceAnnotations", () => {
  test("keeps a rule's own location apart from the location of its activity", () => {
    const rule = eindhoven.regels.find((r) => r.wId === "gm0772_d5974fdf69dd4527b641bc7f0186c94c__art_8.4");
    expect(rule?.eigen).toEqual([]);
    expect(rule?.buiten).toEqual(["ruimtelijke regels tijdelijk deel vervallen"]);
    expect(rule?.activiteit).toEqual([{ naam: "Ambtsgebied Gemeente Eindhoven", heleGebied: true }]);
  });

  test("knows the whole municipality from the ambtsgebied", () => {
    const own = eindhoven.regels.flatMap((r) => r.eigen);
    expect(new Set(own.map((l) => `${l.naam}:${l.heleGebied}`))).toEqual(new Set(["locatie ruimtelijke regels tijdelijk deel nog in werking:false", "Ambtsgebied Gemeente Eindhoven:true"]));
  });

  test("gives the norms with a value at the point", () => {
    expect(reduceAnnotations(fixture("annotations-norms")).normen.map((n) => [n.naam, n.waarde, n.eenheid])).toEqual([
      ["archeologische verstoringsoppervlakte", "100", "vierkante meter"],
      ["archeologische verstoringsdiepte", "30", "centimeter"],
    ]);
  });

  test("drops a norm value that lies elsewhere", () => {
    const got = reduceAnnotations({ geselecteerdeLocatieRefs: ["a"], omgevingsnormen: [{ naam: "n", normwaarden: [{ locatieRefs: ["b"], kwantitatieveWaarde: 1 }] }] });
    expect(got.normen).toEqual([]);
  });

  test("names the gebiedsaanwijzingen at the point", () => {
    expect(eindhoven.aanwijzingen.map((a) => a.naam)).toContain("ruimtelijke regels tijdelijk deel nog in werking");
  });

  test("tells a pons at the point, from no pons, from unknown", () => {
    expect(reduceAnnotations(fixture("annotations-utrecht-pons")).inPons).toBe("ja");
    // the same omgevingsplan at another point: the reply has no `ponsen` at all, as empty lists are left out
    expect(reduceAnnotations(fixture("annotations-utrecht")).inPons).toBe("nee");
    expect(reduceAnnotations({ geselecteerdeLocatieRefs: ["a"], ponsen: [{ locatieRef: "b" }] }).inPons).toBe("nee");
    expect(reduceAnnotations({ geselecteerdeLocatieRefs: ["a"], ponsen: [] }).inPons).toBe("nee");
  });

  test("counts a rule whose regeltekst is not in the reply", () => {
    expect(reduceAnnotations({ regelsVoorIedereen: [{ regeltekstRef: "gone" }] }).zonderTekst).toBe(1);
  });

  test("survives an empty reply", () => {
    expect(reduceAnnotations(undefined)).toEqual({ regels: [], zonderTekst: 0, normen: [], aanwijzingen: [], inPons: "onbekend" });
  });

  test.each([
    ["no reply", undefined],
    ["a reply without rules", { geselecteerdeLocatieRefs: ["a"] }],
    ["an empty rule list", { regelteksten: [] }],
    ["a ponsen that is no list", { regelteksten: [{ identificatie: "t", wId: "a" }], ponsen: {} }],
  ])("%s says nothing about a pons", (_name, json) => {
    expect(reduceAnnotations(json).inPons).toBe("onbekend");
  });

  // made up: the fixtures have no instructieregels or omgevingswaarderegels
  test("reads instructieregels and omgevingswaarderegels as rules", () => {
    const rule = (id: string) => ({ regeltekstRef: id, locatieRefs: ["l"] });
    const got = reduceAnnotations({
      geselecteerdeLocatieRefs: ["l"],
      regelteksten: ["a", "b", "c"].map((wId) => ({ identificatie: wId, wId })),
      regelsVoorIedereen: [rule("a")],
      instructieregels: [rule("b")],
      omgevingswaarderegels: [rule("c")],
    });
    expect(got.regels.map((r) => r.wId)).toEqual(["a", "b", "c"]);
  });

  // made up: the fixtures have no omgevingswaarden and only numeric values
  test("reads omgevingswaarden and values that are words, and which rules a norm belongs to", () => {
    const got = reduceAnnotations({
      geselecteerdeLocatieRefs: ["l"],
      regelteksten: [{ identificatie: "t", wId: "a" }],
      regelsVoorIedereen: [{ regeltekstRef: "t", locatieRefs: ["l"], omgevingsnormRefs: ["n1"] }],
      omgevingswaarderegels: [{ regeltekstRef: "t", locatieRefs: ["l"], omgevingswaardeRefs: ["n2"] }],
      omgevingsnormen: [{ identificatie: "n1", naam: "klasse", normwaarden: [{ locatieRefs: ["l"], kwalitatieveWaarde: "industrie" }, { locatieRefs: ["l"], waardeInRegeltekst: "zie lid 2" }, { locatieRefs: ["l"] }] }],
      omgevingswaarden: [{ identificatie: "n2", naam: "geluid", normwaarden: [{ locatieRefs: ["l"], kwantitatieveWaarde: 0 }] }],
    });
    expect(got.normen.map((n) => [n.naam, n.waarde, n.regels])).toEqual([
      ["klasse", "industrie", ["a"]],
      ["klasse", "zie lid 2", ["a"]],
      ["klasse", "zie de regeltekst", ["a"]],
      ["geluid", "0", ["a"]],
    ]);
  });

  test("keeps two locations of one name apart when only one is the whole area", () => {
    const got = reduceAnnotations({
      geselecteerdeLocatieRefs: ["groot", "klein"],
      locaties: [
        { identificatie: "groot", noemer: "plangebied", locatieType: "Ambtsgebied" },
        { identificatie: "klein", noemer: "plangebied" },
      ],
      regelteksten: [{ identificatie: "t", wId: "a" }],
      regelsVoorIedereen: [{ regeltekstRef: "t", locatieRefs: ["groot", "klein"] }],
    });
    expect(got.regels[0]?.eigen).toEqual([{ naam: "plangebied", heleGebied: true }, { naam: "plangebied", heleGebied: false }]);
  });

  test("takes the regelingsgebied as the whole area", () => {
    const got = reduceAnnotations({
      geselecteerdeLocatieRefs: ["g"],
      locaties: [{ identificatie: "g", noemer: "gebied", locatieType: "Gebiedengroep" }],
      regelingsgebieden: [{ locatieRef: "g" }],
      regelteksten: [{ identificatie: "t", wId: "a" }],
      regelsVoorIedereen: [{ regeltekstRef: "t", locatieRefs: ["g"] }],
    });
    expect(got.regels[0]?.eigen).toEqual([{ naam: "gebied", heleGebied: true }]);
  });

  test("leaves out an aanwijzing that lies elsewhere", () => {
    const aanwijzing = (naam: string, ref: string) => ({ naam, type: { waarde: "functie" }, locatieRefs: [ref] });
    const got = reduceAnnotations({ geselecteerdeLocatieRefs: ["a"], gebiedsaanwijzingen: [aanwijzing("hier", "a"), aanwijzing("daar", "b")] });
    expect(got.aanwijzingen).toEqual([{ naam: "hier", soort: "functie" }]);
  });

  test("keeps the qualifications of the activities that hit the point", () => {
    const activity = (waarde: string, ref: string) => ({ activiteitregelkwalificatie: { waarde }, locatieRefs: [ref] });
    const got = reduceAnnotations({
      geselecteerdeLocatieRefs: ["a"],
      regelteksten: [{ identificatie: "t", wId: "w" }],
      regelsVoorIedereen: [{ regeltekstRef: "t", locatieRefs: ["a"], activiteitLocatieaanduidingen: [activity("vergunningplicht", "a"), activity("anders geduid", "a"), activity("verbod", "b"), activity("vergunningplicht", "a")] }],
    });
    expect(got.regels[0]?.kwalificaties).toEqual(["vergunningplicht"]);
  });

  test("names every rule of a norm", () => {
    const got = reduceAnnotations({
      geselecteerdeLocatieRefs: ["l"],
      regelteksten: ["a", "b"].map((wId) => ({ identificatie: wId, wId })),
      regelsVoorIedereen: ["a", "b"].map((id) => ({ regeltekstRef: id, locatieRefs: ["l"], omgevingsnormRefs: ["n"] })),
      omgevingsnormen: [{ identificatie: "n", naam: "hoogte", normwaarden: [{ locatieRefs: ["l"], kwantitatieveWaarde: 3 }] }],
    });
    expect(got.normen[0]?.regels).toEqual(["a", "b"]);
  });
});
