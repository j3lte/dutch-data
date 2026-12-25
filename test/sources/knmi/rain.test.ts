import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { ToolInputError } from "../../../src/core/errors.ts";
import { rainUrl } from "../../../src/sources/knmi/client.ts";
import { parseKnmiCsv } from "../../../src/sources/knmi/csv.ts";
import { chooseGauge, rainRequests } from "../../../src/sources/knmi/rain.ts";
import { FIRST_RAIN_DAY, nearbyGauges, RAIN_STATIONS, spanShare, type RainStation, type RankedGauge } from "../../../src/sources/knmi/rain-stations.ts";
import seed from "../../../src/sources/knmi/rain-stations.json" with { type: "json" };
import { runDriven, text, world, type Route } from "../../support/effect.ts";
import { docs, pdok } from "../pdok/helpers.ts";
import { callE, knmiRoute, NOW, notes, rows } from "./fake.ts";
import { fixtureText } from "./helpers.ts";
import { rainRoute, TOO_MANY, type Rain } from "./rain-fake.ts";

const DAM = "Dam 1, Amsterdam";
const DAM_POINT = { lat: 52.373, lon: 4.893 };

function rain(input: Record<string, unknown>, route: Route = rainRoute(), now = NOW) {
  return runDriven(callE("knmi_rain", input, now), { route: (u, c) => route(u, c) ?? pdok(u, c) });
}
async function failure(input: Record<string, unknown>, route: Route = rainRoute()): Promise<{ message: string; hint: string }> {
  const e = await runDriven(Effect.flip(callE("knmi_rain", input)), { route: (u, c) => route(u, c) ?? pdok(u, c) });
  return { message: String((e as Error).message), hint: String((e as ToolInputError).hint ?? "") };
}
const rainCalls = () => world().calls.map((c) => c.url).filter((u) => u.includes("/monv/reeksen"));
const chosen = (r: Record<string, unknown>) => r.stations as { code: number; naam: string; afstandKm?: number; dekking: number }[];
const live: Route = (u) => (u.pathname.endsWith("/monv/reeksen") ? text(fixtureText("rain.csv")) : undefined);

function gauge(code: number, km: number, first = "1900-01-01", last: string | null = null): RainStation {
  return { code, naam: `G${code}`, lat: 52 + km / 111.2, lon: 5, provincie: null, first, last, sinds: Number(first.slice(0, 4)), tot: last ? Number(last.slice(0, 4)) : null, actief: last === null };
}

describe("the seed", () => {
  test("unique codes, real periods, positions inside the Netherlands", () => {
    expect(new Set(RAIN_STATIONS.map((s) => s.code)).size).toBe(RAIN_STATIONS.length);
    expect(RAIN_STATIONS.length).toBeGreaterThan(600);
    for (const s of RAIN_STATIONS) {
      expect(s.first).toMatch(/^\d{4}-\d\d-\d\d$/);
      expect([s.code, s.last === null || s.last >= s.first]).toEqual([s.code, true]);
      expect([s.code, s.lat === null || (s.lat > 50.7 && s.lat < 53.6)]).toEqual([s.code, true]);
      expect([s.code, s.lon === null || (s.lon > 3.3 && s.lon < 7.3)]).toEqual([s.code, true]);
      expect([s.code, (s.lat === null) === (s.provincie === null)]).toEqual([s.code, true]);
    }
  });
  test("every open gauge has a position; about 310 are open", () => {
    const open = RAIN_STATIONS.filter((s) => s.actief);
    expect(open.length).toBeGreaterThan(290);
    expect(open.filter((s) => s.lat === null)).toEqual([]);
  });
  test("known gauges", () => {
    expect(RAIN_STATIONS.find((s) => s.code === 550)).toMatchObject({ naam: "De Bilt", provincie: "Utrecht", actief: true });
    expect(RAIN_STATIONS.find((s) => s.code === 666)).toMatchObject({ naam: "Winterswijk Sibinkweg", provincie: "Gelderland", actief: true });
  });
  test("a gauge KNMI lists without any data is not in it", () => {
    for (const c of seed.empty) expect(RAIN_STATIONS.some((s) => s.code === c)).toBe(false);
  });
});

