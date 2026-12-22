import { describe, expect, test } from "bun:test";
import { isJoint, matchLists } from "../../../src/sources/kiesraad/parties.ts";

const LISTS = [
  "D66",
  "PVV (Partij voor de Vrijheid)",
  "VVD",
  "GROENLINKS / Partij van de Arbeid (PvdA)",
  "Partij van de Arbeid (P.v.d.A.)",
  "PvdA/GL/D66/SP",
  "Forum voor Democratie",
  "BBB",
  "Nieuw Sociaal Contract (NSC)",
  "Staatkundig Gereformeerde Partij (SGP)",
  "ChristenUnie-SGP",
  "SP (Socialistische Partij)",
  "Partij voor de Dieren",
  "Waterbelang Midden-Limburg",
  "Socialistische Waterschapsvereniging",
];

describe("matchLists", () => {
  test.each([
    ["VVD", ["VVD"]],
    ["vvd", ["VVD"]],
    ["PvdA", ["Partij van de Arbeid (P.v.d.A.)", "GROENLINKS / Partij van de Arbeid (PvdA)", "PvdA/GL/D66/SP"]],
    ["Partij van de Arbeid", ["Partij van de Arbeid (P.v.d.A.)", "GROENLINKS / Partij van de Arbeid (PvdA)", "PvdA/GL/D66/SP"]],
    ["GL", ["GROENLINKS / Partij van de Arbeid (PvdA)", "PvdA/GL/D66/SP"]],
    ["PVV", ["PVV (Partij voor de Vrijheid)"]],
    ["Partij voor de Vrijheid", ["PVV (Partij voor de Vrijheid)"]],
    ["FvD", ["Forum voor Democratie"]],
    ["NSC", ["Nieuw Sociaal Contract (NSC)"]],
    ["SGP", ["Staatkundig Gereformeerde Partij (SGP)", "ChristenUnie-SGP"]],
    ["CU", ["ChristenUnie-SGP"]],
    ["SP", ["SP (Socialistische Partij)", "PvdA/GL/D66/SP"]],
    ["PvdD", ["Partij voor de Dieren"]],
    ["Democraten 66", ["D66", "PvdA/GL/D66/SP"]],
    ["Limburg", []],
    ["CDA", []],
  ])("%s", (query, expected) => {
    expect(matchLists(query, LISTS)).toEqual(expected);
  });

  test("a full list name wins the first place", () => {
    expect(matchLists("GROENLINKS / Partij van de Arbeid (PvdA)", LISTS)[0]).toBe("GROENLINKS / Partij van de Arbeid (PvdA)");
  });
});

test("isJoint", () => {
  expect(isJoint("GROENLINKS / Partij van de Arbeid (PvdA)")).toBe(true);
  expect(isJoint("ChristenUnie-SGP")).toBe(true);
  expect(isJoint("CU_SGP")).toBe(true);
  expect(isJoint("Partij van de Arbeid (P.v.d.A.)")).toBe(false);
  expect(isJoint("Waterbelang Midden-Limburg")).toBe(false);
});
