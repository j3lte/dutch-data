import { describe, expect, test } from "bun:test";
import { matchFunctions, type Concept } from "../../../src/sources/rce/functions.ts";

const c = (id: string, label: string, parent?: string): Concept => ({ id, label, parent: parent ?? null });

const CONCEPTS: Concept[] = [
  c("ipm", "Industrie- en poldermolen"),
  c("molen", "Molen", "ipm"),
  c("koren", "Korenmolen", "ipm"),
  c("molenaar", "Molenaarswoning(M)", "ipm"),
  c("kerkcat", "Kerk en kerkonderdeel"),
  c("kerk", "Kerk", "kerkcat"),
  c("parochie", "Parochiekerk", "kerkcat"),
  c("toren", "Kerktoren", "kerkcat"),
  c("hof", "Kerkhof"),
  c("boer1", "Boerderij (M)"),
  c("boer2", "Boerderij(M1)", "boer1"),
  c("woonboer", "Woonboerderij"),
  c("schuur", "Schuur(M)", "boer1"),
  c("kasteel", "Kasteel, buitenplaats"),
  c("brug", "Brug(C) "),
  c("verkeer", "Verkeersbrug", "brug"),
  c("woon", "Woonhuis(K)"),
  c("school", "Schoolgebouw"),
  c("mix", "Boerderijen, molens en bedrijven"),
  c("pakhuis", "Pakhuis", "mix"),
  c("rel", "Religieuze gebouwen"),
  c("klooster", "Klooster", "rel"),
];

function ids(input: string): string[] | undefined {
  return matchFunctions(input, CONCEPTS)?.ids.toSorted();
}

describe("matchFunctions", () => {
  test.each([
    ["molens", ["koren", "molen", "ipm"]],
    ["Molen", ["koren", "molen", "ipm"]],
    ["korenmolens", ["koren"]],
    ["kerken", ["kerk", "parochie"]],
    ["boerderijen", ["boer1", "boer2", "woonboer"]],
    ["kastelen", ["kasteel"]],
    ["buitenplaatsen", ["kasteel"]],
    ["bruggen", ["brug", "verkeer"]],
    ["woonhuizen", ["woon"]],
    ["schoolgebouwen", ["school"]],
    ["kerk en kerkonderdeel", ["kerk", "kerkcat", "parochie", "toren"]],
    ["religieuze gebouwen", ["klooster", "rel"]],
  ])("%s", (input, expected) => {
    expect(ids(input)).toEqual(expected.toSorted());
  });

  test("names what was counted, without the code suffix, and the category left out", () => {
    const m = matchFunctions("kerken", CONCEPTS);
    expect(m?.labels).toEqual(["Kerk", "Parochiekerk"]);
    expect(m?.notCounted).toEqual(["Kerk en kerkonderdeel"]);
    expect(matchFunctions("boerderij", CONCEPTS)?.labels).toEqual(["Boerderij", "Woonboerderij"]);
  });

  test("a category listing several things is not counted for one of them, unless asked by its whole name", () => {
    expect(matchFunctions("boerderijen", CONCEPTS)?.notCounted).toEqual(["Boerderijen, molens en bedrijven"]);
    expect(ids("Boerderijen, molens en bedrijven")).toEqual(["mix", "pakhuis"]);
  });

  test.each(["ruimtestation", "", "()"])("no match: %p", (input) => {
    expect(matchFunctions(input, CONCEPTS)).toBeUndefined();
  });
});

test("everyday words for a function the register names otherwise", () => {
  const list = [c("s", "Schoolgebouw"), c("l", "Lagere school"), c("g", "Stationsgebouw"), c("sp", "Spoorwegstation"), c("h", "Woonhuis"), c("p", "Pakhuis"), c("r", "Raadhuis")];
  const of = (q: string) => matchFunctions(q, list)?.ids.toSorted();
  expect(of("scholen")).toEqual(["l", "s"]);
  expect(of("stations")).toEqual(["g", "sp"]);
  expect(of("huizen")).toEqual(["h"]);
  expect(of("pakhuizen")).toEqual(["p"]);
  expect(of("stadhuizen")).toEqual(["r"]);
});

test.each<[string, string[]]>([
  ["stallen", ["stal"]],
  ["stal", ["stal"]],
  ["piedestal", ["pied"]],
  ["begraafplaats", ["graf", "kerkhof"]],
  ["begraafplaatsen", ["graf", "kerkhof"]],
  ["bunkers", ["kaz"]],
  ["kolenbunker", ["kolen"]],
  ["windmolens", ["molen", "water"]],
  ["musea", ["museum"]],
])("%s", (input, expected) => {
  const list = [
    c("stal", "Koeienstal"),
    c("pied", "Piëdestal"),
    c("graf", "Begraafplaats(B)"),
    c("kerkhof", "Kloosterbegraafplaats"),
    c("uit", "Uitvaartcentra en begraafplaatsen"),
    c("aula", "Aula", "uit"),
    c("kaz", "Kazemat (B)"),
    c("kolen", "Kolenbunker"),
    c("molen", "Molen"),
    c("water", "Watermolen"),
    c("museum", "Museum"),
  ];
  expect(matchFunctions(input, list)?.ids.toSorted()).toEqual(expected.toSorted());
});