describe("requests", () => {
  test("the URL", () => {
    expect(rainUrl([666, 550], "2024-07-01", "2024-07-31")).toBe("https://www.daggegevens.knmi.nl/klimatologie/monv/reeksen?stns=666:550&vars=RD&start=20240701&end=20240731&fmt=csv");
  });
  test("the live answer parses", () => {
    const csv = parseKnmiCsv(fixtureText("rain.csv"));
    expect(csv.columns).toEqual(["RD"]);
    expect(csv.rows).toHaveLength(93);
    expect(csv.rows.find((r) => r.stn === 666)).toMatchObject({ datum: "2024-07-01", v: [33] });
  });
  test("gauges and then the period are split so that a request stays at 45 000 gauge days", () => {
    const year = { van: "2020-01-01", tot: "2020-12-31" };
    expect(rainRequests([1, 2, 3, 4, 5], year)).toEqual([{ codes: [1, 2, 3, 4, 5], ...year }]);
    const sixty = { van: "1961-01-01", tot: "2020-12-31" };
    expect(rainRequests([1, 2, 3], sixty)).toEqual([{ codes: [1, 2], ...sixty }, { codes: [3], ...sixty }]);
    const long = rainRequests([1, 2], { van: "1850-01-01", tot: "2020-12-31" });
    expect(long.map((q) => [q.codes, q.van, q.tot])).toEqual([
      [[1], "1850-01-01", "1973-03-16"],
      [[2], "1850-01-01", "1973-03-16"],
      [[1, 2], "1973-03-17", "2020-12-31"],
    ]);
  });
  test("long series over two requests give the same rows as one gauge at a time", async () => {
    const both = await rain({ stations: ["550", "666"], van: "1951", tot: "2020", per: "periode" });
    const n = rainCalls().length;
    expect(n).toBeGreaterThanOrEqual(1);
    const three = await rain({ stations: ["550", "666", "973"], van: "1901", tot: "2020", per: "periode" });
    expect(rainCalls().length).toBeGreaterThan(2);
    expect(rows(three)).toHaveLength(3);
    const one = await rain({ stations: ["550"], van: "1951", tot: "2020", per: "periode" });
    expect(rows(both)[0]).toEqual(rows(one)[0]);
  });
  test("a closed period is one request and is cached; the newest day is not looked up", async () => {
    await runDriven(
      Effect.gen(function* () {
        const input = { stations: ["666"], van: "2024-07" };
        yield* callE("knmi_rain", input);
        yield* TestClock.adjust("20 days");
        yield* callE("knmi_rain", input, NOW + 20 * 86_400_000);
      }),
      { route: rainRoute() },
    );
    expect(rainCalls()).toHaveLength(1);
  });
  test("a recent period is asked again after 3 hours", async () => {
    await runDriven(
      Effect.gen(function* () {
        const input = { stations: ["666"], van: "2026-11" };
        yield* callE("knmi_rain", input);
        yield* TestClock.adjust("4 hours");
        yield* callE("knmi_rain", input, NOW + 4 * 3_600_000);
      }),
      { route: rainRoute() },
    );
    expect(rainCalls().filter((u) => u.includes("stns=666"))).toHaveLength(2);
  });
});

