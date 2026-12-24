import { describe, expect, test } from "bun:test";
import { Clock, Effect } from "effect";
import { TestClock } from "effect/testing";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { runTool } from "../../../src/core/runner.ts";
import { drive, json, runTest, text, world, type Route } from "../../support/effect.ts";
import { callE, tool, type Obj } from "./support.ts";

const NOW = Date.UTC(2026, 11, 23, 12);
const MINUTE = 60_000;
/** In minutes, as `Body.oud`. */
const DAY = 24 * 60;

function id(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

interface Spec {
  areaid: string;
  usage: string;
  naam: string;
  /** NPR id. */
  uuid?: number;
  manager?: string;
  ended?: true;
}

interface Body {
  vrij?: number;
  capaciteit?: number;
  open?: boolean;
  vol?: boolean;
  /** Minutes before now. */
  oud?: number;
}

interface Npr {
  /** Reading per id; a number is an HTTP status without a reading. */
  readings: Record<number, Body | number>;
  besloten?: number[];
}

const MANAGERS = [
  { areamanagerid: "344", areamanagerdesc: "Utrecht", startdateareamanagerid: "20100101", enddateareamanagerid: "29991231" },
  { areamanagerid: "2500", areamanagerdesc: "Parkeren Utrecht BV", startdateareamanagerid: "20100101", enddateareamanagerid: "29991231" },
  { areamanagerid: "2108", areamanagerdesc: "Nederlandse Spoorwegen", startdateareamanagerid: "20100101", enddateareamanagerid: "29991231" },
];

function managerOf(s: Spec): string {
  return s.manager ?? "344";
}

function reading(b: Body): Obj {
  return {
    parkingFacilityDynamicInformation: {
      name: "from the feed",
      facilityActualStatus: { open: b.open ?? true, full: b.vol ?? false, parkingCapacity: b.capaciteit ?? 100, vacantSpaces: b.vrij ?? 40, lastUpdated: (NOW - (b.oud ?? 2) * MINUTE) / 1000 },
    },
  };
}

/** The NPR index: every id with a reading, those in `besloten`, and enough others to be believed. */
function index(npr: Npr): Obj {
  const closed = new Set(npr.besloten);
  const known = [...Object.keys(npr.readings).map(Number), ...closed, ...Array.from({ length: 100 }, (_, i) => 900_000 + i)];
  return { ParkingFacilities: known.map((n) => ({ identifier: id(n), dynamicDataUrl: "x", limitedAccess: closed.has(n) })) };
}

function route(specs: readonly Spec[], npr: Npr): Route {
  const sets: Record<string, Obj[]> = {
    "2uc2-nnv3": MANAGERS,
    "mz4f-59fw": specs.map((s) => ({ areamanagerid: managerOf(s), areaid: s.areaid, usageid: s.usage, areaname: s.naam, ...(s.uuid === undefined ? {} : { uuid: id(s.uuid).toUpperCase() }) })),
    "adw6-9hsg": specs.map((s) => ({ areamanagerid: managerOf(s), areaid: s.areaid, startdatearea: "20200101", enddatearea: s.ended ? "20250101" : "29991231" })),
  };
  const readings = new Map(Object.entries(npr.readings).map(([n, b]) => [id(Number(n)), b]));
  return (u) => {
    if (u.hostname === "npropendata.rdw.nl") {
      const uuid = u.pathname.split("/dynamic/")[1];
      if (uuid === undefined) return json(index(npr));
      const b = readings.get(uuid);
      return typeof b === "object" ? json(reading(b)) : text("no reading", b ?? 404);
    }
    const rows = sets[/\/resource\/(.{9})\.json$/.exec(u.pathname)?.[1] ?? ""];
    return rows ? json(rows) : undefined;
  };
}

interface Result {
  gemeente: Obj;
  totalen: Obj[];
  plaatsen: Obj[];
  nietActueel?: Obj[];
  onbetrouwbaar?: Obj[];
  zonderLive?: { aantal: number; besloten: number; namen: string[] };
  mislukt?: string[];
  noot: string;
  bron: string[];
}

function call(input: Obj, answering: Route): Promise<Result> {
  const run = Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    return yield* callE("rdw_parking_now", input);
  });
  return runTest(drive(run), { clock: "test", route: answering }) as unknown as Promise<Result>;
}

