import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../../src/core/errors.ts";
import { beheerderRows, isGemeente, relatedManagers, resolveGemeente } from "../../../src/sources/rdw/parking-gemeente.ts";
import { inScope, joinWhere, scopeWhere } from "../../../src/sources/rdw/parking-query.ts";
import { fixture } from "./support.ts";

const LIST = beheerderRows(fixture("parking-gebiedsbeheerder.json"));
const TODAY = "20261221";

describe("resolveGemeente", () => {
  test.each([
    ["Utrecht", "344"],
    ["utrecht", "344"],
    ["  UTRECHT ", "344"],
    ["Utrechtse Heuvelrug", "1581"],
    ["s-hertogenbosch", "796"],
    ["'s Hertogenbosch", "796"],
    ["344", "344"],
    ["2449", "2449"],
    ["interparking", "2449"],
    // two periods under one name: the one valid today
    ["Oudstad", "701"],
  ])("%j → %s", (input, id) => {
    expect(resolveGemeente(input, LIST, TODAY).id).toBe(id);
  });

  test("an id listed for two periods is one manager, the current period's name", () => {
    const list = beheerderRows([
      { areamanagerid: "5", areamanagerdesc: "Oud", startdateareamanagerid: "20100101", enddateareamanagerid: "20180101" },
      { areamanagerid: "5", areamanagerdesc: "Nieuw", startdateareamanagerid: "20180102", enddateareamanagerid: "29991231" },
    ]);
    expect(resolveGemeente("5", list, TODAY).naam).toBe("Nieuw");
  });

  test("only ended periods: the one that ended last", () => {
    const list = beheerderRows([
      { areamanagerid: "5", areamanagerdesc: "Stad", startdateareamanagerid: "20100101", enddateareamanagerid: "20150101" },
      { areamanagerid: "6", areamanagerdesc: "Stad", startdateareamanagerid: "20150102", enddateareamanagerid: "20200101" },
    ]);
    expect(resolveGemeente("Stad", list, TODAY).id).toBe("6");
  });

  test.each([["Utrch", "Utrecht"], ["Utrect", "Utrecht"], ["Zzzzzzzzzz", "areamanagerid"], ["", "areamanagerid"], ["999999", "areamanagerid"]])("%j is refused with close names or a general hint", (input, hint) => {
    try {
      resolveGemeente(input, LIST, TODAY);
      throw new Error("expected a refusal");
    } catch (e) {
      expect(e).toBeInstanceOf(ToolInputError);
      expect((e as ToolInputError).hint).toContain(hint);
    }
  });
});

describe("joinWhere", () => {
  const e = (manager: string, areaId: string) => ({ manager, areaId });

  test("one OR group per manager, every pair kept apart", () => {
    expect(joinWhere([e("344", "P1"), e("344", "P2"), e("2449", "P1")])).toBe("(areamanagerid = '344' AND areaid in ('P1','P2')) OR (areamanagerid = '2449' AND areaid in ('P1'))");
  });

  test("a manager with many areas is asked whole", () => {
    const many = Array.from({ length: 101 }, (_, i) => e("363", `A${i}`));
    expect(joinWhere([...many, e("2449", "x")])).toBe("areamanagerid = '363' OR (areamanagerid = '2449' AND areaid in ('x'))");
  });

  test("quotes in an id stay text", () => {
    expect(joinWhere([e("344", "O'K")])).toBe("(areamanagerid = '344' AND areaid in ('O''K'))");
  });
});

describe("scope of a gemeente", () => {
  const list = beheerderRows(
    [
      ["344", "Utrecht"],
      ["1581", "Utrechtse Heuvelrug"],
      ["518", "'s-Gravenhage"],
      ["599", "Rotterdam"],
      ["2449", "Interparking"],
      ["2582", "Rotterdam The Hague Airport"],
      ["2590", "Parkeren Utrecht BV"],
      ["2591", "Utrechtse Parkeer Maatschappij"],
      ["3000", "Provincie Utrecht"],
    ].map(([areamanagerid, areamanagerdesc]) => ({ areamanagerid, areamanagerdesc, startdateareamanagerid: "20100101", enddateareamanagerid: "29991231" })),
  );
  const related = (input: string) => relatedManagers(resolveGemeente(input, list, TODAY), list, TODAY).map((b) => b.id);

  test.each([
    // a company with the name as a whole word; no gemeente, no province, no word that only starts with it
    ["Utrecht", ["2590"]],
    ["Rotterdam", ["2582"]],
    // "The Hague" in the airport's name does not make it The Hague's
    ["'s-Gravenhage", []],
    // no gemeente, so nothing is related
    ["Interparking", []],
  ])("related managers of %s", (input, ids) => {
    expect(related(input)).toEqual(ids);
  });

  test("gemeenten are numbered below 2060", () => {
    expect([isGemeente("2059"), isGemeente("2060")]).toEqual([true, false]);
  });

  test("a gemeente also takes its areaid prefix; another manager does not", () => {
    expect(scopeWhere({ id: "599", managers: ["599", "2582"] })).toBe("(areamanagerid in ('599','2582') OR starts_with(areaid, '599\\_') OR starts_with(areaid, '599-'))");
    expect(scopeWhere({ id: "2449", managers: ["2449"] })).toBe("areamanagerid in ('2449')");
  });

  test("a prefix row under another gemeente is dropped", () => {
    const rows = ["344", "2590", "2448", "363"].map((areamanagerid) => ({ areamanagerid, areaid: "344_X" }));
    expect(inScope(rows, { id: "344", managers: ["344", "2590"] }).map((r) => r.areamanagerid)).toEqual(["344", "2590", "2448"]);
  });

  test("the id must be the whole prefix: Almere (34) does not get the operators' areas of Utrecht (344)", () => {
    const rows = ["34_P1", "34-P2", "344_P3", "34X", "34"].map((areaid) => ({ areamanagerid: "2448", areaid }));
    expect(inScope(rows, { id: "34", managers: ["34"] }).map((r) => r.areaid)).toEqual(["34_P1", "34-P2"]);
  });

  test("an operator asked by itself keeps its areas under any prefix", () => {
    const rows = [{ areamanagerid: "2448", areaid: "344_X" }, { areamanagerid: "2449", areaid: "2448_X" }];
    expect(inScope(rows, { id: "2448", managers: ["2448"] })).toEqual([{ areamanagerid: "2448", areaid: "344_X" }]);
  });
});