describe("a gauge that KNMI sends twice (733 Ritthem)", () => {
  test("each day counts once: per dag, maand and kalendermaand", async () => {
    const day = await rain({ stations: ["733"], van: "2024-07", per: "dag" });
    expect(rows(day)).toHaveLength(31);
    expect(notes(day)).not.toContain("no value");
    const month = await rain({ stations: ["733"], van: "2024-07" });
    expect(rows(month)[0]).toMatchObject({ compleet: true, rdSom: 49.6, rdOntbrekend: 0 });
    const calendar = await rain({ stations: ["733"], van: "2023", tot: "2024", per: "kalendermaand" });
    expect(rows(calendar)[6]).toMatchObject({ periode: "07", compleet: true, jaren: 2, rdSom: 49.6 });
  });
  test("duplicates do not hide a gap", async () => {
    const r = await rain({ stations: ["733"], van: "2024-07", per: "dag" }, rainRoute((_s, d) => (d > "2024-07-20" ? undefined : 10)));
    expect(rows(r)).toHaveLength(20);
    expect(notes(r)).toContain("733: 11 of 31 days");
  });
  test("a day sent once empty and once with a value has the value", async () => {
    const lines = ["  666,20240701,     ", "  666,20240701,   33", "  666,20240702,   10", "  666,20240702,     "];
    const head = fixtureText("rain.csv").split("\n").filter((l) => l.startsWith("#"));
    const r = await rain({ stations: ["666"], van: "2024-07-01", tot: "2024-07-02", per: "dag" }, (u) => (u.pathname.endsWith("/monv/reeksen") ? text([...head, ...lines].join("\n")) : undefined));
    expect(rows(r).map((x) => x.RD)).toEqual([3.3, 1]);
  });
  test("its whole history stays under the endpoint's cap", async () => {
    const r = await rain({ stations: ["733"], van: "1855", tot: "2025", per: "periode" }, rainRoute(() => 10));
    expect(rows(r)[0]).toMatchObject({ compleet: true, rdSom: 62_457, rdOntbrekend: 0 });
    expect(r.bron as string[]).toHaveLength(2);
  });
});

describe("knmi_rain by station", () => {
  test("a month of the live answer: sum, wettest day, wet days, units, source", async () => {
    const r = await rain({ stations: ["666"], van: "2024-07" }, live);
    expect(rows(r)).toEqual([{ station: 666, periode: "2024-07", compleet: true, rdSom: 121.6, rdMax: 39, rdMaxDatum: "2024-07-13", natteDagen: 13, zeerNatteDagen: 5, rdOntbrekend: 0 }]);
    expect(chosen(r)).toEqual([{ code: 666, naam: "Winterswijk Sibinkweg", dekking: 1 }]);
    expect(r.per).toBe("maand");
    expect(r.bron).toEqual([rainUrl([666], "2024-07-01", "2024-07-31")]);
    expect(notes(r)).toContain("08 UTC on the day before to 08 UTC on D");
    expect(r.eenheden).toMatchObject({ neerslag: "mm" });
  });
  test("per dag: mm with one row per day", async () => {
    const r = await rain({ stations: ["winterswijk sibink"], van: "2024-07-01", tot: "2024-07-02", per: "dag" });
    expect(rows(r)).toEqual([{ station: 666, datum: "2024-07-01", RD: 0.1 }, { station: 666, datum: "2024-07-02", RD: 0.2 }]);
  });
  test("a gap counts, as an absent row and as an empty cell", async () => {
    const gap: Rain = (_s, d) => (d >= "2024-07-20" ? undefined : d === "2024-07-05" ? null : 10);
    const day = await rain({ stations: ["666"], van: "2024-07", per: "dag" }, rainRoute(gap));
    expect(rows(day)).toHaveLength(18);
    expect(notes(day)).toContain("station 666: 13 of 31 days have no value");
    expect(chosen(day)[0]?.dekking).toBe(0.58);
    const month = await rain({ stations: ["666"], van: "2024-07" }, rainRoute(gap));
    expect(rows(month)[0]).toMatchObject({ compleet: false, rdSom: 18, rdOntbrekend: 13 });
  });
  test("a season runs over the year's end", async () => {
    const r = await rain({ stations: ["550"], van: "2025", tot: "2025", per: "seizoen" }, rainRoute(() => 10));
    expect(rows(r).map((x) => [x.periode, x.rdSom])).toEqual([["winter 2024/25", 90], ["lente 2025", 92], ["zomer 2025", 92], ["herfst 2025", 91]]);
  });
  test("kalendermaand leaves an incomplete month out", async () => {
    const r = await rain({ stations: ["550"], van: "2020", tot: "2022", per: "kalendermaand" }, rainRoute((_s, d) => (d === "2021-07-14" ? undefined : d.startsWith("2020") ? 10 : 20)));
    expect(rows(r)[6]).toMatchObject({ periode: "07", compleet: false, jaren: 2, rdSom: 46.5 });
    expect(rows(r)[0]).toMatchObject({ periode: "01", compleet: true, jaren: 3 });
    expect(notes(r)).toContain("months without a missing day");
  });
  test("a period from before 1901 is answered, not clipped", async () => {
    const r = await rain({ stations: ["550"], van: "1899", tot: "1900", per: "jaar" });
    expect(rows(r).map((x) => x.periode)).toEqual(["1899", "1900"]);
  });
  test("a span over a year says the series is not homogenised", async () => {
    expect(notes(await rain({ stations: ["550"], van: "2020", tot: "2022", per: "jaar" }))).toContain("not homogenised");
    expect(notes(await rain({ stations: ["550"], van: "2022", per: "jaar" }))).not.toContain("not homogenised");
  });
});

