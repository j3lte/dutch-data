import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { chargingAt, type ChargingInput } from "../../../src/sources/ndw/charging.ts";
import { source } from "../../../src/sources/ndw/index.ts";
import { drive, json, type Route, runDriven, runDrivenExit, text, world } from "../../support/effect.ts";
import { callE } from "./helpers.ts";

const PATH = "/api/rest/geojson/dynamic-road-status/charge-point-data/v1/features";
const DOCS = "https://docs.ndw.nu/en/data-uitwisseling/interface-beschrijvingen/dafne-api/dafne_api_consumer_pull/";
// the fixture's newest status is 2026-12-22T19:46Z
const NOW = Date.parse("2026-12-22T20:00:00Z");
const BOX = [4.47, 51.91, 4.48, 51.93];
const M_LAT = 1 / 111_195;

type Feature = Record<string, unknown>;
const FIXTURE = (JSON.parse(readFileSync(new URL("../../fixtures/ndw/charging.json", import.meta.url), "utf8")) as { features: Feature[] }).features;

interface Av {
  type?: string;
  w?: number;
  vrij?: number;
  totaal?: number;
  power?: string;
  format?: string;
}

interface F {
  id: string;
  lat?: number;
  lon?: number;
  address?: string | null;
  cpo?: string;
  updated?: string;
  operator?: string | null;
  owner?: string | null;
  av?: Av[];
}

function availability(a: Av): Record<string, unknown> {
  return { available: a.vrij ?? 1, total: a.totaal ?? 2, connector_format: a.format ?? "SOCKET", connector_type: a.type ?? "IEC_62196_T2", power_max: a.w ?? 11000, power_type: a.power ?? "AC3", tariff_ids: ["T1"] };
}

function feature(f: F): Feature {
  return {
    type: "Feature",
    id: f.id,
    geometry: { type: "Point", coordinates: [f.lon ?? 4.475, f.lat ?? 51.92] },
    properties: {
      address: f.address === undefined ? `Straat ${f.id}` : f.address,
      last_updated: f.updated ?? "2026-12-22T12:00:00Z",
      cpo_id: f.cpo ?? "AAA",
      operator_name: f.operator === undefined ? "Exploitant" : f.operator,
      owner_name: f.owner === undefined ? "Eigenaar" : f.owner,
      availabilities: (f.av ?? [{}]).map(availability),
    },
  };
}

/** How the fake answers a box. Without it: the features inside the box, at most 1 000, with their total. */
interface Upstream {
  /** false: no x-total-count */
  header?: boolean;
  /** what x-total-count claims, whatever the box holds */
  total?: number;
}

function inBox(f: Feature, [x0 = 0, y0 = 0, x1 = 0, y1 = 0]: number[]): boolean {
  const [lon = 0, lat = 0] = (f.geometry as { coordinates?: number[] } | null)?.coordinates ?? [x0, y0];
  return lon >= x0 && lon <= x1 && lat >= y0 && lat <= y1;
}

/** Like NDW: a box answers at most 1 000 features and the box's total; the cursor link is never needed. */
function dotnl(list: Feature[], o: Upstream = {}): Route {
  return (u) => {
    if (u.hostname !== "dotnl.ndw.nu" || u.pathname !== PATH) return undefined;
    const box = (u.searchParams.get("bbox") ?? "").split(",").map(Number);
    const hits = list.filter((f) => inBox(f, box));
    const headers: Record<string, string> = o.header === false ? {} : { "x-total-count": String(o.total ?? hits.length) };
    return json({ type: "FeatureCollection", features: hits.slice(0, 1000) }, 200, headers);
  };
}

const WKT = "POLYGON((4.474 51.918,4.477 51.918,4.477 51.9195,4.474 51.9195,4.474 51.918))";

function pdok(o: { wkt?: string } = {}): Route {
  return (u) => {
    if (u.hostname !== "api.pdok.nl") return undefined;
    if (u.searchParams.get("fl")?.includes("geometrie_ll")) return json({ response: { docs: [{ type: "gemeente", weergavenaam: "Gemeente Testdam", geometrie_ll: o.wkt ?? WKT }] } });
    return json({ response: { docs: [{ type: "adres", weergavenaam: "Zoutmanstraat 14, 3012EV Rotterdam", centroide_ll: "POINT(4.475165 51.921478)" }] } });
  };
}

