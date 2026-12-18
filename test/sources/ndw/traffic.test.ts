import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { json, type Route, runTest, world } from "../../support/effect.ts";
import { callE, feeds } from "./helpers.ts";

/** VILD as of 2026-12-18 for the fixture's codes, with 7952 moved to the A2 to give one jam two roads; 7205 unknown. */
const VILD: Record<number, [string, string]> = {
  9398: ["A50", "Grijsoord"],
  9390: ["A50", "Heteren"],
  7956: ["A2", "Empel"],
  7952: ["A59", "Rosmalen"],
  7000: ["A1", "Watergraafsmeer"],
  8327: ["A27", "Noordeloos"],
  8321: ["A27", "Hoornaar"],
  7201: ["A10", "A10 vanuit Amstel"],
  7194: ["A10", "Coenplein"],
};

const vild: Route = (u) => {
  if (!u.pathname.endsWith("/vild/MapServer/1/query")) return undefined;
  const features = Object.entries(VILD).map(([c, [weg, naam]]) => ({ attributes: { loc_nr: Number(c), roadnumber: weg, roadname: " ", first_name: naam, secnd_name: "x" }, geometry: { x: 5, y: 52 } }));
  return json({ features, exceededTransferLimit: false });
};

// Gelderland, roughly: holds the A50 jam at Grijsoord (51.95, 5.76) and nothing else in the fixture
const GELDERLAND = "POLYGON((5.5 51.8,6.0 51.8,6.0 52.2,5.5 52.2,5.5 51.8))";
const pdok: Route = (u) => {
  if (u.hostname !== "api.pdok.nl") return undefined;
  if (u.searchParams.get("fl")?.includes("geometrie_ll")) return json({ response: { docs: [{ type: "provincie", weergavenaam: "Gelderland", geometrie_ll: GELDERLAND }] } });
  // 's-Hertogenbosch: the A2/A59 jam at 51.7138, 5.3406 is ~4 km away
  return json({ response: { docs: [{ type: "woonplaats", weergavenaam: "'s-Hertogenbosch", centroide_ll: "POINT(5.30 51.69)" }] } });
};

const routes: Route = (u, c) => feeds()(u, c) ?? vild(u, c) ?? pdok(u, c);

type Row = Record<string, unknown>;
async function now(input: Record<string, unknown> = {}): Promise<Record<string, unknown> & { rows: Row[] }> {
  const r: Record<string, unknown> = await runTest(callE("ndw_traffic_now", input), { route: routes });
  return { ...r, rows: r.situaties as Row[] };
}

describe("ndw_traffic_now", () => {
  test("rows: road and place names from VILD, minutes, km, local time; sorted by delay, then start", async () => {
    const r = await now();
    expect(r.totaalLandelijk).toBe(6);
    expect(r.aantal).toBe(6);
    expect(r.bron).toBe("NDW actueel beeld, 2026-12-18T16:39:00+01:00");
    expect(r.rows.map((x) => x.id)).toEqual(["NLRWS_0005607949", "NLRWS_0005608079", "NDW06_7fd789df-1879-48b2-aac8-c219452f2cb2", "RWS10_OBS0000003540", "RWS01_SM1194384_D2_WWA", "RWS01_SM889667_D2_WWA"]);
    expect(r.rows[1]).toMatchObject({ soort: "file", weg: "A50", van: "Grijsoord", tot: "Heteren", richting: "positive", vertragingMin: 25, fileKm: 9.3, sinds: "2026-12-18T15:46:27+01:00", lat: 51.951992, lon: 5.764511 });
    expect(r.rows[1]).not.toHaveProperty("ookWeg");
  });

  test("primary and secondary on different roads: weg is the primary's, ookWeg names the other", async () => {
    const r = await now();
    expect(r.rows[0]).toMatchObject({ weg: "A2", ookWeg: "A59", van: "Empel", tot: "Rosmalen" });
  });

  test("a code VILD doesn't know keeps its row with weg null, and a let says how many", async () => {
    const r = await now();
    expect(r.rows.find((x) => x.id === "RWS01_SM1194384_D2_WWA")).toMatchObject({ weg: null, van: null, soort: "werk" });
    expect(String(r.let)).toMatch(/1 situation.*VILD/);
  });

  test.each([["a012"], ["A2"], [" a 02 "]])("wegnummer %s matches the road key on weg or ookWeg", async (w) => {
    const r = await now({ wegnummer: w });
    expect(r.rows.map((x) => x.id)).toEqual(w === "a012" ? [] : ["NLRWS_0005607949"]);
  });

  test("wegnummer A59 finds the jam through ookWeg", async () => {
    expect((await now({ wegnummer: "A59" })).rows.map((x) => x.id)).toEqual(["NLRWS_0005607949"]);
  });

  test("soort filters; aantal counts after filters, totaalLandelijk before", async () => {
    const r = await now({ soort: "werk" });
    expect(r.rows.map((x) => x.soort)).toEqual(["werk", "werk"]);
    expect(r.aantal).toBe(2);
    expect(r.totaalLandelijk).toBe(6);
  });

  test("provincie keeps the situations inside the province's outline", async () => {
    expect((await now({ provincie: "Gelderland" })).rows.map((x) => x.id)).toEqual(["NLRWS_0005608079"]);
    expect(world().calls.some((c) => c.url.includes("provincie"))).toBe(true);
  });

  test("bij: within 15 km, nearest first, with the distance", async () => {
    const r = await now({ bij: "'s-Hertogenbosch" });
    expect(r.rows.map((x) => x.id)).toEqual(["NLRWS_0005607949"]);
    expect(r.rows[0]?.afstandKm).toBe(3.9);
  });

  test("limit cuts the list, aantal stays the full count", async () => {
    const r = await now({ limit: 2 });
    expect(r.rows).toHaveLength(2);
    expect(r.aantal).toBe(6);
  });

  test("one VILD lookup for the whole feed; a second call within 60 s fetches nothing", async () => {
    await runTest(Effect.flatMap(callE("ndw_traffic_now"), () => callE("ndw_traffic_now", { soort: "file" })), { route: routes });
    const urls = world().calls.map((c) => c.url);
    expect(urls.filter((x) => x.includes("actueel_beeld"))).toHaveLength(1);
    expect(urls.filter((x) => x.includes("/vild/"))).toHaveLength(1);
  });
});
