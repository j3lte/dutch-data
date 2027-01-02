import { describe, expect, test } from "bun:test";
import { candidateDays, changesOn, classify } from "../../../src/sources/kadaster/changes.ts";
import { objectHistory, objectsInPand, type ObjectHit } from "../../../src/sources/kadaster/model.ts";
import { timeline, type Row } from "../../../src/sources/kadaster/timeline.ts";
import type { ObjectFacts } from "../../../src/sources/kadaster/model.ts";
import { json, runDriven, world } from "../../support/effect.ts";
import { fixture } from "./fixtures.ts";

const TODAY = "2027-01-01";
const OLD = "0344010000063882";
const USE = "Verblijfsobject in gebruik";
const PLANNED = "Verblijfsobject gevormd";
const GONE = "Verblijfsobject ingetrokken";
const DAY = "2020-07-10";

function pandOn(name: string): ObjectHit[] {
  return objectsInPand(fixture(name)).objecten;
}

const splitAfter = pandOn("pand-split");
/** The day before the split: the new homes exist as planned, the old one is in use. */
const splitBefore: ObjectHit[] = splitAfter.map((o) => ({
  ...o,
  begin: o.id === OLD ? "2010-06-10" : "2019-02-04",
  versie: 1,
  facts: { ...o.facts, status: o.id === OLD ? USE : PLANNED },
}));

/** `splitBefore` as the API would say it. */
function splitBeforeRaw() {
  return (fixture("pand-split") as any)._embedded.verblijfsobjecten.map((item: any) => {
    const old = item.verblijfsobject.identificatie === OLD;
    const voorkomen = { versie: 1, beginGeldigheid: old ? "2010-06-10" : "2019-02-04" };
    return { ...item, verblijfsobject: { ...item.verblijfsobject, status: old ? USE : PLANNED, voorkomen } };
  });
}

/** An invented object: `[status, area]` before and after; before null means it was not in the building. */
type State = [string, number | null];
function invented(states: Record<string, [State | null, State]>, over: Record<string, Partial<ObjectHit>> = {}) {
  const hit = (id: string, [status, oppervlakteM2]: State, begin: string, versie: number): ObjectHit => ({
    id,
    soort: "verblijfsobject",
    facts: { status, oppervlakteM2, gebruiksdoelen: ["woonfunctie"], panden: ["p"], hoofdadres: "" },
    begin,
    eind: null,
    versie,
    document: "doc",
    adres: null,
  });
  const after: ObjectHit[] = [];
  const before: ObjectHit[] = [];
  for (const [id, [was, is]] of Object.entries(states)) {
    after.push({ ...hit(id, is, DAY, was ? 2 : 1), ...over[id] });
    if (was) before.push(hit(id, was, "2010-01-01", 1));
  }
  return classify("me", DAY, "p", after, before);
}

const soort = (got: ReturnType<typeof classify>) => (got.entry ? [got.entry.soort, got.entry.zeker] : null);

describe("the measured cases", () => {
  test("one home becomes five: a split, certain", () => {
    const { entry } = classify(OLD, DAY, "0344100000041519", splitAfter, splitBefore);
    expect(entry).toMatchObject({ datum: DAY, soort: "splitsing", zeker: true, document: "PV_BAG_2020_0165", pand: "0344100000041519" });
    expect(entry?.objecten).toHaveLength(6);
    expect(entry?.objecten[0]).toEqual({ identificatie: OLD, adres: "3512HJ 28", was: USE, wasM2: 308, werd: GONE, werdM2: 308, gebruiksdoelen: "woonfunctie" });
    expect(entry?.objecten[1]).toMatchObject({ was: PLANNED, werd: USE, werdM2: 62 });
    expect(entry?.meer).toBeUndefined();
  });

  test("200 to 93 m2 with two others in the same document: unclear", () => {
    const got = classify("0344010000144874", "2019-10-15", "0344100000077012", pandOn("pand-2019-10-15"), pandOn("pand-2019-10-14"));
    expect(soort(got)).toEqual(["onduidelijk", false]);
    expect(got.entry?.objecten.map((o) => [o.identificatie, o.wasM2, o.werdM2])).toEqual([
      ["0344010000195047", null, 137],
      ["0344010000144874", 200, 93],
      ["0344010000067447", 41, 132],
    ]);
  });
});