function routes(list: Feature[] = FIXTURE, o: { wkt?: string } & Upstream = {}): Route {
  const d = dotnl(list, o);
  const p = pdok(o);
  return (u, c) => d(u, c) ?? p(u, c);
}

interface Conn {
  type: string;
  kw: number | null;
  stroom: string | null;
  vrij: number;
  totaal: number;
  vasteKabel: boolean | null;
  tarieven: string[];
}

interface Loc {
  id: string;
  adres: string | null;
  exploitant: string | null;
  lat: number;
  lon: number;
  afstandM?: number;
  aansluitingen: Conn[];
  bijgewerkt: string | null;
  mogelijkDubbelVan: string | null;
}

interface Result {
  gebied?: { naam: string; type: string };
  bij?: { naam: string; km: number; benadering?: boolean };
  aantal: number;
  totaalInGebied: number;
  totalen: { aansluitingen: number; vrij: number; mogelijkDubbel?: { locaties: number; aansluitingen: number; vrij: number } };
  locaties: Loc[];
  let?: string[];
  bron: string;
  url: string;
}

function input(i: Partial<ChargingInput> = {}): ChargingInput {
  return { alleenVrij: false, limit: 100, ...i };
}

async function ask(i: Partial<ChargingInput> = { bbox: BOX }, route: Route = routes()): Promise<Result> {
  return (await runDriven(chargingAt(input(i), NOW), { route })) as unknown as Result;
}

async function failure(i: Partial<ChargingInput>, route: Route = routes()): Promise<unknown> {
  const exit = await runDrivenExit(chargingAt(input(i), NOW), { route });
  if (exit._tag !== "Failure") throw new Error("expected a failure");
  const reason = exit.cause.reasons[0] as { error?: unknown };
  return reason.error;
}

function dotnlCalls(): string[] {
  return world()
    .calls.map((c) => c.url)
    .filter((u) => u.startsWith("https://dotnl.ndw.nu/"));
}

const ids = (r: Result) => r.locaties.map((l) => l.id);
const loc = (r: Result, id: string) => r.locaties.find((l) => l.id === id);

describe("ndw_charging: rows", () => {
  test("a row has the fixed keys, the Dutch local time and named connector types", async () => {
    const r = await ask();
    expect(r.aantal).toBe(12);
    expect(r.totaalInGebied).toBe(12);
    expect(loc(r, "NL-VLN-89262329")).toEqual({
      id: "NL-VLN-89262329",
      adres: "Zoutmanstraat 14",
      exploitant: "Velian",
      lat: 51.921478,
      lon: 4.475165,
      aansluitingen: [{ type: "Type 2", kw: 11, stroom: "AC", vrij: 0, totaal: 2, vasteKabel: false, tarieven: ["600525333"] }],
      bijgewerkt: "2026-12-17T11:57:21+01:00",
      mogelijkDubbelVan: "NL-TCB-DBEC9AAF-0FC8-49F2-932B-169975FD126A",
    });
    expect(r.bron).toMatch(/^NDW DOT-NL, 20\d\d-/);
    expect(r.url).toBe(DOCS);
    expect(Object.keys(r)).not.toContain("gebied");
    expect(dotnlCalls()).toEqual([`https://dotnl.ndw.nu${PATH}?bbox=4.47,51.91,4.48,51.93`]);
  });

  test("totals add the connectors of all matches, not only the shown ones", async () => {
    const r = await ask({ bbox: BOX, limit: 1 });
    expect(r.locaties).toHaveLength(1);
    expect(r.aantal).toBe(12);
    expect(r.totalen.aansluitingen).toBe(6 + 57 + 16 + 2 + 2 + 4 + 2 + 2 + 2 + 4 + 2 + 2);
    expect(r.totalen.vrij).toBe(0 + 38 + 0 + 0 + 2 + 3 + 2 + 0 + 0 + 4 + 1 + 1);
  });

  test.each<[string, number, number | null]>([
    ["watts to kW, one decimal", 11040, 11],
    ["rounded", 7360, 7.4],
    ["zero is unknown", 0, null],
    ["junk 120 MW", 120_000_000, null],
    ["junk 1.2 MW", 1_200_000, null],
    ["1 MW still counts", 1_000_000, 1000],
  ])("%s: %d W", async (_name, w, kw) => {
    const r = await ask({ bbox: BOX }, routes([feature({ id: "a", av: [{ w }] })]));
    expect(r.locaties[0]?.aansluitingen[0]?.kw).toBe(kw);
  });

  test.each<[string, Av, Partial<Conn>]>([
    ["CCS cable DC", { type: "IEC_62196_T2_COMBO", format: "CABLE", power: "DC" }, { type: "CCS", stroom: "DC", vasteKabel: true }],
    ["CHAdeMO", { type: "CHADEMO", format: "CABLE", power: "DC" }, { type: "CHAdeMO" }],
    ["Type 1", { type: "IEC_62196_T1", power: "AC1" }, { type: "Type 1", stroom: "AC" }],
    ["an unknown type stays raw", { type: "TESLA_S", format: "?", power: "?" }, { type: "TESLA_S", stroom: null, vasteKabel: null }],
  ])("%s", async (_name, av, want) => {
    const r = await ask({ bbox: BOX }, routes([feature({ id: "a", av: [av] })]));
    expect(r.locaties[0]?.aansluitingen[0]).toMatchObject(want);
  });

  test("exploitant: operator, else owner, else null", async () => {
    const r = await ask({ bbox: BOX }, routes([feature({ id: "a", operator: "Op" }), feature({ id: "b", operator: null }), feature({ id: "c", operator: null, owner: null })]));
    expect(ids(r).map((id) => loc(r, id)?.exploitant)).toEqual(["Op", "Eigenaar", null]);
  });

  test("a feature without id or point is left out", async () => {
    const bad = { type: "Feature", id: "x", geometry: null, properties: {} };
    const r = await ask({ bbox: BOX }, routes([feature({ id: "a" }), bad]));
    expect(ids(r)).toEqual(["a"]);
    expect(r.let).toBeUndefined();
  });
});

