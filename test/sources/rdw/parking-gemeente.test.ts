import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../../src/core/errors.ts";
import { beheerderRows, resolveGemeente } from "../../../src/sources/rdw/parking-gemeente.ts";
import { joinWhere } from "../../../src/sources/rdw/parking.ts";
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
  const e = (manager: string, areaId: string) => ({ manager, areaId, usage: null, name: null, lat: null, lon: null, geoEnd: null });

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