describe("the rules", () => {
  test.each([
    ["one ended, two started and one grown: no split", { me: [[USE, 100], [GONE, 100]], a: [null, [USE, 30]], b: [null, [USE, 30]], c: [[USE, 40], [USE, 80]] }, ["onduidelijk", false]],
    ["one shrunk a little beside a much larger new one: nothing", { me: [[USE, 100], [USE, 90]], a: [null, [USE, 80]] }, null],
    ["shrunk beside a new one that is not measured by its status", { me: [[USE, 100], [USE, 60]], a: [null, ["Verblijfsobject in gebruik (niet ingemeten)", 40]] }, ["onduidelijk", false]],
    ["shrunk far beside two that are not measured", { me: [[USE, 100], [USE, 30]], a: [null, ["Verblijfsobject in gebruik (niet ingemeten)", 40]], b: [null, ["Verblijfsobject in gebruik (niet ingemeten)", 40]] }, ["onduidelijk", false]],
    ["shrunk beside a new one of 1 m2", { me: [[USE, 100], [USE, 60]], a: [null, [USE, 1]] }, ["onduidelijk", false]],
    ["shrunk beside a new one without an area", { me: [[USE, 100], [USE, 60]], a: [null, [USE, null]] }, ["onduidelijk", false]],
    ["shrunk a little beside a large new one and an unmeasured one", { me: [[USE, 100], [USE, 90]], a: [null, [USE, 80]], b: [null, [USE, 1]] }, ["onduidelijk", false]],
    ["one ended, two started", { me: [[USE, 100], [GONE, 100]], a: [null, [USE, 50]], b: [null, [USE, 50]] }, ["splitsing", true]],
    ["one shrunk, a new one of about the lost area", { me: [[USE, 100], [USE, 60]], a: [null, [USE, 40]] }, ["splitsing", true]],
    ["one shrunk, a new one of twice the lost area", { me: [[USE, 100], [USE, 60]], a: [null, [USE, 80]] }, ["onduidelijk", false]],
    ["two ended, one started", { me: [[USE, 50], [GONE, 50]], a: [[USE, 50], [GONE, 50]], b: [null, [USE, 100]] }, ["samenvoeging", true]],
    ["one ended, one grown", { me: [[USE, 50], [USE, 100]], a: [[USE, 50], [GONE, 50]] }, ["samenvoeging", true]],
    ["one ended, one started", { me: [[USE, 50], [GONE, 50]], a: [[PLANNED, 55], [USE, 55]] }, ["vervanging", true]],
    ["something ended in another mix", { me: [[USE, 50], [GONE, 50]], a: [[USE, 50], [GONE, 50]], b: [null, [USE, 30]], c: [null, [USE, 30]] }, ["onduidelijk", false]],
    ["shrunk with a gain of three times the loss", { me: [[USE, 100], [USE, 90]], a: [[USE, 10], [USE, 40]] }, ["onduidelijk", false]],
    ["shrunk with a gain of more than three times the loss", { me: [[USE, 100], [USE, 90]], a: [[USE, 10], [USE, 41]] }, null],
    ["only started (a new building)", { me: [null, [USE, 50]], a: [null, [USE, 50]] }, null],
    ["only ended", { me: [[USE, 50], [GONE, 50]], a: [[USE, 50], [GONE, 50]] }, null],
    ["only shrunk", { me: [[USE, 50], [USE, 40]], a: [[USE, 50], [USE, 40]] }, null],
    ["only grown (a re-measurement)", { me: [[USE, 50], [USE, 55]], a: [[USE, 50], [USE, 55]] }, null],
    ["an area out of `niet ingemeten` is no change", { me: [["Verblijfsobject in gebruik (niet ingemeten)", 100], [USE, 60]], a: [null, [USE, 40]] }, null],
    ["a placeholder area is no change", { me: [[USE, 1], [USE, 60]], a: [[USE, 999999], [USE, 40]] }, null],
    ["a mistaken object is left out", { me: [[USE, 50], [GONE, 50]], a: [null, [USE, 50]], b: [[USE, 5], ["Verblijfsobject ten onrechte opgevoerd", 5]] }, ["vervanging", true]],
    ["an object never built is left out", { me: [[USE, 50], [GONE, 50]], a: [null, [USE, 50]], b: [[PLANNED, 5], ["Niet gerealiseerd verblijfsobject", 5]] }, ["vervanging", true]],
  ] as const)("%s", (_label, states, want) => {
    expect(soort(invented(states as any))).toEqual(want as any);
  });

  test("an object that came from another pand is neither started nor planned", () => {
    expect(invented({ me: [[USE, 50], [GONE, 50]], a: [null, [USE, 50]] }, { a: { versie: 4 } }).entry).toBeNull();
  });

  test("another document only: never certain", () => {
    const got = invented({ me: [[USE, 50], [GONE, 50]], a: [null, [USE, 50]] }, { a: { document: "other" } });
    expect(soort(got)).toEqual(["vervanging", false]);
  });

  test("objects with another document stay out when the own document gives a kind, which is then not certain", () => {
    const got = invented({ me: [[USE, 50], [GONE, 50]], a: [null, [USE, 50]], b: [null, [USE, 20]] }, { b: { document: "other" } });
    expect(soort(got)).toEqual(["vervanging", false]);
    expect(got.entry?.objecten.map((o) => o.identificatie)).toEqual(["me", "a"]);
    expect(got.ernaast).toEqual(["b"]);
  });

  test.each([
    ["a split", { me: [[USE, 100], [GONE, 100]], a: [null, [USE, 40]], b: [null, [USE, 60]] }, "b", ["splitsing", false]],
    ["a merger", { me: [[USE, 50], [GONE, 50]], b: [[USE, 50], [GONE, 50]], a: [null, [USE, 100]] }, "b", ["samenvoeging", false]],
  ] as const)("%s under two documents goes before what is unclear under the own one", (_label, states, other, want) => {
    const got = invented(states as any, { [other]: { document: "other" } });
    expect(soort(got)).toEqual(want as any);
    expect(got.entry?.objecten.map((o) => o.identificatie).sort()).toEqual(["a", "b", "me"]);
    expect(got.ernaast).toEqual([]);
  });

  test("unclear in both readings: the one of the own document, and the others beside it", () => {
    const got = invented({ me: [[USE, 100], [GONE, 100]], a: [null, [USE, 10]], b: [null, [USE, 500]] }, { b: { document: "other" } });
    expect(soort(got)).toEqual(["onduidelijk", false]);
    expect(got.entry?.objecten.map((o) => o.identificatie)).toEqual(["me", "a"]);
    expect(got.ernaast).toEqual(["b"]);
  });

  test("an unmeasured object under another document does not make a clear kind of an unclear one", () => {
    const got = invented({ me: [[USE, 50], [GONE, 50]], a: [null, [USE, 200]], c: [null, [USE, 1]] }, { c: { document: "other" } });
    expect(soort(got)).toEqual(["onduidelijk", false]);
    expect(got.entry?.objecten.map((o) => o.identificatie)).toEqual(["me", "a"]);
    expect(got.ernaast).toEqual(["c"]);
  });

  test("no kind under the own document and an unclear one under both: that one", () => {
    const got = invented({ me: [[USE, 50], [GONE, 50]], a: [[USE, 50], [GONE, 50]], b: [null, [USE, 30]], c: [null, [USE, 30]] }, { b: { document: "other" }, c: { document: "other" } });
    expect(soort(got)).toEqual(["onduidelijk", false]);
    expect(got.entry?.objecten).toHaveLength(4);
  });

  test("a version that did not begin that day is not touched", () => {
    const got = invented({ me: [[USE, 50], [GONE, 50]], a: [null, [USE, 50]] }, { a: { begin: "2019-01-01" } });
    expect(got).toMatchObject({ entry: null, reden: "alleen" });
  });

  test("the planned homes of a withdrawn object, at most five", () => {
    const states: Record<string, [State | null, State]> = { me: [[USE, 50], [GONE, 50]] };
    for (let i = 1; i <= 7; i++) states[`g${i}`] = [null, [PLANNED, 20]];
    expect(invented(states)).toMatchObject({ entry: null, reden: "geen", gepland: ["g1", "g2", "g3", "g4", "g5"] });
  });

  test("at most 20 rows, ended ones first", () => {
    const states: Record<string, [State | null, State]> = {};
    for (let i = 1; i <= 25; i++) states[`n${i}`] = [null, [USE, 20]];
    states.me = [[USE, 500], [GONE, 500]];
    const { entry } = invented(states);
    expect(entry?.objecten).toHaveLength(20);
    expect(entry?.objecten[0]?.identificatie).toBe("me");
    expect(entry?.meer).toBe(6);
  });
});

