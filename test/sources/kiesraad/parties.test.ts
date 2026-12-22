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

const JOINT_PVDA = ["GROENLINKS / Partij van de Arbeid (PvdA)", "PvdA/GL/D66/SP"];

describe("matchLists", () => {
  test.each([
    ["VVD", ["VVD"]],
    ["vvd", ["VVD"]],
    ["PvdA", ["Partij van de Arbeid (P.v.d.A.)", ...JOINT_PVDA]],
    ["Partij van de Arbeid", ["Partij van de Arbeid (P.v.d.A.)", ...JOINT_PVDA]],
    ["GL", JOINT_PVDA],
    ["GroenLinks-PvdA", JOINT_PVDA],
    ["GL-PvdA", JOINT_PVDA],
    ["GL/PvdA", JOINT_PVDA],
    ["PvdA/GL", JOINT_PVDA],
    ["GroenLinks en Partij van de Arbeid", JOINT_PVDA],
    ["GROENLINKS / Partij van de Arbeid (PvdA)", JOINT_PVDA],
    ["PVV", ["PVV (Partij voor de Vrijheid)"]],
    ["Partij voor de Vrijheid", ["PVV (Partij voor de Vrijheid)"]],
    ["FvD", ["Forum voor Democratie"]],
    ["NSC", ["Nieuw Sociaal Contract (NSC)"]],
    ["SGP", ["Staatkundig Gereformeerde Partij (SGP)", "ChristenUnie-SGP"]],
    ["CU", ["ChristenUnie-SGP"]],
    ["CU/SGP", ["ChristenUnie-SGP"]],
    ["SP", ["SP (Socialistische Partij)", "PvdA/GL/D66/SP"]],
    ["PvdD", ["Partij voor de Dieren"]],
    ["Democraten 66", ["D66", "PvdA/GL/D66/SP"]],
    ["Limburg", []],
    ["CDA", []],
  ])("%s", (query, expected) => {
    expect(matchLists(query, LISTS)).toEqual(expected);
  });

  // names as the exports write them
  const LOCAL = [
    "PvdA-GroenLinks",
    "GroenLinks-PvdA",
    "GROENLINKS-PvdA-Progressief Schiedam",
    "PRO21 (D66, GroenLinks-PvdA)",
    "Progressief Woerden (PvdA/GroenLinks)",
    "GroenLinks & PvdA",
    "PvdA | GroenLinks",
    "PvdA en GroenLinks",
    "GroenLinksaf",
    "Pro'98 (Pro Barneveld, PvdA, D66)",
    "CDA-ChristenUnie",
    "Gemeentebelangen-VVD",
    "Dorpspartij Mierlo (DPM)",
    "LP (Lokale partijen)",
    "LP (Libertaire Partij)",
  ];

  test.each([
    ["GroenLinks-PvdA", ["GroenLinks-PvdA", "GroenLinks & PvdA", "PvdA-GroenLinks", "GROENLINKS-PvdA-Progressief Schiedam", "Progressief Woerden (PvdA/GroenLinks)", "PvdA | GroenLinks", "PvdA en GroenLinks", "PRO21 (D66, GroenLinks-PvdA)"]],
    ["CDA", ["CDA-ChristenUnie"]],
    ["D66", ["PRO21 (D66, GroenLinks-PvdA)", "Pro'98 (Pro Barneveld, PvdA, D66)"]],
    ["VVD", []],
    ["Gemeentebelangen-VVD", ["Gemeentebelangen-VVD"]],
    ["Progressief Woerden", ["Progressief Woerden (PvdA/GroenLinks)"]],
    ["Progressief Woerden (PvdA/GroenLinks)", ["Progressief Woerden (PvdA/GroenLinks)"]],
    ["DPM", ["Dorpspartij Mierlo (DPM)"]],
    ["LP", ["LP (Libertaire Partij)"]],
    ["LP (Lokale partijen)", ["LP (Lokale partijen)"]],
    ["GroenLinksaf", ["GroenLinksaf"]],
  ])("local %s", (query, expected) => {
    expect(matchLists(query, LOCAL)).toEqual(expected);
  });

  test("the pre-war Socialistische Partij is not the SP", () => {
    const names = ["Socialistische Partij", "SDAP"];
    expect(matchLists("SP", names, 1922)).toEqual([]);
    expect(matchLists("Socialistische Partij", names, 1922)).toEqual(["Socialistische Partij"]);
    expect(matchLists("SP", names, 2011)).toEqual(["Socialistische Partij"]);
  });

  test("an exact list name goes first", () => {
    expect(matchLists("GROENLINKS / Partij van de Arbeid (PvdA)", LISTS)[0]).toBe("GROENLINKS / Partij van de Arbeid (PvdA)");
  });
});

test.each([
  "GROENLINKS / Partij van de Arbeid (PvdA)",
  "ChristenUnie-SGP",
  "CU_SGP",
  "SGP_GPV_RPF",
  "PvdA-GroenLinks",
  "Pro'98 (Pro Barneveld, PvdA, D66)",
  "CPN/GNP/PPR/PSP",
  "Piratenpartij - De Groenen",
])("joint: %s", (name) => {
  expect(isJoint(name)).toBe(true);
});

test.each([
  "Partij van de Arbeid (P.v.d.A.)",
  "Waterbelang Midden-Limburg",
  "Ouderen Appèl - Hart voor Water",
  "CDA - Europese Volkspartij",
  "P.v.d.A./Europese Sociaaldemocraten",
  "Democraten 66 (D66) - ALDE",
  "BVNL / Groep Van Haga",
  "Anti-Revolutionaire Partij",
  "Volkspartij voor Vrijheid en Democratie (VVD)",
  "GroenLinksaf",
  "Gemeentebelangen-VVD",
])("one list: %s", (name) => {
  expect(isJoint(name)).toBe(false);
});
