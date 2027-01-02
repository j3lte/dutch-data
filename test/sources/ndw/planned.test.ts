import { describe, expect, test } from "bun:test";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { tools } from "../../../src/sources/ndw/tools.ts";
import { source } from "../../../src/sources/ndw/index.ts";
import { dayEnd } from "../../../src/sources/ndw/planned.ts";
import { json, type Route, runDriven, runTest, world } from "../../support/effect.ts";
import { fixtureXml, gz } from "./helpers.ts";

// fixture (live 2026-12-18): Leeuwarden focusflitser 2027-01-15 09-10Z AlertC 31536; Breda avondvierdaagse
// 2027-05-24..27; Katwijk works 2026-11-09..2027-01-22 (posList only); Groningen event 2026-12-19 16-21Z AlertC 14436
const LEEUW = "AND01_49A3782C759A4D9295C2CF0DB6C3AF4A";
const BREDA = "AND01_5B905C1FA21D4159826903D420FE7760";
const KATWIJK = "NDW03_643494_c22db";
const GRON = "NDW03_642738_e43c2";

const vild: Route = (u) =>
  u.pathname.endsWith("/vild/MapServer/1/query")
    ? json({
        features: [
          { attributes: { loc_nr: 31536, roadnumber: "N355", roadname: " ", first_name: "Leeuwarden", secnd_name: "x" }, geometry: { x: 5.8, y: 53.2 } },
          { attributes: { loc_nr: 14436, roadnumber: "N360", roadname: " ", first_name: "Garmerwolde", secnd_name: "x" }, geometry: { x: 6.6, y: 53.2 } },
        ],
        exceededTransferLimit: false,
      })
    : undefined;
const pdok: Route = (u) => (u.hostname === "api.pdok.nl" ? json({ response: { numFound: 1, docs: [{ type: "woonplaats", weergavenaam: "Katwijk", centroide_ll: "POINT(4.40 52.20)" }] } }) : undefined);
const feed: Route = (u) => (u.pathname === "/planningsfeed_wegwerkzaamheden_en_evenementen.xml.gz" ? gz(fixtureXml("planned.xml")) : undefined);
const routes: Route = (u, c) => feed(u, c) ?? vild(u, c) ?? pdok(u, c);

const run = source.commands?.get("roadworks-planned")?.run;
type Row = Record<string, unknown>;

async function planned(args: string[]): Promise<{ aantal: number; rijen: Row[] } & Row> {
  if (!run) throw new Error("no command");
  return JSON.parse(await runDriven(run(args, "json"), { route: routes }));
}
const ids = (r: { rijen: Row[] }) => r.rijen.map((x) => x.id);

