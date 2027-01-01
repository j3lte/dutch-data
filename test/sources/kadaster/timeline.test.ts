import { describe, expect, test } from "bun:test";
import { objectHistory, pandHistory, streetHistory, type ObjectFacts, type Versie } from "../../../src/sources/kadaster/model.ts";
import { isPlaceholderArea, rowOn, timeline } from "../../../src/sources/kadaster/timeline.ts";
import { fixture } from "./fixtures.ts";

const TODAY = "2027-01-01";

const FACTS: ObjectFacts = { status: "Verblijfsobject in gebruik", oppervlakteM2: 50, gebruiksdoelen: ["woonfunctie"], panden: ["p1"], hoofdadres: "n1" };

function version(begin: string, eind: string | null, facts: Partial<ObjectFacts> = {}, more: Partial<Versie<ObjectFacts>> = {}): Versie<ObjectFacts> {
  return { facts: { ...FACTS, ...facts }, begin, eind, versie: 1, document: "d1", geregistreerd: "2013-01-01", inOnderzoek: [], anders: [], ...more };
}

describe("rows", () => {
  test("one row per state, with what changed", () => {
    const h = objectHistory("verblijfsobject", "0344010000144874", fixture("lvc-vbo-gebruik"));
    const { rows, administratief } = timeline(h.versies, TODAY);
    expect(rows.map((r) => [r.vanaf, r.tot, r.nu, r.gewijzigd, r.document])).toEqual([
      ["2010-06-10", "2019-10-15", false, "eerste versie", "SO.10.04.70.82"],
      ["2019-10-15", "2020-01-10", false, "oppervlakteM2, gebruiksdoelen", "HZ_NUM-19-30251"],
      ["2020-01-10", null, true, "oppervlakteM2, gebruiksdoelen", "HZ_WABO-19-30153"],
    ]);
    expect(administratief).toEqual({ aantal: 0, anders: [] });
  });

  test("equal versions that follow each other are one row, with the document of the first", () => {
    const h = streetHistory("0363300000001212", fixture("lvc-opr"));
    const { rows, administratief } = timeline(h.versies, TODAY);
    expect(rows.map((r) => [r.facts.naam, r.vanaf, r.tot, r.gewijzigd, r.document])).toEqual([
      ["Arena boulevard", "1996-06-18", "2020-06-24", "eerste versie", "GV19960618_SB01SB"],
      ["Johan Cruijff Boulevard", "2020-06-24", null, "naam", "GV00006013"],
    ]);
    expect(administratief).toEqual({ aantal: 1, anders: ["document", "woonplaats"] });
  });

  test("two versions that begin on one day come in the order of their number", () => {
    const versies = [version("2010-01-01", null, { oppervlakteM2: 60 }, { versie: 2 }), version("2010-01-01", "2011-01-01", {}, { versie: 1 })];
    expect(timeline(versies, TODAY).rows.map((r) => r.facts.oppervlakteM2)).toEqual([50, 60]);
  });

  test("a gap stays visible", () => {
    const { rows } = timeline([version("2010-01-01", "2011-01-01"), version("2012-01-01", null, {}, { versie: 2 })], TODAY);
    expect(rows.map((r) => [r.vanaf, r.tot, r.gewijzigd])).toEqual([["2010-01-01", "2011-01-01", "eerste versie"], ["2012-01-01", null, "onderbreking"]]);
  });

  test("a version valid for no day is left out, also when it was registered last", () => {
    const versies = [version("2015-01-01", null, {}, { versie: 3 }), version("2015-01-01", "2015-01-01", { status: "x" }, { versie: 2 }), version("2010-01-01", "2015-01-01")];
    const { rows, administratief } = timeline(versies, TODAY);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ vanaf: "2010-01-01", tot: null });
    expect(administratief).toEqual({ aantal: 2, anders: ["zelfde dag"] });
  });

  test("now is the row that counts today, not the last one", () => {
    const { rows } = timeline([version("2010-01-01", "2027-06-01"), version("2027-06-01", null, { oppervlakteM2: 60 })], TODAY);
    expect(rows.map((r) => r.nu)).toEqual([true, false]);
    expect(timeline([version("2027-01-01", null)], TODAY).rows[0]?.nu).toBe(true);
    expect(timeline([version("2010-01-01", "2027-01-01")], TODAY).rows[0]?.nu).toBe(false);
  });

  test("1005-01-01 is no date, and counts as long ago", () => {
    const [row] = timeline([version("1005-01-01", null)], TODAY).rows;
    expect(row).toMatchObject({ vanaf: null, nu: true });
    expect(rowOn(row ? [row] : [], "0999-01-01")).toBe(row);
  });

  test("the step from a placeholder area to a value is the first real value", () => {
    const h = objectHistory("verblijfsobject", "0363010003761571", fixture("lvc-vbo-dam1"));
    expect(timeline(h.versies, TODAY).rows.map((r) => [r.facts.oppervlakteM2, r.gewijzigd])).toEqual([[1, "eerste versie"], [23820, "oppervlakteM2 (eerste echte waarde)"]]);
    const unknown = timeline([version("2010-01-01", "2011-01-01", { oppervlakteM2: null }), version("2011-01-01", null, { oppervlakteM2: 70 })], TODAY);
    expect(unknown.rows[1]?.gewijzigd).toBe("oppervlakteM2 (eerste echte waarde)");
    const toOne = timeline([version("2010-01-01", "2011-01-01"), version("2011-01-01", null, { oppervlakteM2: 1 })], TODAY);
    expect(toOne.rows[1]?.gewijzigd).toBe("oppervlakteM2");
    expect([null, 1, 999999, 2].map(isPlaceholderArea)).toEqual([true, true, true, false]);
  });

  test("a merged row keeps what any of its versions had in research", () => {
    const { rows } = timeline([version("2010-01-01", "2011-01-01", {}, { inOnderzoek: ["status"] }), version("2011-01-01", null, {}, { inOnderzoek: ["oppervlakte", "status"], versie: 2 })], TODAY);
    expect(rows[0]?.inOnderzoek).toEqual(["status", "oppervlakte"]);
    expect(rows[0]?.geregistreerd).toBe("2013-01-01");
  });

  test("a pand: permit, building, demolished", () => {
    const h = pandHistory("0344100000138552", fixture("lvc-pand-gesloopt"));
    expect(timeline(h.versies, TODAY).rows.map((r) => [r.facts.status, r.nu])).toEqual([["Bouwvergunning verleend", false], ["Bouw gestart", false], ["Pand gesloopt", true]]);
  });
});

describe("the state on a day", () => {
  const { rows } = timeline([version("2010-01-01", "2015-01-01"), version("2015-01-01", "2020-01-01", { oppervlakteM2: 60 })], TODAY);

  test.each([
    ["before the first day", "2009-12-31", undefined],
    ["the first day", "2010-01-01", 50],
    ["the last day of a row", "2014-12-31", 50],
    ["the day the next one starts", "2015-01-01", 60],
    ["after the end", "2020-01-01", undefined],
  ] as const)("%s", (_label, day, area) => {
    expect(rowOn(rows, day)?.facts.oppervlakteM2).toBe(area as number);
  });
});