function row(vanaf: string | null, facts: Partial<ObjectFacts> = {}, geregistreerd = "2013-01-01"): Row<ObjectFacts> {
  return { vanaf, tot: null, nu: false, gewijzigd: "", document: "d", geregistreerd, inOnderzoek: [], facts: { status: USE, oppervlakteM2: 50, gebruiksdoelen: [], panden: ["p"], hoofdadres: "", ...facts } };
}

const days = (rows: Row<ObjectFacts>[]) => candidateDays(rows, TODAY).dagen.map((d) => [d.dag, d.reden]);

describe("the areas of every kind", () => {
  const NOT_MEASURED = "Verblijfsobject in gebruik (niet ingemeten)";
  test.each([
    ["a split whose new objects are less than half", { me: [[USE, 100], [GONE, 100]], a: [null, [USE, 20]], b: [null, [USE, 20]] }, ["onduidelijk", false]],
    ["a split whose new objects are more than one and a half", { me: [[USE, 100], [GONE, 100]], a: [null, [USE, 80]], b: [null, [USE, 80]] }, ["onduidelijk", false]],
    ["a split of exactly half", { me: [[USE, 100], [GONE, 100]], a: [null, [USE, 25]], b: [null, [USE, 25]] }, ["splitsing", true]],
    ["a split with an unmeasured new object", { me: [[USE, 100], [GONE, 100]], a: [null, [USE, 1]], b: [null, [USE, 20]] }, ["splitsing", false]],
    ["a split with a new object that is not measured by its status", { me: [[USE, 100], [GONE, 100]], a: [null, [NOT_MEASURED, 10]], b: [null, [USE, 20]] }, ["splitsing", false]],
    ["a split of an unmeasured object", { me: [[USE, 1], [GONE, 1]], a: [null, [USE, 50]], b: [null, [USE, 50]] }, ["splitsing", false]],
    ["a merger that does not add up", { me: [[USE, 50], [GONE, 50]], a: [[USE, 50], [GONE, 50]], b: [null, [USE, 300]] }, ["onduidelijk", false]],
    ["a merger of an unmeasured object", { me: [[USE, 50], [GONE, 50]], a: [[USE, 999999], [GONE, 999999]], b: [null, [USE, 300]] }, ["samenvoeging", false]],
    ["a grown object that gained little", { me: [[USE, 50], [USE, 60]], a: [[USE, 50], [GONE, 50]] }, ["onduidelijk", false]],
    ["a replacement of another size", { me: [[USE, 50], [GONE, 50]], a: [null, [USE, 200]] }, ["onduidelijk", false]],
    ["a replacement that is not measured", { me: [[USE, 50], [GONE, 50]], a: [null, [USE, 1]] }, ["vervanging", false]],
    ["a shrunk object beside an unmeasured new one", { me: [[USE, 100], [USE, 60]], a: [null, [USE, 40]], b: [null, [USE, 1]] }, ["onduidelijk", false]],
    ["a shrunk object with a new one of less than half the loss", { me: [[USE, 100], [USE, 60]], a: [null, [USE, 19]] }, ["onduidelijk", false]],
    ["ended and shrunk beside two new ones", { me: [[USE, 50], [GONE, 50]], a: [[USE, 100], [USE, 60]], b: [null, [USE, 45]], c: [null, [USE, 45]] }, ["onduidelijk", false]],
    ["two ended and one shrunk beside one new one", { me: [[USE, 50], [GONE, 50]], a: [[USE, 50], [GONE, 50]], b: [[USE, 100], [USE, 60]], c: [null, [USE, 140]] }, ["onduidelijk", false]],
  ] as const)("%s", (_label, states, want) => {
    expect(soort(invented(states as any))).toEqual(want as any);
  });

  test("an unchanged version of a neighbour under the same document does not hide a split under another", () => {
    const got = invented({ me: [[USE, 100], [USE, 50]], n: [[USE, 40], [USE, 40]], a: [null, [USE, 50]] }, { a: { document: "other" } });
    expect(soort(got)).toEqual(["splitsing", false]);
    expect(got.entry?.objecten.map((o) => o.identificatie)).toEqual(["a", "me"]);
  });

  test("two end under one document and one starts under another: all are read, not certain", () => {
    const got = invented({ me: [[USE, 50], [GONE, 50]], a: [[USE, 50], [GONE, 50]], b: [null, [USE, 100]] }, { b: { document: "other" } });
    expect(soort(got)).toEqual(["samenvoeging", false]);
    expect(got.entry?.objecten.map((o) => o.identificatie)).toEqual(["me", "a", "b"]);
  });

  test("two new ones under the object's own document and the ended one under another: all are read", () => {
    const got = invented({ me: [null, [USE, 50]], a: [null, [USE, 50]], old: [[USE, 100], [GONE, 100]] }, { old: { document: "other" } });
    expect(soort(got)).toEqual(["splitsing", false]);
    expect(got.entry?.objecten).toHaveLength(3);
  });

  test("an unchanged object under another document does not take the certainty", () => {
    expect(soort(invented({ me: [[USE, 100], [GONE, 100]], a: [null, [USE, 50]], b: [null, [USE, 50]], n: [[USE, 40], [USE, 40]] }, { n: { document: "other" } }))).toEqual(["splitsing", true]);
  });

  test("an object that is not in the lists", () => {
    const got = invented({ a: [null, [USE, 50]], b: [null, [USE, 50]] });
    expect(got).toEqual({ entry: null, reden: "ontbreekt", gepland: [], ernaast: [] });
  });
});