function asked(): string[] {
  return world().calls.flatMap((c) => c.url.split("/dynamic/")[1] ?? []);
}

function names(rows: Obj[] | undefined): unknown[] {
  return (rows ?? []).map((r) => r.naam);
}

const SPECS: Spec[] = [
  { areaid: "ALFA", usage: "GARAGEP", naam: "Garage Alfa", uuid: 1 },
  { areaid: "ALFA2", usage: "PARKEREN", naam: "Garage Alfa (Utrecht)" },
  { areaid: "BETA", usage: "PARKRIDE", naam: "P+R Beta", uuid: 2 },
  { areaid: "GAMMA", usage: "TERREINP", naam: "Gamma", uuid: 3 },
  { areaid: "DELTA", usage: "PARKEREN", naam: "Garage Delta", uuid: 4 },
  { areaid: "ZONE", usage: "BETAALDP", naam: "Zone Epsilon", uuid: 5 },
  { areaid: "GRIFT", usage: "GARAGEP", naam: "Garage Grifthoek", uuid: 6, ended: true },
  { areaid: "OUD", usage: "GARAGEP", naam: "Garage Oud", uuid: 7, ended: true },
  { areaid: "TRAAG", usage: "GARAGEP", naam: "Garage Traag", uuid: 8 },
  { areaid: "RAAR", usage: "PARKRIDE", naam: "P+R Raar", uuid: 9 },
  { areaid: "SAMEN1", usage: "GARAGEP", naam: "Garage Samen oud", uuid: 10, ended: true },
  { areaid: "SAMEN2", usage: "GARAGEP", naam: "Garage Samen", uuid: 10 },
  { areaid: "GEHEIM", usage: "GARAGEP", naam: "Garage Geheim", uuid: 11 },
  { areaid: "DICHT", usage: "GARAGEP", naam: "Garage Dicht", uuid: 12 },
  { areaid: "STIL", usage: "PARKRIDE", naam: "P+R Stil" },
  { areaid: "LOT", usage: "TERREINP", naam: "Los terrein" },
  { areaid: "JEUDJE", usage: "GARAGEP", naam: "Garage Jeudje", uuid: 13, ended: true },
  { areaid: "RIJNKADE", usage: "GARAGEP", naam: "Garage Rijnkade", uuid: 14 },
  { areaid: "VOORBIJ", usage: "GARAGEP", naam: "Garage Voorbij", ended: true },
];

const NPR: Npr = {
  readings: {
    1: { vrij: 100, capaciteit: 200 },
    2: { vrij: 30, capaciteit: 120 },
    3: { vrij: 10, capaciteit: 20, open: false },
    4: { vrij: 4, capaciteit: 80, vol: true },
    5: { vrij: 5, capaciteit: 10 },
    6: { vrij: 20 },
    7: { oud: 31 * DAY },
    8: { oud: 90 },
    13: { oud: 6 * DAY },
    14: { vrij: 279, capaciteit: 279, vol: true },
    9: { vrij: 300 },
    10: { vrij: 60 },
    11: 401,
  },
  besloten: [12],
};

const UTRECHT = route(SPECS, NPR);

