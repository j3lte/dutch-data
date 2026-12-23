import { describe, expect, test } from "bun:test";
import type { Row } from "../../../src/sources/rdw/client.ts";
import { shapeKey, type Point, type Shape } from "../../../src/sources/rdw/parking-geo.ts";
import { locate, type Places } from "../../../src/sources/rdw/parking-locate.ts";
import type { AreaRow, Site } from "../../../src/sources/rdw/parking-rows.ts";

const EMPTY: AreaRow = { areaId: "A", naam: null, gebruik: null, capaciteit: null, laadpunten: null, maxHoogteCm: null, lat: null, lon: null, locatie: null, actief: true, einde: null, exploitant: null, ookAls: null };

function site(areaId: string, gebruik: string): Site {
  return { row: { ...EMPTY, areaId, gebruik }, refs: [{ manager: "1", areaId }] };
}

function places(shapes: string[], entrances: string[] = []): Places {
  const shape = (areaId: string): Shape => ({ areaId, lat: 52, lon: 5, vlak: true, wkt: null });
  return {
    shapes: Object.fromEntries(shapes.map((id) => [shapeKey("1", id), shape(id)])),
    entrances: new Map<string, Point>(entrances.map((id) => [shapeKey("1", id), { lat: 53, lon: 6 }])),
  };
}

const names = (areadesc: string): ReadonlyMap<string, Row> => new Map([["1|Z", { areadesc }]]);
const NO_NAMES: ReadonlyMap<string, Row> = new Map();

describe("locate", () => {
  test("a garage never takes the point of a parent area: that is a zone, not where the garage is", () => {
    const r = locate([site("Z_P1", "GARAGEP"), site("Z_1", "BETAALDP")], places(["Z"]), NO_NAMES, false);
    expect(r.gebieden.map((g) => g.locatie)).toEqual([null, "oudergebied Z"]);
  });

  test("the parent's name follows its id, unless it is that id", () => {
    const at = (name: string) => locate([site("Z_1", "BETAALDP")], places(["Z"]), names(name), false).gebieden[0]?.locatie;
    expect(at("Wiepkingstraat")).toBe("oudergebied Z (Wiepkingstraat)");
    expect(at("Z")).toBe("oudergebied Z");
  });

  test("a garage in its own shape does not bring the sentence on zones", () => {
    expect(locate([site("G", "GARAGEP")], places(["G"]), NO_NAMES, false)).toMatchObject({ gebieden: [{ locatie: "vlak" }], notes: [] });
  });

  test("entrances that did not load: only a zone without a place is known to have none", () => {
    const r = locate([site("G", "GARAGEP"), site("X", "BETAALDP")], { ...places([]), entrances: undefined }, NO_NAMES, false);
    expect(r.notes).toEqual(["1 of 2 listed areas has no current shape in the registry (locatie null)."]);
  });

  test("shapes that did not load: nothing is known of an area without a place", () => {
    const r = locate([site("G", "GARAGEP"), site("H", "GARAGEP"), site("X", "BETAALDP")], { ...places([], ["G"]), shapes: undefined }, NO_NAMES, true);
    expect(r.gebieden.map((g) => [g.locatie, g.vorm])).toEqual([["ingang", null], [null, null], [null, null]]);
    expect(r.notes).toEqual([]);
  });
});
