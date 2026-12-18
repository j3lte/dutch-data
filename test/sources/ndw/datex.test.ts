import { describe, expect, test } from "bun:test";
import { situations } from "../../../src/sources/ndw/datex.ts";
import { fixtureXml } from "./helpers.ts";

const all = situations(fixtureXml("actueel_beeld.xml"));
function byId(id: string) {
  const s = all.find((x) => x.id === id);
  if (!s) throw new Error(`no ${id}`);
  return s;
}

describe("situations", () => {
  test("one Situation per sit:situation, records merged", () => {
    expect(all.map((s) => s.id)).toEqual(["NLRWS_0005608079", "NLRWS_0005607949", "NDW06_7fd789df-1879-48b2-aac8-c219452f2cb2", "RWS01_SM889667_D2_WWA", "RWS10_OBS0000003540", "RWS01_SM1194384_D2_WWA"]);
  });

  test("a jam: delay in seconds, queue in metres, AlertC primary and secondary, start, posList is lat lon", () => {
    expect(byId("NLRWS_0005608079")).toMatchObject({
      soort: "file",
      details: ["stationaryTraffic"],
      start: "2026-12-18T14:46:27.036151Z",
      eind: null,
      zeker: true,
      vertragingS: 1498,
      fileLengteM: 9300,
      alertc: { primair: 9398, secundair: 9390, richting: "positive", tabel: "6.14" },
      lat: 51.951992,
      lon: 5.764511,
    });
  });

  test("roadworks with three records is one Situation of soort werk, details of every record", () => {
    const s = byId("RWS01_SM889667_D2_WWA");
    expect(s.soort).toBe("werk");
    expect(s.oorzaak).toBe("roadMaintenance");
    expect(s.details).toEqual(["speedRestrictionInOperation", "laneClosures", "lanesDeviated"]);
    expect(s.types).toEqual(["SpeedManagement", "RoadOrCarriagewayOrLaneManagement", "RoadOrCarriagewayOrLaneManagement"]);
    expect(s.oorzaakTekst).toBeNull();
    expect(s.alertc).toMatchObject({ primair: 8327, secundair: 8321, tabel: "6.13" });
  });

  test("an accident: point coordinates, primary only", () => {
    expect(byId("NDW06_7fd789df-1879-48b2-aac8-c219452f2cb2")).toMatchObject({ soort: "ongeval", lat: 52.350002, lon: 4.965752, alertc: { primair: 7000, secundair: null } });
  });

  test("an AlertC method 2 point, probable, with an end time", () => {
    expect(byId("RWS01_SM1194384_D2_WWA")).toMatchObject({ soort: "werk", zeker: false, eind: "2027-03-23T22:59:00Z", alertc: { primair: 7205, secundair: null } });
  });

  test("a hard shoulder in use is overig with its detail", () => {
    expect(byId("RWS10_OBS0000003540")).toMatchObject({ soort: "overig", details: ["hardShoulderRunningInOperation"] });
  });

  test("an empty feed has no situations", () => {
    expect(situations("<mc:messageContainer></mc:messageContainer>")).toEqual([]);
  });
});