describe("rdw_parking_now", () => {
  test("readings as rows sorted by name, with totals per kind", async () => {
    const r = await call({ gemeente: "utrecht" }, UTRECHT);
    expect(r.gemeente).toEqual({ naam: "Utrecht", areamanagerid: "344" });
    expect(Object.keys(r)).toEqual(["gemeente", "totalen", "plaatsen", "nietActueel", "onbetrouwbaar", "zonderLive", "noot", "bron"]);
    expect(r.plaatsen.map((p) => [p.naam, p.soort])).toEqual([
      ["Gamma", "terrein"],
      ["Garage Alfa", "garage"],
      ["Garage Delta", "garage"],
      ["Garage Grifthoek", "garage"],
      ["Garage Samen", "garage"],
      ["P+R Beta", "parkride"],
      ["Zone Epsilon", "overig"],
    ]);
    expect(r.plaatsen[1]).toEqual({ areaId: "ALFA", naam: "Garage Alfa", soort: "garage", vrij: 100, capaciteit: 200, bezettingPct: 50, open: true, vol: false, gemeten: "2026-12-23T12:58:00+01:00", exploitant: "Utrecht" });
    // the closed lot is not counted
    expect(r.totalen).toEqual([
      { soort: "garage", aantal: 4, vrij: 184, capaciteit: 480, bezettingPct: 62 },
      { soort: "parkride", aantal: 1, vrij: 30, capaciteit: 120, bezettingPct: 75 },
      { soort: "overig", aantal: 1, vrij: 5, capaciteit: 10, bezettingPct: 50 },
    ]);
    expect(r.noot).toStartWith("`totalen` adds up 6 facilities with a usable reading now, not every garage or P+R of Utrecht. 1 facility reports closed (open false) and is not in totalen.");
    expect(r.noot).toContain("Do not add up garage and parkride");
    expect(r.bron).toEqual(["https://npropendata.rdw.nl/swagger/index.html", "https://opendata.rdw.nl/d/mz4f-59fw"]);
  });

  test("old readings and impossible numbers are apart, each with its area", async () => {
    const r = await call({ gemeente: "Utrecht" }, UTRECHT);
    expect(r.nietActueel).toEqual([
      { areaId: "JEUDJE", naam: "Garage Jeudje", soort: "garage", laatste: "2026-12-17T13:00:00+01:00" },
      { areaId: "TRAAG", naam: "Garage Traag", soort: "garage", laatste: "2026-12-23T11:30:00+01:00" },
    ]);
    const gemeten = "2026-12-23T12:58:00+01:00";
    expect(r.onbetrouwbaar).toEqual([
      { areaId: "RIJNKADE", naam: "Garage Rijnkade", soort: "garage", vrij: 279, capaciteit: 279, open: true, vol: true, gemeten },
      { areaId: "RAAR", naam: "P+R Raar", soort: "parkride", vrij: 300, capaciteit: 100, open: true, vol: false, gemeten },
    ]);
    expect(r.noot).toContain("do not quote them as free spaces");
  });

  test("an ended area is left out once it has been silent for 30 days", async () => {
    const r = await call({ gemeente: "Utrecht" }, UTRECHT);
    expect(asked()).toContain(id(7));
    expect(JSON.stringify(r)).not.toContain("Garage Oud");
    expect(names(r.nietActueel)).toContain("Garage Jeudje");
  });

  test("zonderLive: current garages and P+R without a public reading, not a second registration of a live one", async () => {
    const r = await call({ gemeente: "Utrecht" }, UTRECHT);
    expect(r.zonderLive).toEqual({ aantal: 3, besloten: 1, namen: ["Garage Dicht", "Garage Geheim", "P+R Stil"] });
    expect(r.noot).not.toContain("stale");
    expect(r.noot).toContain("does not mean they are full or closed. 1 of them (besloten) gives live data only to parties with access.");
    expect(r.noot).not.toContain("namen has the first");
  });

  test("besloten counts the closed feeds only, and the note names them only when there are any", async () => {
    const specs: Spec[] = [1, 2, 3].map((n) => ({ areaid: `G${n}`, usage: "GARAGEP", naam: `Garage ${n}`, uuid: n }));
    const some = await call({ gemeente: "Utrecht" }, route(specs, { readings: { 1: 401 }, besloten: [2, 3] }));
    expect(some.zonderLive).toMatchObject({ aantal: 3, besloten: 2 });
    expect(some.noot).toContain("2 of them (besloten) give live data");
    const none = await call({ gemeente: "Utrecht" }, route(specs, { readings: { 1: 401, 2: 401, 3: 401 } }));
    expect(none.zonderLive).toMatchObject({ aantal: 3, besloten: 0 });
    expect(none.noot).not.toContain("besloten");
  });

  test("a current area whose feed stopped long ago is in nietActueel, not dropped", async () => {
    const specs: Spec[] = [{ areaid: "LANG", usage: "GARAGEP", naam: "Garage Lang", uuid: 1 }];
    const r = await call({ gemeente: "Utrecht" }, route(specs, { readings: { 1: { oud: 400 * DAY } } }));
    expect(names(r.nietActueel)).toEqual(["Garage Lang"]);
  });

  test("a closed registration does not hide the current one of the same site without live data", async () => {
    const specs: Spec[] = [
      { areaid: "OUD", usage: "GARAGEP", naam: "Garage Plein", uuid: 1, ended: true },
      { areaid: "NIEUW", usage: "GARAGEP", naam: "Garage Plein" },
    ];
    const r = await call({ gemeente: "Utrecht" }, route(specs, { readings: { 1: { oud: 400 * DAY } } }));
    expect(r.zonderLive?.namen).toEqual(["Garage Plein"]);
  });

  test("the areas of a company named after the gemeente are in the answer, under its own name", async () => {
    const specs: Spec[] = [{ areaid: "BV1", usage: "GARAGEP", naam: "Garage Bedrijf", uuid: 1, manager: "2500" }];
    const r = await call({ gemeente: "Utrecht" }, route(specs, { readings: { 1: {} } }));
    expect(r.plaatsen).toEqual([expect.objectContaining({ areaId: "BV1", exploitant: "Parkeren Utrecht BV" })]);
    const where = world().calls.find((c) => c.url.includes("mz4f-59fw"))?.url ?? "";
    expect(decodeURIComponent(where)).toContain("2500");
  });

  test("an id on two areas is one request and one row, named after the current one", async () => {
    const r = await call({ gemeente: "Utrecht" }, UTRECHT);
    expect(asked().filter((u) => u === id(10))).toHaveLength(1);
    expect(asked()).toHaveLength(13);
    expect(r.plaatsen.find((p) => p.naam === "Garage Samen")?.areaId).toBe("SAMEN2");
  });

  test("zoek narrows the requests and every list", async () => {
    const r = await call({ gemeente: "Utrecht", zoek: "p+r" }, UTRECHT);
    expect(asked().sort()).toEqual([id(2), id(9)]);
    expect(names(r.plaatsen)).toEqual(["P+R Beta"]);
    expect(names(r.onbetrouwbaar)).toEqual(["P+R Raar"]);
    expect(r.zonderLive?.namen).toEqual(["P+R Stil"]);
    expect(r.nietActueel).toBeUndefined();
    expect(r.noot).not.toContain("Do not add up");
  });

  test("zoek by area id", async () => {
    const r = await call({ gemeente: "Utrecht", zoek: "delta" }, UTRECHT);
    expect(names(r.plaatsen)).toEqual(["Garage Delta"]);
  });

  test("zoek without a hit says how many there are without it", async () => {
    const r = await call({ gemeente: "Utrecht", zoek: "Domplein" }, UTRECHT);
    expect(asked()).toEqual([]);
    expect([r.totalen, r.plaatsen, r.zonderLive]).toEqual([[], [], undefined]);
    // 10 live ids on current areas, and 2 sites that have none
    expect(r.noot).toBe('Nothing here matches zoek "Domplein": without zoek there are 12 facilities.');
  });

  test("zoek for a facility that has closed: it was asked, so it is no miss", async () => {
    const r = await call({ gemeente: "Utrecht", zoek: "Garage Oud" }, UTRECHT);
    expect(r.noot).toBe("Utrecht: no usable reading now from the 1 facility asked.");
  });

  test("an area without a name is shown and found by its id", async () => {
    const nameless = route([{ areaid: "X", usage: "GARAGEP", naam: "", uuid: 1 }], { readings: { 1: {} } });
    expect(names((await call({ gemeente: "Utrecht", zoek: "x" }, nameless)).plaatsen)).toEqual(["X"]);
  });

  test("a gemeente without any live facility: an empty answer, no error", async () => {
    const r = await call({ gemeente: "Utrecht" }, route([{ areaid: "STIL", usage: "GARAGEP", naam: "Garage Stil" }], { readings: {} }));
    expect([r.totalen, r.plaatsen]).toEqual([[], []]);
    expect(r.zonderLive).toEqual({ aantal: 1, besloten: 0, namen: ["Garage Stil"] });
    expect(r.noot).toStartWith("No garage, P+R or lot of Utrecht has a public live feed in RDW's lists. For those in zonderLive");
    expect(asked()).toEqual([]);
  });

  test("another area manager: nothing is merged", async () => {
    const specs: Spec[] = [
      { areaid: "1", usage: "GARAGEP", naam: "Garage Een", uuid: 1, manager: "2108" },
      { areaid: "2", usage: "GARAGEP", naam: "Garage Een", manager: "2108" },
    ];
    const r = await call({ gemeente: "Nederlandse Spoorwegen" }, route(specs, { readings: { 1: {} } }));
    expect(r.plaatsen).toHaveLength(1);
    expect(r.zonderLive?.namen).toEqual(["Garage Een"]);
  });

  test("at most 60 readings per call, the rest is counted and not called silent", async () => {
    const specs: Spec[] = Array.from({ length: 65 }, (_, i) => ({ areaid: `G${i}`, usage: "GARAGEP", naam: `Garage ${String(i).padStart(2, "0")}`, uuid: i + 1 }));
    const r = await call({ gemeente: "Utrecht" }, route(specs, { readings: Object.fromEntries(specs.map((s) => [s.uuid, {}])) }));
    expect(asked()).toHaveLength(60);
    expect(r.plaatsen).toHaveLength(60);
    expect(r.zonderLive).toBeUndefined();
    expect(r.noot).toContain("5 more with live data were not read (at most 60 per call): use zoek.");
  });

  test("at most 25 names in zonderLive", async () => {
    const specs: Spec[] = Array.from({ length: 30 }, (_, i) => ({ areaid: `G${i}`, usage: "GARAGEP", naam: `Garage ${String(i).padStart(2, "0")}` }));
    const r = await call({ gemeente: "Utrecht" }, route(specs, { readings: {} }));
    expect([r.zonderLive?.aantal, r.zonderLive?.namen.length]).toEqual([30, 25]);
    expect(r.noot).toContain("namen has the first 25 of 30: zoek finds the others.");
  });
});

