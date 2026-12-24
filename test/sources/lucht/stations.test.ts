import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { findStations, loadStations, nearestStations, resolveStation, stationType, type Seed, type StationIndex } from "../../../src/sources/lucht/stations.ts";
import seedFile from "../../../src/sources/lucht/stations-seed.json" with { type: "json" };
import { TestClock } from "effect/testing";
import { json, runDriven, runDrivenExit, world, type Route } from "../../support/effect.ts";
import { NOW, SEED, stationsRoute } from "./helpers.ts";

const load = (route: Route, seed: Seed = SEED) => runDriven(loadStations(seed), { route });

function failure(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return JSON.stringify(e);
  }
  return "";
}

describe("loadStations", () => {
  test("joins the live list with the seed; a new number gets one detail call; a removed number is dropped", async () => {
    const index = await load(stationsRoute());
    expect(index.stations.map((s) => s.nummer)).toEqual(["NL01491", "NL01493", "NL10404", "NL10636", "NL10938"]);
    const calls = world().calls.map((c) => new URL(c.url).pathname);
    expect(calls.filter((p) => p === "/open_api/stations")).toHaveLength(2);
    expect(calls.filter((p) => p.startsWith("/open_api/stations/"))).toEqual(["/open_api/stations/NL10938"]);
    const fresh = index.byNumber.get("NL10938");
    expect(fresh).toEqual({ nummer: "NL10938", naam: "Nieuw-Station", gemeente: "Velsen", type: "industrie", organisatie: "Omgevingsdienst IJmond", lat: 52.45, lon: 4.6, stoffen: ["NO2", "PM10"] });
    expect(index.byNumber.has("NL99999")).toBe(false);
    expect(index.notes).toEqual([]);
  });

  test("seed stations keep Dutch type and stoffen without LKI; null coordinates stay null", async () => {
    const index = await load(stationsRoute());
    expect(index.byNumber.get("NL01491")).toEqual({ nummer: "NL01491", naam: "Overschie-A13", gemeente: "Rotterdam", type: "verkeer", organisatie: "DCMR", lat: 51.9392, lon: 4.4357, stoffen: ["NO2", "PM10"] });
    expect(index.byNumber.get("NL10404")?.lat).toBeNull();
  });

  test("detail calls are capped at 5; the rest stay without coordinates, with a note", async () => {
    const extra = Array.from({ length: 8 }, (_, i) => ({ number: `NL2000${i}`, location: `Extra ${i}` }));
    const route: Route = (u, c) => {
      if (u.pathname === "/open_api/stations") return json({ pagination: { first_page: 1, prev_page: 1, current_page: 1, last_page: 1, next_page: 1, page_list: [1] }, data: [{ number: "NL01491", location: "Overschie-A13" }, ...extra] });
      const n = /^\/open_api\/stations\/(NL\d+)$/.exec(u.pathname)?.[1];
      return n ? json({ data: { type: "Traffic", components: ["NO2"], geometry: { coordinates: [5, 52] }, municipality: "Utrecht", location: `Extra ${n}` } }) : stationsRoute()(u, c);
    };
    const index = await load(route);
    expect(world().calls.filter((c) => new URL(c.url).pathname.startsWith("/open_api/stations/"))).toHaveLength(5);
    expect(index.stations).toHaveLength(9);
    const bare = index.stations.filter((s) => s.lat === null);
    expect(bare.map((s) => s.nummer)).toEqual(["NL20005", "NL20006", "NL20007"]);
    expect(index.notes).toHaveLength(1);
    expect(index.notes[0]).toContain("NL20005, NL20006, NL20007");
  });

  test("cached details do not count against the cap: 7 new numbers are all looked up over two calls", async () => {
    const extra = Array.from({ length: 7 }, (_, i) => ({ number: `NL2000${i}`, location: `Extra ${i}` }));
    const route: Route = (u, c) => {
      if (u.pathname === "/open_api/stations") return json({ pagination: { first_page: 1, prev_page: 1, current_page: 1, last_page: 1, next_page: 1, page_list: [1] }, data: [{ number: "NL01491", location: "Overschie-A13" }, ...extra] });
      const n = /^\/open_api\/stations\/(NL\d+)$/.exec(u.pathname)?.[1];
      return n ? json({ data: { type: "Traffic", components: ["NO2"], geometry: { coordinates: [5, 52] }, municipality: "Utrecht", location: `Extra ${n}` } }) : stationsRoute()(u, c);
    };
    const detailPaths = () => world().calls.map((c) => new URL(c.url).pathname).filter((p) => p.startsWith("/open_api/stations/"));
    const out = await runDriven(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const first = yield* loadStations(SEED);
        const firstCalls = detailPaths().length;
        // the index is kept in memory for an hour; the list (7 days) and the details (30 days) stay cached
        yield* TestClock.adjust("61 minutes");
        const second = yield* loadStations(SEED);
        return { first, second, firstCalls };
      }),
      { route },
    );
    expect(out.firstCalls).toBe(5);
    expect(out.first.stations.filter((s) => s.lat === null).map((s) => s.nummer)).toEqual(["NL20005", "NL20006"]);
    expect(out.first.notes[0]).toContain("NL20005, NL20006");
    expect(detailPaths()).toHaveLength(7);
    expect(new Set(detailPaths()).size).toBe(7);
    expect(out.second.stations.filter((s) => s.lat === null)).toEqual([]);
    expect(out.second.notes).toEqual([]);
  });

  test("a failing detail call keeps that station bare and notes it", async () => {
    const route: Route = (u, c) => (u.pathname === "/open_api/stations/NL10938" ? new Response("boom", { status: 404 }) : stationsRoute()(u, c));
    const index = await load(route);
    expect(index.byNumber.get("NL10938")).toMatchObject({ lat: null, naam: "Nieuw-Station", stoffen: [] });
    expect(index.notes[0]).toContain("NL10938");
  });

  test("a failing list falls back to the seed with a note", async () => {
    const index = await load(() => new Response("down", { status: 404 }));
    expect(index.stations).toHaveLength(SEED.stations.length);
    expect(index.byNumber.has("NL99999")).toBe(true);
    expect(index.notes).toHaveLength(1);
    expect(index.notes[0]).toContain("unavailable");
    expect(index.notes[0]).toContain("2026-12-21");
  });

  test("a seed-only index is not kept in memory: the next call asks the list again", async () => {
    let down = true;
    const base = stationsRoute();
    const route: Route = (u, c) => (down && u.pathname === "/open_api/stations" ? new Response("down", { status: 404 }) : base(u, c));
    const out = await runDriven(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const a = yield* loadStations(SEED);
        down = false;
        const b = yield* loadStations(SEED);
        return { a, b };
      }),
      { route },
    );
    expect(out.a.notes[0]).toContain("unavailable");
    expect(out.b.notes).toEqual([]);
    expect(out.b.byNumber.has("NL10938")).toBe(true);
    expect(out.b.byNumber.has("NL99999")).toBe(false);
  });

  test("the list is cached: a later process-less call reads it from the cache; the index is kept in memory", async () => {
    const eff = Effect.gen(function* () {
      const a = yield* loadStations(SEED);
      const n = world().calls.length;
      const b = yield* loadStations(SEED);
      return { same: a === b, n };
    });
    const out = await runDriven(eff, { route: stationsRoute() });
    expect(out.same).toBe(true);
    expect(world().calls).toHaveLength(out.n);
  });

  test("the committed seed loads and covers the live shape", async () => {
    const seed = seedFile as unknown as Seed;
    expect(seed.stations.length).toBeGreaterThan(90);
    const index = await runDriven(loadStations(), { route: () => new Response("down", { status: 404 }) });
    expect(index.stations).toHaveLength(seed.stations.length);
    expect(index.stations.every((s) => s.lat !== null && s.lon !== null)).toBe(true);
  });
});

