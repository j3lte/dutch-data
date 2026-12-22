import { describe, expect, test } from "bun:test";
import { resolveElection } from "../../../src/sources/kiesraad/elections.ts";
import { listNotes } from "../../../src/sources/kiesraad/shape.ts";
import { isJoint, isLocal, matchLists, partyNames } from "../../../src/sources/kiesraad/parties.ts";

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
    ["GroenLinks-PvdA", ["GroenLinks-PvdA", "GroenLinks & PvdA", "PvdA-GroenLinks", "PvdA | GroenLinks", "PvdA en GroenLinks", "GROENLINKS-PvdA-Progressief Schiedam", "Progressief Woerden (PvdA/GroenLinks)", "PRO21 (D66, GroenLinks-PvdA)"]],
    ["CDA", ["CDA-ChristenUnie"]],
    ["D66", ["PRO21 (D66, GroenLinks-PvdA)", "Pro'98 (Pro Barneveld, PvdA, D66)"]],
    ["VVD", ["Gemeentebelangen-VVD"]],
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
  "CDA West Betuwe",
])("one list: %s", (name) => {
  expect(isJoint(name)).toBe(false);
});

// one party among local names, as the exports write them: the list counts for it
test.each([
  ["PvdA", "Hart voor Rooi / Partij van de Arbeid"],
  ["PvdA", "PGA/PvdA"],
  ["PvdA", "P.G.A./P.v.d.A."],
  ["PvdA", "FWM-PvdA"],
  ["PvdA", "Elburg Beleid / PvdA"],
  ["VVD", "Gemeentebelangen-VVD"],
  ["VVD", "Wij zijn Geldrop-Mierlo | VVD"],
  ["GroenLinks", "Progressief Westerveld D66 GROENLINKS"],
  ["D66", "P.v.d.A. D66 GROENLINKS Samen Verder Beesel"],
  ["GroenLinks", "DUS! GROENLINKS en D66"],
  ["CDA", "CDA West Betuwe"],
  ["D66", "D66 Montferland"],
  ["BBB", "BBB Peel en Maas"],
  ["SGP", "Christelijk Sociaal Den Haag - SGP"],
  ["SP", "GL/SP/D66"],
  ["CPN", "CPN (De Visser)"],
  ["PSP", "PSP'92 Gelderland"],
  ["LPF", "Lijst Pim Fortuyn Breda (LPF)"],
  ["50PLUS", "Partij Welzijn Maasgouw-50PLUS"],
  ["Trots", "TROTS op Nederland voor échte Democratie"],
])("%s is in %s", (query, name) => {
  expect(matchLists(query, [name], 2022)).toEqual([name]);
});

test.each([
  ["KVP", "Rooms Katholieke Volks Partij"],
  ["VVD", "Vrij van VVD"],
  ["VVD", "ex-VVD"],
  ["VVD", "Lijst Jansen (ex VVD)"],
  ["PvdA", "Gemeentebelangen voorheen PvdA"],
  ["PvdA", "Fractie voorheen Partij van de Arbeid"],
  ["CDA", "Los van het CDA"],
  ["GroenLinks", "GroenLinksaf"],
  ["SP", "Nationaal-Socialistische Partij"],
  ["SP", "Revolutionair-Socialistische Partij"],
  ["SP", "Onafhankelijk Socialistische Partij"],
  ["LP", "LP (Lokale partijen)"],
  ["LPF", "LPF (Lokale Politieke Federatie)"],
  ["AOV", "Almelose Ouderen Verbond (A.O.V.)"],
  ["DENK", "Eerst denk dan doe"],
  ["D66", "D66OMMEN"],
])("%s is not in %s", (query, name) => {
  expect(matchLists(query, [name], 2022)).not.toContain(name);
});

test("a party's own list goes before the lists with a local name", () => {
  expect(matchLists("VVD", ["Gemeentebelangen-VVD", "VVD/D66", "VVD (Volkspartij voor Vrijheid en Democratie)"])).toEqual([
    "VVD (Volkspartij voor Vrijheid en Democratie)",
    "Gemeentebelangen-VVD",
    "VVD/D66",
  ]);
});