describe("the end of the data", () => {
  test("a running year ends at the newest published day, and says so", async () => {
    const r = await rain({ stations: ["666"], van: "2026", per: "jaar" });
    expect(rows(r)[0]).toMatchObject({ periode: "2026", compleet: false, rdOntbrekend: 0 });
    expect(chosen(r)[0]?.dekking).toBe(1);
    expect(notes(r)).toContain("data tot 2026-11-30: the gauges run to 2026-11-30");
    expect(notes(r)).toContain("use knmi_daily");
    expect(r.bron).toEqual([rainUrl([666], "2026-01-01", "2026-11-30")]);
  });
  test("nothing returned in the whole lag window: a fault, without a made-up last day", async () => {
    const route = rainRoute(undefined, { end: "2026-10-01" });
    const all: Route = (u, c) => (u.searchParams.get("stns") === "ALL" ? text(fixtureText("rain.csv").split("\n").filter((l) => l.startsWith("#")).join("\n")) : route(u, c));
    const later = await failure({ stations: ["666"], van: "2026-12-01", per: "dag" }, all);
    expect(later.message).toContain("KNMI returned no gauge data for the last 60 days");
    const year = await rain({ stations: ["666"], van: "2026", per: "jaar" }, all);
    expect(notes(year)).toContain("data tot 2026-10-22: KNMI returned no gauge data for the last 60 days, probably a temporary fault at KNMI");
  });
  test("a gauge that stopped is missing days, not complete up to its own last day", async () => {
    const r = await rain({ stations: ["666"], van: "2026", per: "jaar" }, rainRoute((_s, d) => (d > "2026-03-31" ? undefined : 10)));
    expect(rows(r)[0]).toMatchObject({ rdOntbrekend: 244 });
    expect(chosen(r)[0]?.dekking).toBe(0.26);
  });
  test.each([[{ stations: ["666"] }], [{ bij: DAM }]])("a period after the newest day: no rows, a note, no data request (%j)", async (who) => {
    const r = await rain({ ...who, van: "2026-12-10", tot: "2026-12-15", per: "dag" });
    expect(rows(r)).toEqual([]);
    expect(r.bron).toEqual([]);
    expect(notes(r)).toContain("No data yet for this period: the gauges run to 2026-11-30");
    expect(notes(r)).toContain("knmi_daily");
    expect(rainCalls()).toHaveLength(1);
  });
  test("a period before the first gauge is refused before any request", async () => {
    expect((await failure({ stations: ["550"], van: "1700" })).message).toContain(`start on ${FIRST_RAIN_DAY}`);
    expect(world().calls).toHaveLength(0);
  });
});

