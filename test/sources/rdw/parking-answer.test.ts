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

describe("zoek", () => {
  const found = (zoek: string, areas: Area[], o: Partial<Selection> = {}) => answer(areas, { ...GARAGE, mergeFor: undefined, ...o, zoek });
  const ids = (zoek: string, areas: Area[]) => found(zoek, areas).sites.map((s) => s.row.areaId);

  test("an id written exactly does not bring in one that differs in its marks; without that, marks are ignored", () => {
    const areas = [area({ areaId: "BDR_A1" }), area({ areaId: "BDR-A1" })];
    expect(ids("bdr-a1", areas)).toEqual(["BDR-A1"]);
    expect(ids("BDRA1", areas)).toHaveLength(2);
  });

  test("an id is matched in full, a name in part", () => {
    expect(ids("1", [area({ areaId: "1" }), area({ areaId: "11" }), area({ areaId: "X", naam: "Zone 1" })])).toEqual(["1", "X"]);
  });

  test("what is left out, unclear and merged is counted over the hits only", () => {
    const areas = [
      area({ areaId: "A1", naam: "Garage Noord", capaciteit: 5 }),
      area({ areaId: "A2", naam: "Garage Noord", capaciteit: 5 }),
      area({ areaId: "B1", naam: "Garage Zuid" }),
      area({ areaId: "B2", naam: "Garage Zuid" }),
      area({ areaId: "T1", naam: "Terrein Noord" }, { klasse: "terrein" }),
      area({ areaId: "T2", naam: "Terrein Zuid" }, { klasse: "terrein" }),
      area({ areaId: "O2", naam: "Plein Zuid" }, { klasse: "onduidelijk" }),
    ];
    const r = found("noord", areas, { mergeFor: "Utrecht" });
    expect(r.totaal).toBe(1);
    expect(r.notes[0]).toBe("Left out: 1 lot (PARKEREN areas that are no garage); soort alle lists them.");
    expect(r.notes[1]).toStartWith("1 double registration of a site was merged");
    expect(r.leeg).toBeUndefined();
  });

  test("soort alle without a hit does not point to itself", () => {
    expect(found("x", [area({}, { klasse: null })], { wanted: undefined, all: true }).notes[0]).toBe('No area here matches zoek "x": without zoek there is 1.');
  });
});

test("an ended lot is no ended garage", () => {
  const ended = { actief: false, einde: "2020-01-01" };
  expect(answer([area(ended), area(ended, { klasse: "terrein" })], GARAGE).leeg).toEqual({ beeindigd: 1 });
});

test("only unclear areas: not empty for garage, empty for parkride", () => {
  const areas = [area({ naam: "Plein" }, { klasse: "onduidelijk" })];
  expect(answer(areas, GARAGE).leeg).toBeUndefined();
  expect(answer(areas, { ...GARAGE, wanted: "parkride" }).leeg).toEqual({ beeindigd: 0 });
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

