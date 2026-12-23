import { expect, test } from "bun:test";
import { answer } from "../../../src/sources/rdw/parking-answer.ts";
import type { Area } from "../../../src/sources/rdw/parking-rows.ts";

test("at most 25 unclear areas are listed; the note counts them all", () => {
  const areas: Area[] = Array.from({ length: 30 }, (_, i) => ({
    row: { areaId: `A${i}`, naam: `Plein ${i}`, gebruik: "PARKEREN", capaciteit: null, laadpunten: null, maxHoogteCm: null, lat: null, lon: null, actief: true, einde: null, exploitant: null, ookAls: null },
    start: "",
    klasse: "onduidelijk",
  }));
  const r = answer(areas, { wanted: "garage", mergeFor: "Utrecht", all: false, limit: 50, ookBeeindigd: false });
  expect(r.onduidelijk).toHaveLength(25);
  expect(r.noot).toStartWith("30 areas under general parking");
  expect(r.totaal).toBe(0);
});