describe("naming a gauge", () => {
  test("a code that is also a weather station's says which place it is here", async () => {
    const r = await rain({ stations: ["260"], van: "2024-07" });
    expect(chosen(r)[0]?.naam).toBe("Oudkarspel");
    expect(notes(r)).toContain("the weather station 260 of knmi_daily (Utrecht) is another place");
    expect(notes(await rain({ stations: ["Oudkarspel"], van: "2024-07" }))).not.toContain("another place");
  });
  test("a name goes to the gauge that has the period, not to a closed namesake", async () => {
    expect(chosen(await rain({ stations: ["Eindhoven"], van: "2024-07" }))[0]?.naam).toBe("Eindhoven Vliegbasis");
    expect(RAIN_STATIONS.find((s) => s.naam === "Eindhoven")?.actief).toBe(false);
  });
  test("unknown code and name point to the gauge list", async () => {
    expect((await failure({ stations: ["99999"], van: "2024" })).hint).toContain("netwerk neerslag");
    expect((await failure({ stations: ["Winterswijk Sibinkwg"], van: "2024" })).hint).toContain("Winterswijk");
  });
  test("an ambiguous name lists the codes with their years", async () => {
    const e = await failure({ stations: ["am"], van: "1950", tot: "2024", per: "periode" });
    expect(e.message).toContain("ambiguous");
    expect(e.hint).toMatch(/\(data \d{4}-(\d{4}|now)\)/);
  });
  test("exactly one of stations and bij", async () => {
    expect((await failure({ van: "2024" })).message).toContain("stations or bij");
    expect((await failure({ van: "2024", stations: ["550"], bij: DAM })).message).toContain("stations or bij");
  });
});