describe("ndw_charging: input", () => {
  test.each<[string, Partial<ChargingInput>, RegExp]>([
    ["nothing", {}, /exactly one of gebied, bij or bbox/],
    ["two", { gebied: "Utrecht", bij: "Utrecht" }, /exactly one of gebied, bij or bbox/],
    ["km without bij", { bbox: BOX, km: 2 }, /km only works with bij/],
    ["bbox min over max", { bbox: [4.48, 51.91, 4.47, 51.93] }, /min.*max/i],
    ["bbox flat", { bbox: [4.47, 51.91, 4.47, 51.93] }, /min.*max/i],
    ["lat and lon swapped", { bbox: [51.91, 4.47, 51.93, 4.48] }, /outside the Netherlands/],
    ["partly abroad", { bbox: [2, 51.5, 3.5, 52] }, /outside the Netherlands/],
    ["over 1 square degree", { bbox: [4, 51, 5.5, 52] }, /square degree/],
  ])("%s is an input error before any request", async (_name, i, message) => {
    const e = await failure(i);
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).message).toMatch(message);
    expect((e as ToolInputError).hint).toBeTruthy();
    expect(world().calls).toEqual([]);
  });

  test("exactly 1 square degree is allowed", async () => {
    await ask({ bbox: [4.1, 51.1, 5.1, 52.1] });
    expect(dotnlCalls()).toHaveLength(1);
  });

  test("a gebied whose box is over 1 square degree asks for a smaller one, without a dotnl request", async () => {
    const e = await failure({ gebied: "provincie Gelderland" }, routes(FIXTURE, { wkt: "POLYGON((5 51.7,6.8 51.7,6.8 52.5,5 52.5,5 51.7))" }));
    expect((e as ToolInputError).message).toMatch(/square degree/);
    expect((e as ToolInputError).hint).toMatch(/gemeente|wijk/);
    expect(dotnlCalls()).toEqual([]);
  });

  test.each<[Record<string, unknown>, boolean]>([
    [{ gebied: "Utrecht" }, true],
    [{ bij: "Utrecht", km: 25, minKw: 50, alleenVrij: true, limit: 100 }, true],
    [{ bbox: [4.4, 51.9, 4.5, 52] }, true],
    [{ bbox: [4.4, 51.9, 4.5] }, false],
    [{ bij: "Utrecht", km: 26 }, false],
    [{ bij: "Utrecht", km: 0 }, false],
    [{ gebied: "Utrecht", minKw: 0 }, false],
    [{ gebied: "Utrecht", limit: 101 }, false],
  ])("schema %j accepted: %s", (i, ok) => {
    const t = source.tools.find((x) => x.name === "ndw_charging");
    const decode = () => Schema.decodeUnknownSync(t?.parameters as unknown as Schema.Codec<unknown>)(i);
    if (ok) expect(decode).not.toThrow();
    else expect(decode).toThrow();
  });

  test("defaults: 20 rows, alleenVrij off, the handler runs through the tool", async () => {
    const many = Array.from({ length: 30 }, (_, n) => feature({ id: `id${n}` }));
    const r = (await runDriven(callE("ndw_charging", { bbox: BOX }), { route: routes(many) })) as unknown as Result;
    expect(r.locaties).toHaveLength(20);
    expect(r.aantal).toBe(30);
  });
});