test("local names and the parties of a joint list", () => {
  expect([isLocal("PGA/PvdA"), isLocal("CDA West Betuwe"), isLocal("PvdA/GL"), isLocal("Democraten 66 (D66) - ALDE"), isLocal("Dorpspartij")]).toEqual([true, true, false, false, false]);
  expect(partyNames("GL/P.v.d.A./Progressief Rhenen")).toEqual(["GroenLinks", "PvdA"]);
});

test("the note says what a counted list is", () => {
  const election = resolveElection("GR2022").election;
  const names = ["PvdA/GL", "PGA/PvdA", "FWM-PvdA", "D66 Montferland", "CDA West Betuwe"];
  expect(listNotes(election, names, { national: false, asked: true })).toEqual([
    'Gezamenlijke lijst van (joint list of) "PvdA/GL" (GroenLinks + PvdA): one list, counted whole; its votes are not split between the parties.',
    'Lijst van een partij samen met of onder een lokale naam (one party with or under a local name): "PGA/PvdA" (PvdA), "D66 Montferland" (D66), "CDA West Betuwe" (CDA) and 1 more. The whole list is counted.',
  ]);
  expect(listNotes(election, names, { national: false })).toHaveLength(1);
});

// full names, abbreviations and numbered lists of the old exports
test.each([
  ["CPN", "Communistische Partij Holland", 1922],
  ["CHU", "CHU 1", 1918],
  ["CHU", "CHU 2", 1922],
  ["Vrijheidsbond", "Vrijheidsbond 3", 1922],
  ["PPR", "Politieke Partij Radikalen (PPR)", 1982],
  ["RPF", "Reformatorische Politieke Federatie (RPF)", 1982],
  ["GPV", "Gereformeerd Politiek Verbond (GPV)", 1982],
  ["SDAP", "Sociaal-Democratische Arbeiderspartij", 1939],
  ["LN", "Leefbaar Nederland", 2002],
  ["Leefbaar Nederland", "LN", 2003],
  ["CD", "Centrumdemocraten", 1994],
  ["Centrumdemocraten", "CD", 1989],
  ["VDB", "Vrijzinnig-Democratische Bond (VDB)", 1935],
  ["VDB", "Vrijzinnig-Democratische Bond", 1939],
  ["BP", "Boeren Partij", 1970],
  ["Boerenpartij", "BP", 1971],
  ["KNP", "Katholieke Nationale Partij", 1952],
  ["NSB", "Nationaal-Socialistische Beweging (NSB)", 1935],
  ["NSB", "Nationaal-Socialistische Beweging", 1939],
  ["CP", "Centrumpartij", 1984],
  ["CDU", "Christen-Democratische Unie", 1935],
  ["HGSP", "Hervormd Gereformeerde Staatspartij", 1935],
  ["LSP", "Liberale Staatspartij", 1931],
  ["PvdV", "Partij van de Vrijheid", 1946],
  ["RKPN", "Rooms Katholieke Partij Nederland", 1974],
  ["RSP", "Revolutionair-Socialistische Partij", 1929],
])("%s is %s", (query, name, year) => {
  expect(matchLists(query, [name, "D66"], year)).toEqual([name]);
  expect(isLocal(name)).toBe(false);
});

test.each([
  ["BBB", "BBB-NDB", 2006],
  ["BBB", "BBB-NDB", undefined],
  ["BBB", "BBB Peel en Maas", 2006],
])("%s is not %s (%p)", (query, name, year) => {
  expect(matchLists(query, [name], year)).toEqual([]);
});

test("a numbered list asked in full is that one alone", () => {
  expect(matchLists("CHU 2", ["CHU 1", "CHU 2"], 1922)).toEqual(["CHU 2"]);
  expect(matchLists("Bond van Vrije Liberalen", ["Bond van Vrije Liberalen 1", "Bond van Vrije Liberalen 2"], 1918)).toHaveLength(2);
});