describe("knmi_rain with bij", () => {
  const near = nearbyGauges(RAIN_STATIONS, DAM_POINT, { van: "2024-07-01", tot: "2024-07-31" }).candidates;

  test("the nearest gauge with the data, with its distance", async () => {
    const r = await rain({ bij: DAM, van: "2024-07" });
    expect(chosen(r)[0]).toMatchObject({ code: near[0]?.station.code as number, dekking: 1 });
    expect(chosen(r)[0]?.afstandKm).toBeLessThan(10);
    expect(r.plaats).toContain("Dam");
    expect(rainCalls()).toHaveLength(1);
  });
  test("a nearest gauge with a gap is passed over and named", async () => {
    const first = near[0]?.station.code;
    const r = await rain({ bij: DAM, van: "2024-07" }, rainRoute((s, d) => (s === first && d > "2024-07-10" ? undefined : 10)));
    expect(chosen(r)[0]?.code).toBe(near[1]?.station.code as number);
    expect(notes(r)).toContain(`nearer gauges not used, too little data in this period: ${first} `);
    expect(notes(r)).toContain("32% of the days");
  });
  test("a nearer gauge without any value is named too", async () => {
    const first = near[0]?.station.code;
    const r = await rain({ bij: DAM, van: "2024-07" }, rainRoute((s) => (s === first ? undefined : 10)));
    expect(notes(r)).toContain(`${first} `);
    expect(notes(r)).toContain(", 0% of the days");
  });
  /** Vlissingen as PDOK gives it: the centre 9 km out at sea; its postcodes are answered with `postcodes`. */
  function vlissingen(postcodes: Record<string, unknown>[], asked: URL[] = []): Route {
    const route = rainRoute();
    return (u, c) => {
      if (u.hostname !== "api.pdok.nl") return route(u, c);
      if (!(u.searchParams.get("fq") ?? "").includes("type:postcode AND gemeentecode")) return docs({ type: "woonplaats", weergavenaam: "Vlissingen, Vlissingen, Zeeland", centroide_ll: "POINT(3.44327971 51.4707676)", gemeentecode: "0718" });
      asked.push(u);
      return docs(...postcodes);
    };
  }
  test("a town: the middle of its postcodes decides, because the centre can lie at sea", async () => {
    const asked: URL[] = [];
    const far = { centroide_ll: "POINT(3.9 51.9)" };
    const r = await rain({ bij: "Vlissingen", van: "2024-07" }, vlissingen([far, { centroide_ll: "POINT(3.5735 51.4430)" }, { centroide_ll: "POINT(3.5700 51.4420)" }], asked));
    expect(chosen(r)[0]).toMatchObject({ code: 733, naam: "Ritthem" });
    expect(chosen(r)[0]?.afstandKm).toBeLessThan(5);
    expect(notes(r)).toContain("from the middle of its postcodes");
    expect(asked.map((u) => u.searchParams.get("fq"))).toEqual(['type:postcode AND gemeentecode:0718 AND woonplaatsnaam:"Vlissingen"']);
  });
  test("a town without postcodes in PDOK keeps its centre, and the note says so", async () => {
    const r = await rain({ bij: "Vlissingen", van: "2024-07" }, vlissingen([]));
    expect(chosen(r)[0]?.naam).toBe("Westkapelle");
    expect(notes(r)).toContain("geometric centre, which can lie on water");
  });
  test("an address needs no second lookup and gets no note", async () => {
    expect(notes(await rain({ bij: DAM, van: "2024-07" }))).not.toContain("Give an address or postcode");
  });
  test("all candidates empty: an input error that names them", async () => {
    const e = await failure({ bij: DAM, van: "2024-07" }, rainRoute(() => null));
    expect(e.message).toContain("none of the nearest KNMI rain gauges has values");
    expect(e.hint).toContain(String(near[0]?.station.code));
  });
  test("a gauge KNMI refuses does not fail the others", async () => {
    const gone = near[0]?.station.code as number;
    const r = await rain({ bij: DAM, van: "2024-07" }, rainRoute(undefined, { unknown: [gone] }));
    expect(chosen(r)[0]?.code).toBe(near[1]?.station.code as number);
    expect(notes(r)).toContain(`KNMI refused station ${gone}`);
  });
});

describe("a gauge KNMI refuses, by station", () => {
  test.each([["2020", "2020"], ["1860", "2020"]])("the others are answered, also over a long period (%s-%s)", async (van, tot) => {
    const r = await rain({ stations: ["550", "666"], van, tot, per: "periode" }, rainRoute(undefined, { unknown: [666] }));
    expect(rows(r).map((x) => x.station)).toEqual([550]);
    expect(notes(r)).toContain("KNMI refused station 666");
  });
  test("refused for a part of the period only: a failure, not a partial sum", async () => {
    const route = rainRoute();
    const e = await failure({ stations: ["550"], van: "1860", tot: "2020", per: "periode" }, (u, c) => ((u.searchParams.get("start") ?? "") > "1900" ? text("x", 500) : route(u, c)));
    expect(e.message).toBeTruthy();
    expect(e.hint).toBe("");
  });
  test("the only gauge refused: a failure", async () => {
    expect((await failure({ stations: ["666"], van: "2020" }, rainRoute(undefined, { unknown: [666] }))).hint).toBe("");
  });
});