describe("rdw_parking_now failures", () => {
  const two: Spec[] = [
    { areaid: "A", usage: "GARAGEP", naam: "Garage A", uuid: 1 },
    { areaid: "B", usage: "GARAGEP", naam: "Garage B", uuid: 2 },
  ];

  test("a failed reading is named in mislukt, not in zonderLive", async () => {
    const r = await call({ gemeente: "Utrecht" }, route(two, { readings: { 1: {}, 2: 500 } }));
    expect(names(r.plaatsen)).toEqual(["Garage A"]);
    expect(r.mislukt).toEqual(["Garage B"]);
    expect(r.zonderLive).toBeUndefined();
    expect(r.noot).toContain("`totalen` adds up 1 facility with a usable reading now, not every garage or P+R of Utrecht. 1 reading failed (mislukt): try again later.");
  });

  test("all readings failed: the call fails", async () => {
    await expect(call({ gemeente: "Utrecht" }, route(two, { readings: { 1: 500, 2: 500 } }))).rejects.toMatchObject({ _tag: "UpstreamError", status: 500 });
  });

  test.each([
    ["the index", "npropendata.rdw.nl"],
    ["the registry", "opendata.rdw.nl"],
  ])("%s fails: the call fails", async (_, host) => {
    const ok = route(two, { readings: { 1: {}, 2: {} } });
    await expect(call({ gemeente: "Utrecht" }, (u, c) => (u.hostname === host ? text("down", 500) : ok(u, c)))).rejects.toMatchObject({ _tag: "UpstreamError", status: 500 });
  });
});

