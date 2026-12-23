import { describe, expect, test } from "bun:test";
import { areasOf, entriesOf } from "../../../src/sources/rdw/parking-rows.ts";
import type { Obj } from "./support.ts";

function rows(areas: Obj[], gebied: Obj[] = []) {
  const joined = { specs: new Map(), gebied: new Map(gebied.map((g) => [`${String(g.areamanagerid)}|${String(g.areaid)}`, g])), beheerders: new Map(), today: "2026-12-21" };
  return areasOf(entriesOf(areas).values(), joined, true).map((a) => [a.row.areaId, a.row.naam, a.row.gebruik, a.klasse]);
}

function usage(areaid: string, usageid: string, areaname?: string): Obj {
  return { areamanagerid: "405", areaid, usageid, ...(areaname === undefined ? {} : { areaname }) };
}

describe("one area with several usages", () => {
  test("one row with every usage and the name that one of them has", () => {
    expect(rows([usage("Z1", "BETAALDP"), usage("Z1", "GPK", "Vredehof")])).toEqual([["Z1", "Vredehof", "BETAALDP, GPK", null]]);
    expect(rows([usage("Z1", "GPK", "Vredehof"), usage("Z1", "GPK")])).toEqual([["Z1", "Vredehof", "GPK", null]]);
  });

  test("registered as a garage and as general parking: a garage, not judged by its name", () => {
    expect(rows([usage("G1", "GARAGEP", "Stadhuis"), usage("G1", "PARKEREN", "Stadhuis")])).toEqual([["G1", "Stadhuis", "GARAGEP, PARKEREN", null]]);
  });
});

describe("names", () => {
  const desc = (areaid: string, areadesc: string): Obj => ({ areamanagerid: "405", areaid, areadesc });

  test.each([
    ["V78100", "V78100", "Marktplein", "Marktplein"],
    ["V78100", "V78100", "", "V78100"],
    ["P1", "P1 - Aula", "Terrein", "Aula"],
    // the id is only the start of the first word
    ["P1", "P10 Zuidoost", "Terrein", "P10 Zuidoost"],
  ])("%s named %j, described as %j → %s", (id, name, areadesc, want) => {
    expect(rows([usage(id, "BETAALDP", name)], [desc(id, areadesc)])[0]?.[1]).toBe(want);
  });
});