describe("dutch-data ndw roadworks-planned", () => {
  test("CLI only: a command, never an MCP tool", () => {
    expect(run).toBeDefined();
    expect(tools.some((t) => t.name.includes("planned") || t.name.includes("roadworks"))).toBe(false);
  });

  test("a period: situations overlapping it, by start; VILD names; beheerder, opmerking, local times", async () => {
    const r = await planned(["--van", "2026-12-19", "--tot", "2027-02-01"]);
    expect(ids(r)).toEqual([KATWIJK, GRON, LEEUW]);
    expect(r.rijen[2]).toMatchObject({ soort: "werk", weg: "N355", van: "Leeuwarden", beheerder: "Gemeente Leeuwarden", start: "2027-01-15T10:00:00+01:00", eind: "2027-01-15T11:00:00+01:00" });
    expect(r.rijen[1]).toMatchObject({ soort: "evenement", weg: "N360" });
    expect(r.rijen[0]).toMatchObject({ weg: null, beheerder: "Gemeente Katwijk" });
    expect(String(r.bron)).toMatch(/^NDW planningsfeed wegwerkzaamheden en evenementen/);
  });

  test("--weg (any spelling), --soort, --zoek, --limit", async () => {
    expect(ids(await planned(["--van", "2026-12-01", "--tot", "2027-12-31", "--weg", "n0355"]))).toEqual([LEEUW]);
    expect(ids(await planned(["--van", "2026-12-01", "--tot", "2027-12-31", "--soort", "evenement"]))).toEqual([GRON, BREDA]);
    expect(ids(await planned(["--van", "2026-12-01", "--tot", "2027-12-31", "--zoek", "breda"]))).toEqual([BREDA]);
    const r = await planned(["--van", "2026-12-01", "--tot", "2027-12-31", "--limit", "1"]);
    expect([r.aantal, r.rijen.length]).toEqual([4, 1]);
  });

  test("--bij: within --km (default 10), nearest first", async () => {
    const r = await planned(["--van", "2026-12-01", "--tot", "2027-12-31", "--bij", "Katwijk"]);
    expect(r.bij).toMatchObject({ naam: expect.any(String) });
    expect(ids(r)).toEqual([KATWIJK]);
    expect(typeof r.rijen[0]?.afstandKm).toBe("number");
  });

  test("--json prints one row per line; the feed is read once per hour", async () => {
    if (!run) throw new Error("no command");
    const out = await runDriven(
      Effect.flatMap(run(["--van", "2026-12-01", "--tot", "2027-12-31"], "ndjson"), (first) => Effect.map(run(["--van", "2026-12-01", "--tot", "2027-12-31"], "ndjson"), () => first)),
      { route: routes },
    );
    expect(out.split("\n").map((l) => JSON.parse(l).id)).toEqual([KATWIJK, GRON, LEEUW, BREDA]);
    expect(world().calls.filter((c) => c.url.includes("planningsfeed"))).toHaveLength(1);
  });

  test("default period: now until 14 days ahead", async () => {
    if (!run) throw new Error("no command");
    const r = await runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-18T12:00:00Z"));
        const fiber = yield* Effect.forkChild(run([], "json"));
        for (let i = 0; i < 20; i++) yield* TestClock.adjust("1 second");
        return JSON.parse(yield* Fiber.join(fiber)) as { rijen: Row[] };
      }),
      { route: routes, clock: "test" },
    );
    expect(ids(r)).toEqual([KATWIJK, GRON]);
  });

  test("--tot is inclusive up to local midnight, on DST days too", () => {
    expect(dayEnd("2026-10-25")).toBe(Date.parse("2026-10-26T00:00:00+01:00"));
    expect(dayEnd("2027-03-28")).toBe(Date.parse("2027-03-29T00:00:00+02:00"));
  });

  test("--tot before --van, --km without --bij, and --km 0 are errors, not an empty answer", async () => {
    if (!run) throw new Error("no command");
    await expect(runDriven(run(["--van", "2027-02-01", "--tot", "2027-01-01"], "json"), { route: routes })).rejects.toThrow(/--tot .* before --van/);
    await expect(runDriven(run(["--km", "5"], "json"), { route: routes })).rejects.toThrow(/--km only works with --bij/);
    await expect(runDriven(run(["--bij", "Katwijk", "--km", "0"], "json"), { route: routes })).rejects.toThrow(/--km is more than 0/);
  });

  test("bad flags are a ToolInputError with the usage; --help prints it", async () => {
    if (!run) throw new Error("no command");
    await expect(runDriven(run(["--van", "gisteren"], "json"), { route: routes })).rejects.toThrow(/YYYY-MM-DD/);
    await expect(runDriven(run(["--onzin"], "json"), { route: routes })).rejects.toThrow(/unknown option --onzin/);
    expect(await runDriven(run(["--help"], "json"), { route: routes })).toMatch(/^dutch-data ndw roadworks-planned/);
  });
});

describe("dutch-data ndw roadworks-planned: url", () => {
  test("one url after bron, also when nothing matches", async () => {
    const r = await planned(["--van", "2026-12-19", "--tot", "2027-02-01"]);
    expect(r.url).toBe("https://docs.ndw.nu/producten/situatieberichten-v3/werkzaamheden-evenementen/");
    expect(Object.keys(r).indexOf("url")).toBe(Object.keys(r).indexOf("bron") + 1);
    const none = await planned(["--van", "2026-12-01", "--tot", "2027-12-31", "--zoek", "bestaatniet"]);
    expect(none.aantal).toBe(0);
    expect(none.url).toBe("https://docs.ndw.nu/producten/situatieberichten-v3/werkzaamheden-evenementen/");
  });
});

describe("roadworks-planned: stored rows", () => {
  test("rows stored under the old classification (planned:v1) are not served", async () => {
    if (!run) throw new Error("no command");
    const stored = await runDriven(
      Effect.gen(function* () {
        yield* run(["--van", "2026-12-01", "--tot", "2027-12-31"], "json");
        const store = yield* CacheStore;
        return [yield* store.get("ndw", "planned:v1"), yield* store.get("ndw", "planned:v2")];
      }),
      { route: routes },
    );
    expect(stored.map((x) => x !== undefined && x !== null)).toEqual([false, true]);
  });
});