describe("choosing a gauge", () => {
  const p = { van: "1991-01-01", tot: "2020-12-31" };
  const at = { lat: 52, lon: 5 };
  test("closed neighbours do not crowd out a complete gauge", () => {
    const all = [1, 2, 3].map((c) => gauge(c, c, "1950-01-01", "1992-12-31"));
    const r = nearbyGauges([...all, gauge(4, 9)], at, p);
    expect(r.candidates.map((c) => c.station.code)).toContain(4);
    expect(r.candidates).toHaveLength(3);
  });
  test("without a complete gauge the longest ones are taken, nearest first", () => {
    const r = nearbyGauges([gauge(1, 1, "1950-01-01", "1991-02-01"), gauge(2, 5, "2000-01-01"), gauge(3, 3, "1995-01-01"), gauge(4, 4, "1998-01-01")], at, p);
    expect(r.candidates.map((c) => c.station.code)).toEqual([3, 4, 2]);
    expect(r.skipped.map((c) => c.station.code)).toEqual([1]);
  });
  test("not within 75 km, not in the period, or without a position: no candidate", () => {
    expect(nearbyGauges([gauge(1, 80), gauge(2, 1, "1900-01-01", "1980-01-01"), { ...gauge(3, 1), lat: null, lon: null }], at, p).candidates).toEqual([]);
  });
  test("spanShare", () => {
    expect(spanShare(gauge(1, 1), p)).toBe(1);
    expect(spanShare(gauge(1, 1, "2006-01-01"), p)).toBeCloseTo(0.5, 2);
    expect(spanShare(gauge(1, 1, "2021-01-01"), p)).toBe(0);
  });
  test.each([
    ["nearest with 90%", [0.9, 1, 1], 1],
    ["skips a gap", [0.89, 0.95, 1], 2],
    ["none complete: most days", [0.2, 0.6, 0.5], 2],
    ["tie: nearest", [0.5, 0.5, 0.5], 1],
    ["none", [0, 0, 0], undefined],
  ] as const)("%s", (_n, shares, code) => {
    const c: RankedGauge[] = [1, 2, 3].map((i) => ({ station: gauge(i, i), afstandKm: i }));
    expect(chooseGauge(c, (k) => shares[k - 1] ?? 0)?.station.code).toBe(code);
  });
});

describe("limits", () => {
  test("too many day rows and too many month rows are refused before any request", async () => {
    expect((await failure({ stations: ["550"], van: "2020", tot: "2023", per: "dag" })).message).toContain("max 1000");
    expect((await failure({ stations: ["550"], van: "1850", tot: "2020" })).message).toContain("kB of rows");
    expect(world().calls).toHaveLength(0);
  });
  test("KNMI's too-many-results page is a failure, not data", async () => {
    const e = await failure({ stations: ["550"], van: "2024-07" }, () => text(TOO_MANY, 200, "text/html"));
    expect(e.message).toContain("did not answer with data");
  });
});

describe("knmi_stations netwerk neerslag", () => {
  const list = (r: Record<string, unknown>) => r.stations as Record<string, unknown>[];
  const gauges = (input: Record<string, unknown> = {}) => runDriven(callE("knmi_stations", { netwerk: "neerslag", ...input }), { route: pdok });

  test("open gauges first, 100 by default, no request", async () => {
    const r = await gauges();
    expect(list(r)).toHaveLength(100);
    expect(list(r).every((s) => s.actief === true)).toBe(true);
    expect(notes(r)).toContain(`${RAIN_STATIONS.length - 100} more stations`);
    expect(notes(r)).toContain("codes for knmi_rain");
    expect(world().calls).toHaveLength(0);
  });
  test("zoek", async () => {
    expect(list(await gauges({ zoek: "550" }))).toEqual([expect.objectContaining({ code: 550, naam: "De Bilt", provincie: "Utrecht", tot: null, actief: true })]);
  });
  test("bij: nearest first with a distance", async () => {
    const r = await gauges({ bij: DAM });
    const km = list(r).map((s) => s.afstandKm as number);
    expect(km).toHaveLength(10);
    expect(km).toEqual([...km].sort((a, b) => a - b));
    expect(r.plaats).toContain("Dam");
  });
  test("the weather list is unchanged by netwerk weer", async () => {
    const route = knmiRoute();
    expect(await runDriven(callE("knmi_stations", { netwerk: "weer" }), { route })).toEqual(await runDriven(callE("knmi_stations", {}), { route }));
  });
});