describe("stationType", () => {
  test.each([
    ["Traffic", "verkeer"],
    ["Regional", "regionaal"],
    ["Municipal", "stad"],
    ["Industrial", "industrie"],
    ["Other", "overig"],
    ["Something", "overig"],
    [null, "overig"],
  ] as const)("%p → %p", (raw, nl) => {
    expect(stationType(raw)).toBe(nl);
  });

  test("every type in the committed seed maps to a Dutch one", () => {
    const types = new Set((seedFile as unknown as Seed).stations.map((s) => s.type));
    for (const t of types) expect(["verkeer", "stad", "regionaal", "industrie", "overig"]).toContain(stationType(t));
    expect(stationType("Traffic")).not.toBe("overig");
  });
});

describe("find, resolve, nearest", () => {
  let index: StationIndex;
  const ready = async () => (index ??= await load(stationsRoute()));

  test("findStations: exact number in any case, else substring of name or gemeente (folded)", async () => {
    const i = await ready();
    expect(findStations(i, "nl01491").map((s) => s.nummer)).toEqual(["NL01491"]);
    expect(findStations(i, "rotterdam").map((s) => s.nummer)).toEqual(["NL01491", "NL01493"]);
    expect(findStations(i, "ZWARTEWAAL").map((s) => s.nummer)).toEqual(["NL01493"]);
    expect(findStations(i, "overschie a13").map((s) => s.nummer)).toEqual(["NL01491"]);
    expect(findStations(i, "Velsen").map((s) => s.nummer)).toEqual(["NL10938"]);
    expect(findStations(i, "nergens")).toEqual([]);
    expect(findStations(i, "!!")).toEqual([]);
  });

  test("resolveStation: one match returns it", async () => {
    const i = await ready();
    expect(resolveStation(i, "Vondelpark").nummer).toBe("NL10636");
    expect(resolveStation(i, "NL10636").nummer).toBe("NL10636");
  });

  test("resolveStation: several matches list candidates", async () => {
    const msg = failure(() => resolveStation(index, "Rotterdam"));
    expect(msg).toContain("matches 2 stations");
    expect(msg).toContain("NL01491 Overschie-A13 (Rotterdam)");
    expect(msg).toContain("NL01493 Rotterdam-Zwartewaalstraat (Rotterdam)");
  });

  test("resolveStation: more than 10 candidates are cut", async () => {
    const many: Seed = { checked: "x", stations: Array.from({ length: 13 }, (_, i) => ({ number: `NL3${String(i).padStart(4, "0")}`, location: `Plek ${i}`, lat: 52, lon: 5, type: "Regional", gemeente: "Zeist", organisatie: null, components: [] })) };
    const list: Route = (u) => (u.pathname === "/open_api/stations" ? json({ pagination: { last_page: 1 }, data: many.stations.map((s) => ({ number: s.number, location: s.location })) }) : undefined);
    const big = await load(list, many);
    const msg = failure(() => resolveStation(big, "zeist"));
    expect(msg).toContain("and 3 more");
    expect(msg.match(/NL3\d{4}/g)).toHaveLength(10);
  });

  test("resolveStation: unknown gives closest suggestions, else a pointer to lucht_stations", async () => {
    expect(failure(() => resolveStation(index, "Vondelpork"))).toContain("Did you mean NL10636 Amsterdam-Vondelpark (Amsterdam)?");
    expect(failure(() => resolveStation(index, "NL1049"))).toContain("no station matches");
    expect(failure(() => resolveStation(index, "qqqqqqqq"))).toContain("lucht_stations");
  });

  test("nearestStations: nearest first, limited, filtered, null coordinates skipped", async () => {
    const i = await ready();
    const amsterdam = { lat: 52.37, lon: 4.9 };
    const all = nearestStations(i, amsterdam, 10);
    expect(all.map((n) => n.station.nummer)).toEqual(["NL10636", "NL10938", "NL01491", "NL01493"]);
    expect(all[0]?.afstandKm).toBeLessThan(3);
    expect(nearestStations(i, amsterdam, 2).map((n) => n.station.nummer)).toEqual(["NL10636", "NL10938"]);
    expect(nearestStations(i, amsterdam, 5, (s) => s.stoffen.includes("O3")).map((n) => n.station.nummer)).toEqual(["NL10636", "NL01493"]);
    expect(all.some((n) => n.station.nummer === "NL10404")).toBe(false);
  });
});

test("a list failure does not fail the tool", async () => {
  const exit = await runDrivenExit(loadStations(SEED), { route: () => new Response("x", { status: 404 }) });
  expect(exit._tag).toBe("Success");
});

describe("loadStations: empty live list", () => {
  test("an empty list falls back to the seed with a note, never an empty index", async () => {
    const empty = { pagination: { first_page: 1, prev_page: 1, current_page: 1, last_page: 0, next_page: 1, page_list: [] }, data: [] };
    const index = await load(() => json(empty));
    expect(index.stations).toHaveLength(SEED.stations.length);
    expect(index.notes).toHaveLength(1);
    expect(index.notes[0]).toContain("empty");
    expect(index.notes[0]).toContain("2026-12-21");
  });
});
