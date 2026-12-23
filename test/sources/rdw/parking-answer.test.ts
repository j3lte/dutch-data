import { describe, expect, test } from "bun:test";
import { answer, type Selection } from "../../../src/sources/rdw/parking-answer.ts";
import type { Area, AreaRow } from "../../../src/sources/rdw/parking-rows.ts";

const GARAGE: Selection = { wanted: "garage", mergeFor: "Utrecht", all: false, limit: 50, ookBeeindigd: false, onlyInList: [] };

function area(row: Partial<AreaRow>, o: Partial<Omit<Area, "row">> = {}): Area {
  return {
    row: { areaId: "A", naam: null, gebruik: "PARKEREN", capaciteit: null, laadpunten: null, maxHoogteCm: null, lat: null, lon: null, actief: true, einde: null, exploitant: null, ookAls: null, ...row },
    start: "",
    klasse: "garage",
    ...o,
  };
}

test("at most 25 unclear areas are listed; the note counts them all", () => {
  const areas = Array.from({ length: 30 }, (_, i) => area({ areaId: `A${i}`, naam: `Plein ${i}` }, { klasse: "onduidelijk" }));
  const r = answer(areas, GARAGE);
  expect(r.onduidelijk).toHaveLength(25);
  expect(r.noot).toStartWith("30 areas under general parking");
  expect(r.totaal).toBe(0);
});

describe("the registration that is kept of a merged site", () => {
  const kept = (...areas: Area[]) => answer(areas, GARAGE).gebieden.map((g) => [g.areaId, g.ookAls]);
  const meent = (areaId: string, capaciteit: number | null, start: string) => area({ areaId, naam: "Garage Meent", capaciteit }, { start });

  test("a capacity goes before a newer start; other capacities are named", () => {
    expect(kept(meent("NEW", null, "20250101"), meent("OLD", 300, "20100101"))).toEqual([["OLD", "NEW"]]);
    expect(kept(meent("OLD", 300, "20100101"), meent("NEW", 280, "20250101"))).toEqual([["NEW", "OLD (300)"]]);
  });

  test("same start: the lowest id, whatever the order of the rows", () => {
    expect(kept(meent("B", 300, "20100101"), meent("A", 300, "20100101"))).toEqual([["A", "B"]]);
  });

  test("the same areaid under another manager is named with that manager", () => {
    const a = area({ areaId: "363_ANTA", naam: "Garage Anta", capaciteit: 600, exploitant: "Q-Park" }, { start: "20250101" });
    const b = area({ areaId: "363_ANTA", naam: "Garage Anta", capaciteit: 688, exploitant: "APCOA Parking" });
    expect(kept(a, b)).toEqual([["363_ANTA", "363_ANTA (APCOA Parking, 688)"]]);
  });
});

test("garages only on the garage list: at most ten names, then a count", () => {
  const names = Array.from({ length: 12 }, (_, i) => `Garage ${i}`);
  expect(answer([], { ...GARAGE, onlyInList: names }).noot).toBe(
    `RDW's garage list also names ${names.slice(0, 10).join("; ")} and 2 more: not in the registry under that name (closed or renamed).`,
  );
});
