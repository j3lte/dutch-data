import { describe, expect, test } from "bun:test";
import { stationsLookup } from "../../../src/sources/lucht/stations-tool.ts";
import { runDriven, runDrivenExit, world, type Route } from "../../support/effect.ts";
import { pdokRoute, SEED, stationsRoute } from "./helpers.ts";

const route: Route = (u, c) => pdokRoute(51.9392, 4.4357)(u, c) ?? stationsRoute()(u, c);
const run = (input: Partial<Parameters<typeof stationsLookup>[0]>, r: Route = route) => runDriven(stationsLookup({ limit: 10, ...input }, SEED), { route: r });

describe("lucht_stations", () => {
  test("no filter: every station of the index by number, uniform rows, stoffen as one string, no measurement calls", async () => {
    const r = await run({});
    expect(r.totaal).toBe(5);
    expect(r.stations.map((s) => s.nummer)).toEqual(["NL01491", "NL01493", "NL10404", "NL10636", "NL10938"]);
    expect(r.stations[0]).toEqual({
      nummer: "NL01491",
      naam: "Overschie-A13",
      gemeente: "Rotterdam",
      type: "verkeer",
      organisatie: "DCMR",
      lat: 51.9392,
      lon: 4.4357,
      stoffen: "NO2 PM10",
      afstandKm: null,
    } as never);
    expect(r.bron).toBe("https://api.luchtmeetnet.nl/open_api/stations/<nummer>");
    expect(r.bronvermelding).toBe("bron: www.luchtmeetnet.nl");
    expect(world().calls.some((c) => c.url.includes("/measurements") || c.url.includes("/lki"))).toBe(false);
  });

  test("zoek by part of name, gemeente or number", async () => {
    expect((await run({ zoek: "overschie" })).stations.map((s) => s.nummer)).toEqual(["NL01491"]);
    expect((await run({ zoek: "Rotterdam" })).totaal).toBe(2);
    expect((await run({ zoek: "nl10636" })).stations.map((s) => s.nummer)).toEqual(["NL10636"]);
    expect((await run({ zoek: "bestaatniet" })).totaal).toBe(0);
  });

  test("stof is normalised; O3 filters; an unknown stof lists the valid formulas", async () => {
    expect((await run({ stof: "ozon" })).stations.map((s) => s.nummer)).toEqual(["NL01493", "NL10404", "NL10636"]);
    expect((await run({ stof: "pm2.5" })).stations.map((s) => s.nummer)).toEqual(["NL01493", "NL10636"]);
    expect((await run({ stof: "NO2", type: "verkeer" })).stations.map((s) => s.nummer)).toEqual(["NL01491"]);
    const bad = JSON.stringify(await runDrivenExit(stationsLookup({ limit: 10, stof: "xyz" }, SEED), { route }));
    expect(bad).toContain("unknown stof");
    expect(bad).toContain("NO2, NO, O3, PM10, PM25");
    expect(JSON.stringify(await runDrivenExit(stationsLookup({ limit: 10, stof: "LKI" }, SEED), { route }))).toContain("unknown stof");
  });

  test("bij: nearest first with afstandKm; limit cuts but totaal counts all matches", async () => {
    const r = await run({ bij: "Overschie", limit: 2 });
    expect(r.bij).toMatchObject({ naam: expect.any(String) });
    expect(r.totaal).toBe(4); // NL10404 has no coordinates
    expect(r.stations.map((s) => s.nummer)).toEqual(["NL01491", "NL01493"]);
    expect(r.stations[0]?.afstandKm).toBeLessThan(1);
    expect(r.stations[1]?.afstandKm).toBeGreaterThan(r.stations[0]?.afstandKm ?? 99);
    expect(r.notities?.join(" ")).toContain("without coordinates");
  });

  test("a failing live list: the seed answers with a note", async () => {
    const r = await run({}, () => new Response("down", { status: 404 }));
    expect(r.stations).toHaveLength(5);
    expect(r.notities?.[0]).toContain("unavailable");
  });
});

describe("lucht_stations: a bij place that stands in", () => {
  test("an answer that lacks a word of the question is flagged", async () => {
    const r = await run({ bij: "Nergensweg Overschie" });
    expect(r.bij).toMatchObject({ benadering: true });
  });
});
