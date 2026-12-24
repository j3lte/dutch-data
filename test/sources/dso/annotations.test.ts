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
    // the same omgevingsplan at another point: the reply has no `ponsen` at all
    expect(reduceAnnotations(fixture("annotations-utrecht")).inPons).toBe("onbekend");
    expect(reduceAnnotations({ geselecteerdeLocatieRefs: ["a"], ponsen: [{ locatieRef: "b" }] }).inPons).toBe("nee");
    expect(reduceAnnotations({ geselecteerdeLocatieRefs: ["a"], ponsen: [] }).inPons).toBe("nee");
  });

  test("counts a rule whose regeltekst is not in the reply", () => {
    expect(reduceAnnotations({ regelsVoorIedereen: [{ regeltekstRef: "gone" }] }).zonderTekst).toBe(1);
  });

  test("survives an empty reply", () => {
    expect(reduceAnnotations(undefined)).toEqual({ regels: [], zonderTekst: 0, normen: [], aanwijzingen: [], inPons: "onbekend" });
  });
});