describe("ndw_charging: more than one page", () => {
  const f = (id: string, lon = 4.475, lat = 51.92) => feature({ id, lon, lat });
  /** `n` locations spread over the box, so its quarters each hold fewer. */
  const spread = (n: number) => Array.from({ length: n }, (_, i) => f(`n${i}`, 4.4701 + (i % 50) * 0.0001975, 51.9101 + Math.floor(i / 50) * 0.0004));

  test("a box over 1 000 locations is asked again in four quarters, without a cursor", async () => {
    const r = await ask({ bbox: BOX, limit: 1 }, routes(spread(2400)));
    expect(r.aantal).toBe(2400);
    expect(r.let).toBeUndefined();
    expect(dotnlCalls()).toHaveLength(5);
    expect(dotnlCalls().slice(1).map((u) => new URL(u).searchParams.get("bbox")).sort()).toEqual(["4.47,51.91,4.475,51.92", "4.47,51.92,4.475,51.93", "4.475,51.91,4.48,51.92", "4.475,51.92,4.48,51.93"]);
  });

  test("a location on the shared edge of two quarters counts once", async () => {
    const r = await ask({ bbox: BOX }, routes([...spread(1200), f("edge", 4.475, 51.92)]));
    expect(r.aantal).toBe(1201);
  });

  test("exactly 1 000 with that total is one request", async () => {
    const r = await ask({ bbox: BOX }, routes(spread(1000)));
    expect(dotnlCalls()).toHaveLength(1);
    expect(r.let).toBeUndefined();
  });

  test("without a total a full page is split too", async () => {
    const r = await ask({ bbox: BOX }, routes(spread(1500), { header: false }));
    expect(r.aantal).toBe(1500);
    expect(dotnlCalls()).toHaveLength(5);
    expect(r.let).toBeUndefined();
  });

  test("more than 10 000 locations fails after the first page", async () => {
    const e = await failure({ bbox: BOX }, routes([f("a")], { total: 10_001 }));
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).message).toMatch(/10001/);
    expect((e as ToolInputError).hint).toMatch(/smaller/);
    expect(dotnlCalls()).toHaveLength(1);
  });

  test("fewer than the total: rows kept with an incomplete note that names both numbers", async () => {
    const r = await ask({ bbox: BOX }, routes([f("a")], { total: 5 }));
    expect(ids(r)).toEqual(["a"]);
    expect(r.let?.join(" ")).toMatch(/incomplete.*1 of 5/i);
  });

  test.each<[string, Upstream, RegExp]>([
    ["with a total", {}, /incomplete.*1000 of 1500/i],
    ["without one", { header: false }, /incomplete.*1000.*no total/i],
  ])("more than 1 000 on one spot %s cannot be split: the splitting stops", async (_name, o, note) => {
    const spot = Array.from({ length: 1500 }, (_, i) => f(`s${i}`, 4.4711, 51.9111));
    const r = await ask({ bbox: BOX, limit: 1 }, routes(spot, o));
    expect(r.aantal).toBe(1000);
    expect(r.let?.join(" ")).toMatch(note);
    expect(dotnlCalls().length).toBeLessThanOrEqual(60);
  });
});

