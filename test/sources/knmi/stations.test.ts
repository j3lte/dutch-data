import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { ToolInputError } from "../../../src/core/errors.ts";
import { parseKnmiCsv, type KnmiCsv } from "../../../src/sources/knmi/csv.ts";
import {
  buildStations,
  fetchStations,
  noCandidateError,
  leftOutNote,
  nearbyStations,
  screenStations,
  pickByCoverage,
  profilePeriod,
  rankStations,
  resolveStations,
  type Station,
} from "../../../src/sources/knmi/stations.ts";
import { runTest, text, world, type Route } from "../../support/effect.ts";
import { pdok } from "../pdok/helpers.ts";
import { fixtureText } from "./helpers.ts";

const stations = buildStations(parseKnmiCsv(fixtureText("all-daily.csv")), "2026-12-21");
const by = (code: number): Station => {
  const s = stations.find((x) => x.code === code);
  if (!s) throw new Error(`no ${code}`);
  return s;
};

describe("buildStations", () => {
  test("De Bilt: active, measures its groups, history merged", () => {
    expect(by(260)).toMatchObject({ code: 260, naam: "De Bilt", actief: true, sinds: 1901, tot: null, provincie: "Utrecht", lat: 52.1, lon: 5.18, hoogteM: 1.9 });
    expect(by(260).meet).toEqual(["temperatuur", "neerslag", "zon", "wind", "luchtdruk", "vocht", "bewolking", "straling", "verdamping"]);
  });
  test("a wind-only station", () => {
    expect(by(225)).toMatchObject({ actief: true, meet: ["wind"] });
  });
  test("a station without sun sensor lacks zon but has straling-free groups", () => {
    expect(by(340).meet).not.toContain("zon");
    expect(by(340).meet).toContain("temperatuur");
  });
  test("closed station: no values, history says so", () => {
    expect(by(210)).toMatchObject({ actief: false, meet: [], tot: 2016, provincie: "Zuid-Holland" });
  });
  test("all rows empty means not active", () => {
    expect(by(209).actief).toBe(false);
  });
  test("offshore has no provincie", () => {
    expect(by(312).provincie).toBeNull();
  });
});

describe("resolveStations", () => {
  test.each([
    ["code string", ["260"], [260]],
    ["code number", [260], [260]],
    ["name", ["De Bilt"], [260]],
    ["folded name", ["de  bilt"], [260]],
    ["unique prefix", ["Schiphol"], [240]],
    ["unique substring", ["Eelde"], [280]],
    ["several, deduplicated", ["260", "De Bilt", 380], [260, 380]],
    ["Vlissingen", ["vlissingen"], [310]],
  ] as const)("%s", (_n, input, codes) => {
    expect(resolveStations(stations, input).stations.map((s) => s.code)).toEqual([...codes]);
  });

  test("a closed station resolves with a note pointing at bij", () => {
    const r = resolveStations(stations, ["Valkenburg"]);
    expect(r.stations.map((s) => s.code)).toEqual([210]);
    expect(r.notes[0]).toContain("210 VALKENBURG VK, Zuid-Holland, closed 2016");
    expect(r.notes[0]).toContain("bij");
  });

  function hint(input: string): string {
    try {
      resolveStations(stations, [input]);
    } catch (e) {
      expect(e).toBeInstanceOf(ToolInputError);
      return `${(e as ToolInputError).message} ${(e as ToolInputError).hint}`;
    }
    throw new Error("did not throw");
  }

  test("ambiguous name lists candidates with provincie", () => {
    const h = hint("Rotterdam");
    expect(h).toContain("ambiguous");
    expect(h).toContain("343 Rotterdam Geulhaven, Zuid-Holland");
    expect(h).toContain("344 Rotterdam Airport, Zuid-Holland");
  });
  test("a typo suggests the near station", () => {
    expect(hint("De Bilr")).toContain("260 De Bilt, Utrecht");
  });
  test("unknown name suggests knmi_stations and bij; an unknown code only knmi_stations, no name guesses", () => {
    expect(hint("Atlantis")).toContain("bij");
    expect(hint("999")).toContain("knmi_stations");
    expect(hint("999")).not.toContain("Did you mean");
  });
});

