import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { siteRoads } from "../../../src/sources/ndw/travel.ts";
import { source } from "../../../src/sources/ndw/index.ts";
import { tools } from "../../../src/sources/ndw/tools.ts";
import { json, type Route, runDriven, world } from "../../support/effect.ts";
import { fixtureXml, gz } from "./helpers.ts";

// fixture (live 2026-12-18 17:10, durations edited): A2 MONIBAS 0319 (525 m, 95 s, no normal time) and 0322 (340 m,
// 12 s); RWS08 "N3 9,6 li naar 8,3" with travel time -1 (no data); ABM01 "Muiden - Abcoude via A9" 14 197 m,
// 800.2 s against a normal 590.1 s
const A2_SLOW = "RWS01_MONIBAS_0021hrl0319ra0";
const A2_FAST = "RWS01_MONIBAS_0021hrl0322ra0";
const ABM = "ABM01_SR_1-2.a";

const feeds: Route = (u) => {
  if (u.pathname === "/reistijden_configuratie_meetlocaties.xml.gz") return gz(fixtureXml("reistijden_config.xml"));
  if (u.pathname === "/reistijden_meetgegevens.xml.gz") return gz(fixtureXml("reistijden_data.xml"));
  return undefined;
};
const pdok: Route = (u) => (u.hostname === "api.pdok.nl" ? json({ response: { numFound: 1, docs: [{ type: "woonplaats", weergavenaam: "Weesp", centroide_ll: "POINT(5.10 52.31)" }] } }) : undefined);
const routes: Route = (u, c) => feeds(u, c) ?? pdok(u, c);

const run = source.commands?.get("travel-times")?.run;
type Row = Record<string, unknown>;
async function travel(args: string[]): Promise<{ aantal: number; rijen: Row[] } & Row> {
  if (!run) throw new Error("no command");
  return JSON.parse(await runDriven(run(args, "json"), { route: routes }));
}
const ids = (r: { rijen: Row[] }) => r.rijen.map((x) => x.id);

describe("siteRoads", () => {
  test.each([
    ["0021hrl0319ra0", ["#2"]],
    ["N3 9,6 li naar 8,3", ["N3"]],
    ["Afrit A16 re naar N3", ["A16", "N3"]],
    ["A 325-HOGEWEI", ["A325"]],
    ["Muiden - Abcoude via A9", ["A9"]],
    ["Chaamseweg_N639_N260_O01", ["N639", "N260"]],
    ["GorslaanNZ2", []],
  ])("%s → %p", (name, roads) => {
    expect(siteRoads(name)).toEqual(roads);
  });
});

describe("dutch-data ndw travel-times", () => {
  test("CLI only", () => {
    expect(run).toBeDefined();
    expect(tools.some((t) => t.name.includes("travel"))).toBe(false);
  });

  test("default: segments at least 60 s slower than normal, worst first, with speed and length", async () => {
    const r = await travel([]);
    expect(ids(r)).toEqual([ABM]);
    expect(r.rijen[0]).toMatchObject({ naam: "Muiden - Abcoude via A9", lengteM: 14197, reistijdS: 800, normaalS: 590, vertragingS: 210, snelheidKmu: 63.9, lat: 52.324158, lon: 5.06313 });
    expect(r.bron).toBe("NDW reistijden, 2026-12-18T17:10:00+01:00");
  });

  test("--traag: slower than N km/h, also segments without a normal time; a -1 travel time is no data", async () => {
    expect(ids(await travel(["--traag", "30"]))).toEqual([A2_SLOW]);
    const all = await travel(["--min-delay", "0"]);
    expect(ids(all).sort()).toEqual([A2_FAST, A2_SLOW, ABM].sort());
    expect(all.rijen.find((x) => x.id === A2_SLOW)).toMatchObject({ normaalS: null, vertragingS: null, snelheidKmu: 19.9 });
  });

  test("--traag sorts slowest first, segments without a normal time included", async () => {
    expect(ids(await travel(["--traag", "200"]))).toEqual([A2_SLOW, ABM, A2_FAST]);
  });

  test("--km without --bij, and --km 0, are errors", async () => {
    if (!run) throw new Error("no command");
    await expect(runDriven(run(["--km", "5"], "json"), { route: routes })).rejects.toThrow(/--km only works with --bij/);
    await expect(runDriven(run(["--bij", "Weesp", "--km", "0"], "json"), { route: routes })).rejects.toThrow(/--km is more than 0/);
  });

  test("--weg reads road numbers from segment names (MONIBAS codes by number); --naam; --bij", async () => {
    expect(ids(await travel(["--weg", "a2", "--min-delay", "0"]))).toEqual([A2_SLOW, A2_FAST]);
    expect(ids(await travel(["--weg", "A9", "--min-delay", "0"]))).toEqual([ABM]);
    expect(ids(await travel(["--naam", "abcoude", "--min-delay", "0"]))).toEqual([ABM]);
    const near = await travel(["--bij", "Weesp", "--min-delay", "0"]);
    expect(near.bij).toMatchObject({ naam: expect.any(String) });
    expect(ids(near)).toEqual([ABM]);
    expect(near.rijen[0]?.afstandKm).toBe(3);
  });

  test("the site index is read once (kept 7 days), the measurements once a minute", async () => {
    if (!run) throw new Error("no command");
    await runDriven(Effect.flatMap(run([], "json"), () => run(["--min-delay", "0"], "json")), { route: routes });
    const urls = world().calls.map((c) => c.url);
    expect(urls.filter((u) => u.includes("configuratie"))).toHaveLength(1);
    expect(urls.filter((u) => u.includes("meetgegevens"))).toHaveLength(1);
  });

  test("--help and bad flags", async () => {
    if (!run) throw new Error("no command");
    expect(await runDriven(run(["--help"], "json"), { route: routes })).toMatch(/^dutch-data ndw travel-times/);
    await expect(runDriven(run(["--traag", "snel"], "json"), { route: routes })).rejects.toThrow(/must be a number/);
  });
});

describe("dutch-data ndw travel-times: url", () => {
  test("one url after bron, also when nothing matches", async () => {
    const r = await travel([]);
    expect(r.url).toBe("https://docs.ndw.nu/producten/reistijden/");
    expect(Object.keys(r).indexOf("url")).toBe(Object.keys(r).indexOf("bron") + 1);
    const none = await travel(["--naam", "bestaatniet"]);
    expect(none.aantal).toBe(0);
    expect(none.url).toBe("https://docs.ndw.nu/producten/reistijden/");
  });
});