describe("ndw_charging: filters", () => {
  const mixed = [
    feature({ id: "split", av: [{ w: 150_000, vrij: 0, totaal: 2, type: "IEC_62196_T2_COMBO" }, { w: 11_000, vrij: 2, totaal: 2 }] }),
    feature({ id: "both", av: [{ w: 50_000, vrij: 1, totaal: 2, type: "CHADEMO" }, { w: 11_000, vrij: 1, totaal: 4 }] }),
    feature({ id: "junk", av: [{ w: 120_000_000, vrij: 1 }] }),
  ];

  test("minKw and alleenVrij must hold on the same connector row; only matching rows are shown and counted", async () => {
    const r = await ask({ bbox: BOX, minKw: 50, alleenVrij: true }, routes(mixed));
    expect(ids(r)).toEqual(["both"]);
    expect(r.locaties[0]?.aansluitingen.map((a) => a.type)).toEqual(["CHAdeMO"]);
    expect(r).toMatchObject({ aantal: 1, totaalInGebied: 3, totalen: { aansluitingen: 2, vrij: 1 } });
  });

  test("minKw leaves unknown power out, and says so", async () => {
    const r = await ask({ bbox: BOX, minKw: 1 }, routes(mixed));
    expect(ids(r).sort()).toEqual(["both", "split"]);
    expect(r.let?.join(" ")).toMatch(/unknown power/);
    expect((await ask({ bbox: BOX }, routes(mixed))).let).toBeUndefined();
    expect((await ask({ bbox: BOX, minKw: 1 }, routes([feature({ id: "a" })]))).let).toBeUndefined();
  });

  test("alleenVrij alone", async () => {
    const r = await ask({ bbox: BOX, alleenVrij: true }, routes([feature({ id: "a", av: [{ vrij: 0 }] }), feature({ id: "b" })]));
    expect(ids(r)).toEqual(["b"]);
    expect(r.totaalInGebied).toBe(2);
  });

  test("no matches: totaalInGebied tells the difference", async () => {
    const r = await ask({ bbox: BOX, minKw: 300 });
    expect(r).toMatchObject({ aantal: 0, totaalInGebied: 12, totalen: { aansluitingen: 0, vrij: 0 }, locaties: [] });
  });
});

describe("ndw_charging: duplicates", () => {
  const twin = (o: Partial<F> = {}): F => ({ id: "old", cpo: "TCB", address: "14 Zoutmanstraat", updated: "2026-12-22T07:00:00Z", ...o });
  const base: F = { id: "new", cpo: "VLN", address: "Zoutmanstraat 14", updated: "2026-12-22T09:00:00Z" };
  const flag = async (list: F[]) => Object.fromEntries((await ask({ bbox: BOX }, routes(list.map(feature)))).locaties.map((l) => [l.id, l.mogelijkDubbelVan]));

  test.each<[string, F, string | null]>([
    ["same words in another order, another operator", twin(), "new"],
    ["within 25 m", twin({ lat: 51.92 + 24 * M_LAT }), "new"],
    ["over 25 m", twin({ lat: 51.92 + 27 * M_LAT }), null],
    ["same operator", twin({ cpo: "VLN" }), null],
    ["another total", twin({ av: [{ totaal: 4 }] }), null],
    ["another connector type", twin({ av: [{ type: "CHADEMO" }] }), null],
    ["another address", twin({ address: "Zoutmanstraat 16" }), null],
  ])("%s", async (_name, other, want) => {
    expect(await flag([other, base])).toEqual({ old: want, new: null });
  });

  test("each newer location is used once", async () => {
    const got = await flag([base, twin(), twin({ id: "older", updated: "2026-12-21T07:00:00Z" })]);
    expect(got).toEqual({ new: null, old: "new", older: null });
  });

  test("the fixture's TotalEnergies/Velian pair is flagged, never dropped: the older status points at the newer", async () => {
    const r = await ask();
    expect(r.aantal).toBe(12);
    const flagged = r.locaties.filter((l) => l.mogelijkDubbelVan !== null);
    expect(flagged.map((l) => [l.id, l.mogelijkDubbelVan])).toEqual([["NL-VLN-89262329", "NL-TCB-DBEC9AAF-0FC8-49F2-932B-169975FD126A"]]);
  });

  test("the note and totalen.mogelijkDubbel appear only when the newer twin matches too", async () => {
    const pair = [feature(twin({ av: [{ vrij: 1 }] })), feature({ ...base, av: [{ vrij: 0 }] })];
    const all = await ask({ bbox: BOX }, routes(pair));
    expect(all.totalen.mogelijkDubbel).toEqual({ locaties: 1, aansluitingen: 2, vrij: 1 });
    expect(all.let?.join(" ")).toMatch(/twice/);
    const free = await ask({ bbox: BOX, alleenVrij: true }, routes(pair));
    expect(free.totalen.mogelijkDubbel).toBeUndefined();
    expect(free.let).toBeUndefined();
    expect(free.locaties[0]?.mogelijkDubbelVan).toBe("new");
  });
});

