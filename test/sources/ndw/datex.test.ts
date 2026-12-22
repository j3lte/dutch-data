import { describe, expect, test } from "bun:test";
import { position, situations } from "../../../src/sources/ndw/datex.ts";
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

/** Two situations as the live feed writes them (2026-12-18 17:00): a Pijlwagen with a comment, N3 roadworks with cause other. */
const LIVE = `<mc:payload><sit:situation id="MOS01_1"><sit:situationRecord xsi:type="sit:VehicleObstruction" id="MOS01_1_1"><sit:probabilityOfOccurrence>certain</sit:probabilityOfOccurrence><sit:generalPublicComment><sit:comment><com:values><com:value lang="nl">Pijlwagen</com:value></com:values></sit:comment><sit:commentType>other</sit:commentType></sit:generalPublicComment><sit:vehicleObstructionType>other</sit:vehicleObstructionType><sit:mobility><sit:mobilityType>stationary</sit:mobilityType></sit:mobility></sit:situationRecord></sit:situation><sit:situation id="RWS02_2"><sit:situationRecord xsi:type="sit:RoadOrCarriagewayOrLaneManagement" id="RWS02_2_1"><sit:cause><sit:causeDescription><com:values><com:value lang="nl">Wegwerkzaamheden</com:value></com:values></sit:causeDescription><sit:causeType>other</sit:causeType></sit:cause><sit:roadOrCarriagewayOrLaneManagementType>laneClosures</sit:roadOrCarriagewayOrLaneManagementType></sit:situationRecord></sit:situation></mc:payload>`;

describe("situations: live shapes", () => {
  const [pijl, n3] = situations(LIVE);

  test("the public comment is kept; mobilityType, commentType and 'other' are no details", () => {
    expect(pijl).toMatchObject({ soort: "overig", opmerking: "Pijlwagen", details: [] });
  });

  test("roadworks with cause other but 'Wegwerkzaamheden' as its description are werk", () => {
    expect(n3).toMatchObject({ soort: "werk", oorzaakTekst: "Wegwerkzaamheden", details: ["laneClosures"] });
  });
});

describe("situations: planned feed", () => {
  const planned = situations(fixtureXml("planned.xml"));
  const by = (id: string) => planned.find((s) => s.id === id);

  test("a public event is soort evenement; beheerder is the source name", () => {
    expect(by("AND01_5B905C1FA21D4159826903D420FE7760")).toMatchObject({ soort: "evenement", beheerder: "Gemeente Breda", start: "2027-05-24T16:00:00Z", eind: "2027-05-27T19:00:00Z" });
  });

  test("opmerking skips internal notes for the public warning", () => {
    expect(by("AND01_5B905C1FA21D4159826903D420FE7760")?.opmerking).toBe("Avondvierdaagse Breda-Noord.");
  });

  test("maintenance works are werk, with the AlertC point", () => {
    expect(by("AND01_49A3782C759A4D9295C2CF0DB6C3AF4A")).toMatchObject({ soort: "werk", alertc: { primair: 31536 } });
  });
});

describe("position", () => {
  test("an empty first posList gives no position, not the next list's", () => {
    expect(position("<loc:posList></loc:posList><loc:posList>51.5 5.5</loc:posList>")).toEqual({ lat: null, lon: null });
    expect(position("<loc:posList>51.5 5.5 51.6 5.6</loc:posList>")).toEqual({ lat: 51.5, lon: 5.5 });
    expect(position("<x/>")).toEqual({ lat: null, lon: null });
  });
});

function rec(type: string, extra = "", cause = ""): string {
  const c = cause ? `<sit:cause><sit:causeType>${cause}</sit:causeType></sit:cause>` : "";
  return `<sit:situationRecord xsi:type="sit:${type}" id="r">${c}${extra}</sit:situationRecord>`;
}

function one(...records: string[]) {
  const [s] = situations(`<mc:payload><sit:situation id="X">${records.join("")}</sit:situation></mc:payload>`);
  if (!s) throw new Error("no situation");
  return s;
}

const STILL = "<sit:abnormalTrafficType>stationaryTraffic</sit:abnormalTrafficType>";
const WORKS = rec("MaintenanceWorks", "", "roadMaintenance");

describe("AbnormalTraffic is a file only with a delay or queue, or without roadworks", () => {
  test("inside roadworks without either it stays werk, with the traffic in wat", () => {
    expect(one(WORKS, rec("AbnormalTraffic", STILL, "roadMaintenance"))).toMatchObject({ soort: "werk", details: ["stationaryTraffic"] });
  });

  test("an abnormal traffic type 'other' is still visible", () => {
    expect(one(WORKS, rec("AbnormalTraffic")).details).toEqual(["AbnormalTraffic"]);
  });

  test("a delay or a queue inside roadworks is a file", () => {
    expect(one(WORKS, rec("AbnormalTraffic", "<sit:delayTimeValue>300</sit:delayTimeValue>")).soort).toBe("file");
    expect(one(WORKS, rec("AbnormalTraffic", "<sit:queueLength>2000</sit:queueLength>")).soort).toBe("file");
  });

  test("a delay of 0 is no delay", () => {
    expect(one(WORKS, rec("AbnormalTraffic", "<sit:delayTimeValue>0</sit:delayTimeValue>")).soort).toBe("werk");
  });

  test("without roadworks it is a file, also next to an accident; with roadworks and no delay the accident wins", () => {
    expect(one(rec("AbnormalTraffic", STILL)).soort).toBe("file");
    expect(one(rec("Accident"), rec("AbnormalTraffic", STILL)).soort).toBe("file");
    expect(one(WORKS, rec("Accident"), rec("AbnormalTraffic", STILL)).soort).toBe("ongeval");
  });
});

describe("a fresh jam inside roadworks", () => {
  const PUB = "<com:publicationTime>2026-12-18T15:39:00Z</com:publicationTime>";
  function jam(start: string): string {
    return rec("AbnormalTraffic", `<com:overallStartTime>${start}</com:overallStartTime>${STILL}`, "roadMaintenance");
  }
  function soort(pub: string, start: string) {
    return situations(`<mc:payload>${pub}<sit:situation id="X">${WORKS}${jam(start)}</sit:situation></mc:payload>`)[0]?.soort;
  }

  test.each([
    ["under 24 hours before publication: a file", "2026-12-18T14:46:27.036151Z", "file"],
    ["23:59 before: a file", "2026-12-17T15:40:00Z", "file"],
    ["24 hours before: the works' own traffic record", "2026-12-17T15:39:00Z", "werk"],
    ["weeks before", "2026-11-18T15:39:00Z", "werk"],
  ])("%s", (_n, start, want) => {
    expect(soort(PUB, start)).toBe(want as "file");
  });

  test("the record's own start counts, not the works'", () => {
    const works = rec("MaintenanceWorks", "<com:overallStartTime>2026-12-18T14:00:00Z</com:overallStartTime>", "roadMaintenance");
    const xml = `<mc:payload>${PUB}<sit:situation id="X">${works}${jam("2026-11-18T15:39:00Z")}</sit:situation></mc:payload>`;
    expect(situations(xml)[0]?.soort).toBe("werk");
  });

  test("a feed without publicationTime decides on delay and queue alone", () => {
    expect(soort("", "2026-12-18T14:46:27Z")).toBe("werk");
  });
});
