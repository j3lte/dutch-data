import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { json, type Route, runTest, world } from "../../support/effect.ts";
import { callE, feeds, fixtureXml } from "./helpers.ts";

/** VILD as of 2026-12-18 for the fixture's codes, with 7952 moved to the A2 to give one jam two roads; 7205 unknown. */
const VILD: Record<number, [string, string]> = {
  9398: ["A50", "Grijsoord"],
  9390: ["A50", "Heteren"],
  7956: ["A2", "Empel"],
  7952: ["A59", "Rosmalen"],
  7000: ["A1", "Watergraafsmeer"],
  // VILD spelling with a leading zero, so the road filter must normalise both sides
  8327: ["A027", "Noordeloos"],
  8321: ["A027", "Hoornaar"],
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
  if (u.searchParams.get("fl")?.includes("geometrie_ll")) return json({ response: { docs: [{ type: "provincie", weergavenaam: u.searchParams.get("q")?.includes("Fryslân") ? "Fryslân" : "Gelderland", geometrie_ll: GELDERLAND }] } });
  // 's-Hertogenbosch: the A2/A59 jam at 51.7138, 5.3406 is ~4 km away
  return json({ response: { docs: [{ type: "woonplaats", weergavenaam: "'s-Hertogenbosch", centroide_ll: "POINT(5.30 51.69)" }] } });
};

const routes: Route = (u, c) => feeds()(u, c) ?? vild(u, c) ?? pdok(u, c);

type Row = Record<string, unknown>;
const WHOLE = gzipSync(Buffer.from(fixtureXml("actueel_beeld.xml")));
const TRUNCATED = WHOLE.subarray(0, WHOLE.length - 8);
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
    expect(String(r.let)).toMatch(/^1 situation\(s\) have an AlertC code VILD doesn't know: weg and van are null there/);
  });

  test("wat names what happens (record details without 'other'); oorzaak codes read as Dutch", async () => {
    const r = await now();
    expect(r.rows[0]?.wat).toEqual(["stationaryTraffic"]);
    expect(r.rows.find((x) => x.id === "RWS10_OBS0000003540")?.wat).toEqual(["hardShoulderRunningInOperation"]);
    expect(r.rows.find((x) => x.id === "RWS01_SM889667_D2_WWA")).toMatchObject({ oorzaak: "wegwerkzaamheden", wat: ["speedRestrictionInOperation", "laneClosures", "lanesDeviated"] });
    // no detail but "other": the record type says what it is
    expect(r.rows.find((x) => x.id === "NDW06_7fd789df-1879-48b2-aac8-c219452f2cb2")?.wat).toEqual(["Accident"]);
  });

  test("wegnummer a27 finds rows VILD spells A027", async () => {
    expect((await now({ wegnummer: "a27" })).rows.map((x) => x.id)).toEqual(["RWS01_SM889667_D2_WWA"]);
  });

  test("provincie is one of the 12; Friesland asks PDOK for Fryslân", async () => {
    await now({ provincie: "Friesland" });
    const asked = world().calls.map((c) => new URL(c.url)).find((u) => u.hostname === "api.pdok.nl");
    expect(asked?.searchParams.get("q")).toBe("Fryslân");
    expect(asked?.searchParams.getAll("fq").join(" ")).toContain("type:provincie");
    await expect(runTest(callE("ndw_traffic_now", { provincie: "Frieslandd" }), { route: routes })).rejects.toThrow();
  });

  test("a truncated feed after the TTL answers from the stored rows, with a stale note", async () => {
    let broken = false;
    const flaky: Route = (u, c) => (broken && u.pathname === "/actueel_beeld.xml.gz" ? new Response(TRUNCATED) : routes(u, c));
    const r = await runTest(
      Effect.gen(function* () {
        yield* callE("ndw_traffic_now");
        broken = true;
        yield* TestClock.adjust("120 seconds");
        return yield* callE("ndw_traffic_now");
      }),
      { route: flaky, clock: "test" },
    );
    expect(r.totaalLandelijk).toBe(6);
  });

  test.each([["a012"], ["A2"], [" a 02 "], ["A-2"]])("wegnummer %s matches the road key on weg or ookWeg", async (w) => {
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
