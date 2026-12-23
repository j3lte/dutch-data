import { describe, expect, test } from "bun:test";
import { answer, type Selection } from "../../../src/sources/rdw/parking-answer.ts";
import type { Area, AreaRow } from "../../../src/sources/rdw/parking-rows.ts";

const GARAGE: Selection = { wanted: "garage", mergeFor: "Utrecht", all: false, limit: 50, ookBeeindigd: false, zoek: undefined };

function area(row: Partial<AreaRow>, o: Partial<Omit<Area, "row">> = {}): Area {
  return {
    row: { areaId: "A", naam: null, gebruik: "PARKEREN", capaciteit: null, laadpunten: null, maxHoogteCm: null, lat: null, lon: null, locatie: null, actief: true, einde: null, exploitant: null, ookAls: null, ...row },
    ref: { manager: "344", areaId: row.areaId ?? "A" },
    start: "",
    klasse: "garage",
    ...o,
  };
}

test("at most 25 unclear areas are listed; the note counts them all", () => {
  const areas = Array.from({ length: 30 }, (_, i) => area({ areaId: `A${i}`, naam: `Plein ${i}` }, { klasse: "onduidelijk" }));
  const r = answer(areas, GARAGE);
  expect(r.onduidelijk).toHaveLength(25);
  expect(r.notes[0]).toStartWith("30 areas under general parking");
  expect(r.totaal).toBe(0);
});

describe("the registration that is kept of a merged site", () => {
  const kept = (...areas: Area[]) => answer(areas, GARAGE).sites.map((s) => [s.row.areaId, s.row.ookAls]);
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