describe("candidate days", () => {
  test("the measured objects", () => {
    const rows = (name: string) => timeline(objectHistory("verblijfsobject", "x", fixture(name)).versies, TODAY).rows;
    expect(candidateDays(rows("lvc-vbo-gebruik"), TODAY)).toEqual({ dagen: [{ dag: "2020-01-10", panden: ["0344100000077012"], reden: "oppervlakte" }, { dag: "2019-10-15", panden: ["0344100000077012"], reden: "oppervlakte" }], meer: 0 });
    expect(candidateDays(rows("lvc-vbo-split"), TODAY).dagen).toEqual([{ dag: DAY, panden: ["0344100000041519"], reden: "ingetrokken" }]);
    // the area of 1 m2 was no area, so its end is no change
    expect(candidateDays(rows("lvc-vbo-dam1"), TODAY).dagen).toEqual([]);
  });

  test("withdrawn before taken into use before area, then the newest; two days, the rest counted", () => {
    const got = candidateDays([row("2014-01-01", { status: PLANNED }), row("2015-01-01"), row("2016-01-01", { oppervlakteM2: 60 }), row("2017-01-01", { status: GONE })], TODAY);
    expect(got.dagen.map((d) => [d.dag, d.reden])).toEqual([["2017-01-01", "ingetrokken"], ["2015-01-01", "in gebruik genomen"]]);
    expect(got.meer).toBe(1);
  });

  test("a first row counts as new use only when it was registered from 2012 on", () => {
    expect(days([row("2012-03-01")])).toEqual([["2012-03-01", "in gebruik genomen"]]);
    expect(days([row("2009-03-01", {}, "2010-11-01")])).toEqual([]);
  });

  test("no day: a placeholder area, out of niet ingemeten, a mistake, no pand, the future", () => {
    expect(days([row("2010-01-01", { oppervlakteM2: 999999 }, ""), row("2015-01-01")])).toEqual([]);
    expect(days([row("2010-01-01", { status: "Verblijfsobject in gebruik (niet ingemeten)" }, ""), row("2015-01-01", { oppervlakteM2: 60 })])).toEqual([]);
    expect(days([row("2010-01-01", {}, ""), row("2015-01-01", { status: "Verblijfsobject ten onrechte opgevoerd" })])).toEqual([]);
    expect(days([row("2010-01-01", { panden: [] }, ""), row("2015-01-01", { status: "Plaats ingetrokken", panden: [] }), row("2028-01-01", { oppervlakteM2: 60 })])).toEqual([]);
    expect(days([row(null, {}, "2013-01-01")])).toEqual([]);
  });

  test("a withdrawn row without a pand takes the pand it was in", () => {
    expect(candidateDays([row("2010-01-01", {}, ""), row("2015-01-01", { status: GONE, panden: [] })], TODAY).dagen).toEqual([{ dag: "2015-01-01", panden: ["p"], reden: "ingetrokken" }]);
  });
});