describe("rankStations / screenStations candidates", () => {
  const maastricht = { lat: 50.85, lon: 5.69 };
  const dp = { van: "2026-12-01", tot: "2026-12-10" };

  test("nearest first with distance in km", () => {
    const r = rankStations(stations, maastricht);
    expect(r[0]?.station.code).toBe(380);
    expect(r[0]?.afstandKm).toBeLessThan(10);
    expect(r[0]?.afstandKm).toBeLessThanOrEqual(r[1]?.afstandKm ?? 0);
  });

  test("at most 3, within 75 km", () => {
    const c = screenStations(stations, maastricht, ["temperatuur"], dp).candidates;
    expect(c.length).toBeLessThanOrEqual(3);
    expect(c[0]?.station.code).toBe(380);
    for (const x of c) expect(x.afstandKm).toBeLessThanOrEqual(75);
  });

  test("an active station lacking a group is skipped", () => {
    // 340 Woensdrecht has no sun; near Woensdrecht ask for zon
    const near340 = { lat: by(340).lat, lon: by(340).lon };
    const c = screenStations(stations, near340, ["zon"], dp).candidates.map((x) => x.station.code);
    expect(c).not.toContain(340);
    expect(c.length).toBeGreaterThan(0);
  });

  test("closed stations are candidates only when they overlapped the period", () => {
    const valkenburg = { lat: by(210).lat, lon: by(210).lon };
    const old = screenStations(stations, valkenburg, ["temperatuur"], { van: "1990-01-01", tot: "1990-12-31" }).candidates.map((x) => x.station.code);
    expect(old).toContain(210);
    const recent = screenStations(stations, valkenburg, ["temperatuur"], { van: "2020-01-01", tot: "2020-12-31" }).candidates.map((x) => x.station.code);
    expect(recent).not.toContain(210);
  });

  test("a station that did not exist yet is skipped", () => {
    const voorschoten = { lat: by(215).lat, lon: by(215).lon };
    const c = screenStations(stations, voorschoten, ["temperatuur"], { van: "1960-01-01", tot: "1960-12-31" }).candidates.map((x) => x.station.code);
    expect(c).not.toContain(215);
  });

  test("nothing qualifies: the error names the nearest stations and what they measure", () => {
    const e = noCandidateError(stations, { lat: by(225).lat, lon: by(225).lon }, "IJmuiden", ["zon"]);
    expect(e.message).toContain("zon");
    expect(e.hint).toContain("225 IJmuiden");
    expect(e.hint).toContain("measures wind");
  });
});

function csvOf(rows: [number, string, number | null][]): KnmiCsv {
  return { stations: [], columns: ["TG", "RH"], hourly: false, rows: rows.map(([stn, datum, tg]) => ({ stn, datum, uur: null, v: [tg, 0] })) };
}

describe("screenStations / leftOutNote", () => {
  const near340 = { lat: by(340).lat, lon: by(340).lon };
  const p = { van: "2025-01-01", tot: "2025-01-31" };
  test("a station lacking a group is reported with why, and the note lists it when nearer than the chosen one", () => {
    const sc = screenStations(stations, near340, ["temperatuur", "zon"], p);
    const lacking = sc.skipped.find((x) => x.station.code === 340);
    expect(lacking?.reason).toBe("measures no zon");
    const chosenKm = sc.candidates[0]?.afstandKm ?? 0;
    expect(leftOutNote(sc.skipped, chosenKm)[0]).toContain("340 ");
    expect(leftOutNote(sc.skipped, chosenKm)[0]).toContain("measures no zon");
    expect(leftOutNote(sc.skipped, 0)).toEqual([]);
  });
  test("history: not yet existing and already closed stations get a data-from / data-until reason", () => {
    const early = screenStations(stations, { lat: by(257).lat, lon: by(257).lon }, ["temperatuur"], { van: "1990-01-01", tot: "1990-12-31" });
    expect(early.skipped.find((x) => x.station.code === 257)?.reason).toBe("data from 2001");
    const late = screenStations(stations, { lat: by(210).lat, lon: by(210).lon }, ["temperatuur"], { van: "2020-01-01", tot: "2020-12-31" });
    expect(late.skipped.find((x) => x.station.code === 210)?.reason).toBe("data until 2016");
  });
});