describe("ndw_charging: order, notes, areas", () => {
  test("without bij: highest kW, then most free, then id; unknown power last", async () => {
    const r = await ask(
      { bbox: BOX },
      routes([
        feature({ id: "unknown", av: [{ w: 0, vrij: 9 }] }),
        feature({ id: "b", av: [{ w: 11_000, vrij: 1 }] }),
        feature({ id: "a", av: [{ w: 11_000, vrij: 1 }] }),
        feature({ id: "free", av: [{ w: 11_000, vrij: 2 }] }),
        feature({ id: "fast", av: [{ w: 150_000, vrij: 0 }] }),
      ]),
    );
    expect(ids(r)).toEqual(["fast", "free", "a", "b", "unknown"]);
  });

  test("a status older than 3 days is noted", async () => {
    const r = await ask({ bbox: BOX }, routes([feature({ id: "a", updated: "2026-12-19T19:00:00Z" }), feature({ id: "b" })]));
    expect(r.let?.join(" ")).toMatch(/1 location.*older than 3 days/);
    expect((await ask({ bbox: BOX }, routes([feature({ id: "b" })]))).let).toBeUndefined();
  });

  test("bij: within km (default 1), nearest first by unrounded metres, with the place used", async () => {
    const at = 51.921478;
    const list = [feature({ id: "far", lat: at + 1100 * M_LAT, lon: 4.475165 }), feature({ id: "b", lat: at + 20.4 * M_LAT, lon: 4.475165 }), feature({ id: "a", lat: at + 19.6 * M_LAT, lon: 4.475165 })];
    const r = await ask({ bij: "Zoutmanstraat 14, Rotterdam" }, routes(list));
    expect(r.bij).toEqual({ naam: "Zoutmanstraat 14, 3012EV Rotterdam", km: 1 });
    expect(r.locaties.map((l) => [l.id, l.afstandM])).toEqual([
      ["a", 20],
      ["b", 20],
    ]);
    expect(r.totaalInGebied).toBe(2);
    expect((await ask({ bij: "Zoutmanstraat 14, Rotterdam", km: 2 }, routes(list))).totaalInGebied).toBe(3);
  });

  test("gebied: everything inside the outline, not the whole box", async () => {
    // triangle: its box holds "out", the outline does not
    const wkt = "POLYGON((4.47 51.91,4.48 51.91,4.47 51.93,4.47 51.91))";
    const list = [feature({ id: "in", lat: 51.912, lon: 4.471 }), feature({ id: "out", lat: 51.928, lon: 4.478 })];
    const r = await ask({ gebied: "Testdam" }, routes(list, { wkt }));
    expect(r.gebied).toEqual({ naam: "Gemeente Testdam", type: "gemeente" });
    expect(ids(r)).toEqual(["in"]);
    expect(r.totaalInGebied).toBe(1);
  });
});

describe("ndw_charging: cache and upstream", () => {
  test("a second call within a minute is a cache hit, also with other filters and a box that rounds the same", async () => {
    await runDriven(
      Effect.gen(function* () {
        yield* chargingAt(input({ bbox: BOX }), NOW);
        yield* chargingAt(input({ bbox: [4.47001, 51.91001, 4.47999, 51.92999], minKw: 50 }), NOW);
      }),
      { route: routes() },
    );
    expect(dotnlCalls()).toEqual([`https://dotnl.ndw.nu${PATH}?bbox=4.47,51.91,4.48,51.93`]);
  });

  test("after the TTL a failing upstream answers with the stored rows and their fetch time", async () => {
    let down = false;
    const route: Route = (u, c) => (down ? text("oops", 500) : routes()(u, c));
    const [first, second] = await runDriven(
      Effect.gen(function* () {
        const a = yield* drive(chargingAt(input({ bbox: BOX }), NOW));
        down = true;
        yield* TestClock.adjust("2 minutes");
        const b = yield* drive(chargingAt(input({ bbox: BOX }), NOW));
        return [a, b];
      }),
      { route },
    );
    expect(second).toEqual(first as never);
    expect(dotnlCalls().length).toBeGreaterThan(1);
  });

  test.each<[string, Route]>([
    ["HTTP 500", () => text("boom", 500)],
    ["a body that is no feature collection", () => json({ code: "X" })],
    ["no JSON", () => text("<html>", 200, "text/html")],
  ])("%s is an upstream error", async (_name, route) => {
    const e = await failure({ bbox: BOX }, route);
    expect(e).toBeInstanceOf(UpstreamError);
  });
});