describe("rdw_parking_now when the NPR is slow, within the 60 seconds of a tool call", () => {
  const many: Spec[] = Array.from({ length: 40 }, (_, i) => ({ areaid: `G${i}`, usage: "GARAGEP", naam: `Garage ${String(i).padStart(2, "0")}`, uuid: i + 1 }));
  const answering = route(many, { readings: Object.fromEntries(many.map((s) => [s.uuid, {}])) });

  function never(): Promise<Response> {
    return new Promise(() => undefined);
  }

  /** The call as the MCP server runs it; `answer` may use the virtual clock. Steps of half a second: a minute of waiting is 120 turns. */
  function withinMinute(answer: (now: () => number) => Route) {
    let route: Route = () => undefined;
    const run = Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const clock = yield* Clock.Clock;
      route = answer(() => clock.currentTimeMillisUnsafe());
      const outcome = yield* runTool(tool("rdw_parking_now"), { gemeente: "Utrecht" }, { decode: true, deadline: true, format: "json" });
      return { outcome, seconds: ((yield* Clock.currentTimeMillis) - NOW) / 1000 };
    });
    return runTest(drive(run, 500), { clock: "test", route: (u, c) => route(u, c) });
  }

  test("the index hangs and none is stored: an error that says so", async () => {
    const { outcome, seconds } = await withinMinute(() => (u, c) => (u.pathname.endsWith("/v2/") ? never() : answering(u, c)));
    expect(outcome).toMatchObject({ isError: true, text: "rdw upstream error: timeout after 30000 ms" });
    expect(seconds).toBeLessThan(35);
  });

  test("every reading hangs: an error after two rounds, the rest is not asked", async () => {
    const { outcome, seconds } = await withinMinute(() => (u, c) => (u.pathname.includes("/dynamic/") ? never() : answering(u, c)));
    expect(outcome).toMatchObject({ isError: true, text: "rdw upstream error: timeout after 10000 ms" });
    // the workers that fail before the cutoff opens each start one more
    expect(seconds).toBeLessThan(50);
    expect(new Set(asked()).size).toBeLessThan(12);
  });

  test("one operator hangs: the others are in the answer, that one in mislukt", async () => {
    const hanging = new Set([1, 2, 3].map(id));
    const { outcome } = await withinMinute(() => (u, c) => (hanging.has(u.pathname.split("/dynamic/")[1] ?? "") ? never() : answering(u, c)));
    const r = JSON.parse(outcome.text) as Result;
    expect([outcome.isError, r.plaatsen.length, r.mislukt]).toEqual([false, 37, ["Garage 00", "Garage 01", "Garage 02"]]);
  });

  test("every reading takes 9 seconds: what came in on time is the answer, the rest is in mislukt", async () => {
    const { outcome, seconds } = await withinMinute((now) => async (u, c) => {
      const until = now() + 9_000;
      while (u.pathname.includes("/dynamic/") && now() < until) await new Promise((r) => setTimeout(r, 0));
      return answering(u, c);
    });
    const r = JSON.parse(outcome.text) as Result;
    expect(outcome.isError).toBe(false);
    expect(r.plaatsen.length).toBeGreaterThanOrEqual(24);
    expect(r.plaatsen.length + (r.mislukt?.length ?? 0)).toBe(40);
    expect(r.mislukt?.length).toBeGreaterThan(0);
    expect(seconds).toBeLessThan(60);
  });

  test("an old list of facilities: the note keeps its age apart from that of the readings", async () => {
    let down = false;
    const run = Effect.gen(function* () {
      yield* TestClock.setTime(NOW - 2 * DAY * MINUTE);
      yield* callE("rdw_parking_now", { gemeente: "Utrecht" });
      down = true;
      yield* TestClock.setTime(NOW);
      return yield* runTool(tool("rdw_parking_now"), { gemeente: "Utrecht" }, { decode: true, deadline: true, format: "json" });
    });
    const outcome = await runTest(drive(run), { clock: "test", route: (u, c) => (down && u.pathname.endsWith("/v2/") ? text("down", 503) : answering(u, c)) });
    expect(outcome.stale).toEqual([expect.stringContaining("(2 d old)")]);
    expect((JSON.parse(outcome.text) as Result).noot).toContain("`gemeten` is the time of each figure");
  });
});

describe("rdw_parking_now cache", () => {
  // the list of areas cached by an earlier version has no `uuid` column: under its key every facility would look silent for a day
  test("the areas are cached under a key of their own for this set of columns", async () => {
    const keys = await runTest(
      drive(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW);
          yield* callE("rdw_parking_now", { gemeente: "Utrecht" });
          const store = yield* CacheStore;
          return (yield* store.query("rdw", "SELECT key FROM entries WHERE key LIKE 'parking:areas%'")) as { key: string }[];
        }),
      ),
      { clock: "test", route: UTRECHT },
    );
    expect(keys.map((k) => k.key)).toEqual([expect.stringMatching(/^parking:areas:2:/)]);
    expect(world().calls.some((c) => new URL(c.url).searchParams.get("$select")?.endsWith(",uuid"))).toBe(true);
  });
});