describe("pickByCoverage", () => {
  const cands = [260, 380, 215].map((code, i) => ({ station: by(code), afstandKm: 10 * (i + 1) }));
  const days = ["2025-01-01", "2025-01-02", "2025-01-03", "2025-01-04"];

  test("most non-null days wins, not the nearest", () => {
    const csv = csvOf([
      ...days.slice(0, 2).map((d): [number, string, number | null] => [260, d, 10]),
      ...days.map((d): [number, string, number | null] => [380, d, 11]),
      [215, days[0] as string, null],
    ]);
    const p = pickByCoverage(cands, csv, "TG", 4);
    expect(p?.chosen.station.code).toBe(380);
    expect(p?.coverage).toEqual([
      { code: 260, naam: "De Bilt", afstandKm: 10, n: 2, dekking: 0.5 },
      { code: 380, naam: "Maastricht Airport", afstandKm: 20, n: 4, dekking: 1 },
      { code: 215, naam: "Voorschoten", afstandKm: 30, n: 0, dekking: 0 },
    ]);
  });

  test("the nearest with at least 90 % of the days beats a complete one further away", () => {
    const month = Array.from({ length: 31 }, (_, i) => `2025-01-${String(i + 1).padStart(2, "0")}`);
    const csv = csvOf([
      ...month.slice(1).map((d): [number, string, number | null] => [260, d, 10]),
      ...month.map((d): [number, string, number | null] => [380, d, 11]),
    ]);
    const p = pickByCoverage(cands, csv, "TG", 31);
    expect(p?.chosen.station.code).toBe(260);
    expect(p?.coverage[0]?.dekking).toBe(0.96);
  });

  test("dekking is 1 only when nothing is missing", () => {
    const csv = csvOf(Array.from({ length: 999 }, (_, i): [number, string, number | null] => [260, String(i), 1]));
    expect(pickByCoverage(cands, csv, "TG", 1000)?.coverage[0]?.dekking).toBe(0.99);
  });

  test("a tie goes to the nearest", () => {
    const csv = csvOf(days.slice(0, 2).flatMap((d): [number, string, number | null][] => [[380, d, 1], [260, d, 2]]));
    expect(pickByCoverage(cands, csv, "TG", 4)?.chosen.station.code).toBe(260);
  });

  test("nobody has data: null", () => {
    expect(pickByCoverage(cands, csvOf([[260, "2025-01-01", null]]), "TG", 4)).toBeNull();
    expect(pickByCoverage(cands, csvOf([[260, "2025-01-01", 5]]), "ZZ", 4)).toBeNull();
  });

  test("dekking never exceeds 1 and zero expected is 0", () => {
    const csv = csvOf([[260, "2025-01-01", 1], [260, "2025-01-02", 1]]);
    expect(pickByCoverage(cands, csv, "TG", 1)?.coverage[0]?.dekking).toBe(1);
    expect(pickByCoverage(cands, csv, "TG", 0)?.coverage[0]?.dekking).toBe(0);
  });
});

const NOW = Date.parse("2026-12-21T12:00:00Z");
const knmi: Route = (u) => (u.hostname === "www.daggegevens.knmi.nl" ? text(fixtureText("all-daily.csv")) : undefined);

describe("fetchStations", () => {
  test("profile window and one request", async () => {
    expect(profilePeriod("2026-12-21")).toEqual({ van: "2026-12-09", tot: "2026-12-19" });
    const s = await runTest(Effect.andThen(TestClock.setTime(NOW), fetchStations()), { route: knmi, clock: "test" });
    expect(s).toHaveLength(51);
    expect(world().calls).toHaveLength(1);
    expect(world().calls[0]?.url).toBe("https://www.daggegevens.knmi.nl/klimatologie/daggegevens?stns=ALL&vars=TG:RH:SQ:FG:PG:UG:NG:Q:EV24&start=20261209&end=20261219");
  });
});

describe("nearbyStations (PDOK locate)", () => {
  test("Dam 1 Amsterdam: candidates nearest first", async () => {
    const n = await runTest(nearbyStations(stations, "Dam 1, Amsterdam", ["temperatuur"], { van: "2026-12-01", tot: "2026-12-10" }), { route: (u, c) => pdok(u, c) });
    expect(n.place.naam).toContain("Dam");
    expect(n.candidates.length).toBeGreaterThan(0);
    expect(n.first).toEqual(n.candidates[0]!);
    expect(n.candidates[0]?.afstandKm).toBeLessThanOrEqual(n.candidates.at(-1)?.afstandKm ?? 0);
  });
});