test("the panden of the row and of the one before it, at most three and the rest counted", () => {
  const two = candidateDays([row("2010-01-01", { panden: ["p1", "p2"] }, ""), row("2015-01-01", { panden: ["p3"], oppervlakteM2: 60 })], TODAY).dagen;
  expect(two).toEqual([{ dag: "2015-01-01", panden: ["p3", "p1", "p2"], reden: "oppervlakte" }]);
  const five = candidateDays([row("2010-01-01", { panden: ["p1", "p2"] }, ""), row("2015-01-01", { panden: ["p2", "p3", "p4", "p5"], oppervlakteM2: 60 })], TODAY).dagen;
  expect(five).toEqual([{ dag: "2015-01-01", panden: ["p2", "p3", "p4"], meer: 2, reden: "oppervlakte" }]);
});

describe("the lists of a day", () => {
  const day = { dag: "2019-10-15", panden: ["0344100000077012"], reden: "oppervlakte" as const };
  const run = (route: (geldigOp: string) => unknown) => runDriven(changesOn("0344010000144874", day), { env: { KADASTER_BAG_API_KEY: "fake-key-0123456789" }, route: (u) => json(route(u.searchParams.get("geldigOp") ?? "")) });

  test("the day and the day before", async () => {
    const got = await run((d) => fixture(`pand-${d}`));
    expect(got).toMatchObject({ dag: "2019-10-15", pand: "0344100000077012", entry: { soort: "onduidelijk" } });
    expect(world().calls).toHaveLength(2);
  });

  test("nothing else began that day: the day before is not asked", async () => {
    const own = (fixture("pand-2019-10-15") as any)._embedded.verblijfsobjecten.filter((o: any) => o.verblijfsobject.identificatie === "0344010000144874");
    const got = await run(() => ({ _embedded: { verblijfsobjecten: own } }));
    expect(got).toMatchObject({ entry: null, reden: "alleen" });
    expect(world().calls).toHaveLength(1);
  });

  test("the object is not in the list: said so, and the day before is not asked", async () => {
    const got = await run(() => fixture("leeg"));
    expect(got).toMatchObject({ entry: null, reden: "ontbreekt" });
    expect(world().calls).toHaveLength(1);
  });

  test("two panden: the lists are merged by id", async () => {
    const two = { ...day, panden: ["0344100000077012", "0344100000000002"] };
    const got = await runDriven(changesOn("0344010000144874", two), {
      env: { KADASTER_BAG_API_KEY: "fake-key-0123456789" },
      route: (u) => json(fixture(`pand-${u.searchParams.get("geldigOp")}`)),
    });
    expect(got.entry?.pand).toBe("0344100000077012, 0344100000000002");
    expect(got.entry?.objecten).toHaveLength(3);
    expect(world().calls).toHaveLength(4);
  });

  test("one list of two that is cut gives no classification", async () => {
    const two = { ...day, panden: ["0344100000077012", "0344100000000002"] };
    const got = await runDriven(changesOn("0344010000144874", two), {
      env: { KADASTER_BAG_API_KEY: "fake-key-0123456789" },
      route: (u) => json({ ...fixture("pand-2019-10-15"), ...(u.searchParams.get("pandIdentificatie") === "0344100000000002" ? { _links: { next: { href: "u" } } } : {}) }),
    });
    expect(got).toMatchObject({ entry: null, reden: "onvolledig" });
  });

  test("with panden that were not read, nothing is certain", async () => {
    const day = { dag: "2020-07-10", panden: ["0344100000041519"], reden: "ingetrokken" as const };
    const got = await runDriven(changesOn(OLD, { ...day, meer: 1 }), { env: { KADASTER_BAG_API_KEY: "fake-key-0123456789" }, route: (u) => json(u.searchParams.get("geldigOp") === "2020-07-10" ? fixture("pand-split") : { _embedded: { verblijfsobjecten: splitBeforeRaw() } }) });
    expect(got.entry).toMatchObject({ soort: "splitsing", zeker: false });
  });

  test.each(["2019-10-15", "2019-10-14"])("a list that is not complete on %s gives no classification", async (cut) => {
    const got = await run((d) => ({ ...fixture(`pand-${d}`), ...(d === cut ? { _links: { next: { href: "u" } } } : {}) }));
    expect(got).toMatchObject({ entry: null, reden: "onvolledig" });
  });
});
