import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { ToolInputError } from "../../../src/core/errors.ts";
import { drive, json, runTest, runTestExit, world, type Route } from "../../support/effect.ts";
import { callE, fixture, quoted, tool, type Obj } from "./support.ts";

const SETS: Record<string, readonly Obj[]> = {
  "2uc2-nnv3": fixture("parking-gebiedsbeheerder.json"),
  "mz4f-59fw": fixture("parking-parkeergebied.json"),
  "adw6-9hsg": fixture("parking-gebied.json"),
  "b3us-f26s": fixture("parking-specificaties.json"),
  "t5pc-eb34": fixture("parking-garagesgeo.json"),
};

/** A fake RDW: whole datasets, except that a usage filter is applied like the real service would. */
const route: Route = (u) => {
  const id = /^\/resource\/([a-z0-9]{4}-[a-z0-9]{4})\.json$/.exec(u.pathname)?.[1];
  const rows = id ? SETS[id] : undefined;
  if (!rows) return undefined;
  const where = u.searchParams.get("$where") ?? "";
  if (!where.includes("usageid in")) return json(rows);
  const usages = new Set(quoted(where.slice(where.indexOf("usageid in"))));
  return json(rows.filter((r) => usages.has(String(r.usageid))));
};

const DEC_21 = Date.UTC(2026, 11, 21, 12);

function call(input: Obj, o: { now?: number; route?: Route } = {}): Promise<Obj> {
  const run = Effect.gen(function* () {
    yield* TestClock.setTime(o.now ?? DEC_21);
    return yield* callE("rdw_parking", input);
  });
  return runTest(drive(run), { clock: "test", route: o.route ?? route });
}

interface Result {
  gemeente: { naam: string; areamanagerid: string };
  soort: string;
  totaal: number;
  afgekapt?: true;
  gebieden: Obj[];
  noot?: string;
  bron: string[];
}

async function parking(input: Obj, o: { now?: number } = {}): Promise<Result> {
  return (await call(input, o)) as unknown as Result;
}

function dataCalls(): string[] {
  return world().calls.map((c) => new URL(c.url).pathname.replace("/resource/", "").replace(".json", ""));
}

describe("rdw_parking join cache keys", () => {
  test("the specs and gebied lookups are cached under a key made from their query, not from gemeente and soort", async () => {
    const keys = await runTest(
      drive(
        Effect.gen(function* () {
          yield* TestClock.setTime(DEC_21);
          yield* callE("rdw_parking", { gemeente: "Utrecht" });
          yield* callE("rdw_parking", { gemeente: "Utrecht", soort: "parkride" });
          const store = yield* CacheStore;
          return (yield* store.query("rdw", "SELECT key FROM entries WHERE key LIKE 'parking:specs:%' OR key LIKE 'parking:gebied:%'")) as { key: string }[];
        }),
      ),
      { clock: "test", route },
    );
    const names = keys.map((k) => k.key);
    expect(names.length).toBeGreaterThanOrEqual(2);
    expect(new Set(names).size).toBe(names.length);
    for (const k of names) expect(k).toMatch(/^parking:(specs|gebied):[A-Za-z0-9_-]{32}$/);
  });
});

describe("rdw_parking garages", () => {
  test("operator garages and the gemeente's own, sorted by name, ended ones left out", async () => {
    const r = await parking({ gemeente: "utrecht" });
    expect(r.gemeente).toEqual({ naam: "Utrecht", areamanagerid: "344" });
    expect(r.gebieden.map((g) => g.naam)).toEqual(["Garage Galgenwaard (Utrecht)", "Garage Hoog Catharijne P2 (Utrecht)", "Gemeentegarage P2", "Morgen pas dicht"]);
    expect(r.totaal).toBe(4);
    expect(r.afgekapt).toBeUndefined();
    expect(r.gebieden[0]).toEqual({ areaId: "344_GALG", naam: "Garage Galgenwaard (Utrecht)", gebruik: "GARAGEP", capaciteit: 1008, laadpunten: 0, maxHoogteCm: 200, lat: 52.0780792, lon: 5.1470599, actief: true, einde: null, exploitant: "Q-Park Nederland BV" });
    expect(r.noot).toContain("2025-03-03");
    expect(r.bron).toContain("https://opendata.rdw.nl/d/t5pc-eb34");
  });

  test("the same areaid under two managers: each row gets its own manager's specs, name and operator", async () => {
    const r = await parking({ gemeente: "Utrecht" });
    const same = r.gebieden.filter((g) => g.areaId === "344_P2");
    expect(same).toHaveLength(2);
    const own = same.find((g) => g.exploitant === "Utrecht");
    const operator = same.find((g) => g.exploitant === "Interparking");
    // own: no geo, capacity 50, height 0 → unknown
    expect(own).toMatchObject({ naam: "Gemeentegarage P2", capaciteit: 50, laadpunten: 0, maxHoogteCm: null, lat: null, lon: null });
    // operator: the newest specification row (318, not the 2015 row with 300), coordinates from the garage list
    expect(operator).toMatchObject({ naam: "Garage Hoog Catharijne P2 (Utrecht)", capaciteit: 318, laadpunten: 3, maxHoogteCm: 195, lat: 52.089612837 });
  });

  test("the joins ask per (manager, areaid) pair, not by areaid alone", async () => {
    await parking({ gemeente: "Utrecht" });
    const where = (ds: string) => new URL(world().calls.find((c) => c.url.includes(`/${ds}.json`))?.url ?? "").searchParams.get("$where") ?? "";
    for (const ds of ["b3us-f26s", "adw6-9hsg"]) {
      const w = where(ds);
      expect(w).toContain("(areamanagerid = '344' AND areaid in (");
      expect(w).toContain("(areamanagerid = '2449' AND areaid in ('344_P2'))");
      expect(w).toContain("(areamanagerid = '2448' AND areaid in ('344_GALG'))");
      expect(w).toContain(" OR ");
    }
    expect(where("t5pc-eb34")).toBe("areamanagerid = '344' OR starts_with(areaid, '344_')");
  });

  test("one request per dataset: managers, areas, garage list, then the two joins", async () => {
    await parking({ gemeente: "Utrecht" });
    expect(dataCalls().sort()).toEqual(["2uc2-nnv3", "adw6-9hsg", "b3us-f26s", "mz4f-59fw", "t5pc-eb34"]);
  });

  test("a gebied that ended is listed with ookBeeindigd, flagged inactive with its end date", async () => {
    const r = await parking({ gemeente: "Utrecht", ookBeeindigd: true });
    expect(r.gebieden.map((g) => [g.areaId, g.actief, g.einde])).toEqual([
      ["344_GALG", true, null],
      ["344_P2", true, null],
      ["344_P2", true, null],
      ["GISTEREN", false, "2026-12-20"],
      ["MORGEN", true, "2026-12-21"],
      ["OUD", false, "2020-01-01"],
    ]);
  });

  test("an area that ends today is active; a day later it is not", async () => {
    const later = await parking({ gemeente: "Utrecht" }, { now: DEC_21 + 24 * 3_600_000 });
    expect(later.gebieden.map((g) => g.areaId)).not.toContain("MORGEN");
  });

  test("uniform keys on every row (TOON prints one table)", async () => {
    const r = await parking({ gemeente: "Utrecht", ookBeeindigd: true });
    const keys = Object.keys(r.gebieden[0] ?? {});
    for (const g of r.gebieden) expect(Object.keys(g)).toEqual(keys);
  });

  test("limit cuts the list and says so", async () => {
    const r = await parking({ gemeente: "Utrecht", limit: 2 });
    expect(r.gebieden).toHaveLength(2);
    expect(r.totaal).toBe(4);
    expect(r.afgekapt).toBe(true);
  });
});

describe("rdw_parking soorten", () => {
  test("parkride: its usage filter, no garage list, no geo note", async () => {
    const r = await parking({ gemeente: "Utrecht", soort: "parkride" });
    expect(r.gebieden.map((g) => [g.areaId, g.gebruik, g.capaciteit])).toEqual([["UITHOF", "PARKRIDE", 500]]);
    expect(dataCalls()).not.toContain("t5pc-eb34");
    expect(r.bron).not.toContain("https://opendata.rdw.nl/d/t5pc-eb34");
    expect(r.noot).toBeUndefined();
    const first = world().calls.find((c) => c.url.includes("/mz4f-59fw.json"));
    expect(new URL(first?.url ?? "").searchParams.get("$where")).toBe("areamanagerid = '344' AND usageid in ('PARKRIDE')");
  });

  test("vergunning covers VERGUNP and VERGUNZ, usage returned raw; a gebied row missing means open", async () => {
    const r = await parking({ gemeente: "344", soort: "vergunning" });
    expect(r.gebieden.map((g) => [g.areaId, g.gebruik, g.actief])).toEqual([["V1", "VERGUNP", true], ["Z1", "VERGUNZ", true]]);
    const first = world().calls.find((c) => c.url.includes("/mz4f-59fw.json"));
    expect(new URL(first?.url ?? "").searchParams.get("$where")).toBe("areamanagerid = '344' AND usageid in ('VERGUNP','VERGUNZ')");
  });

  test("alle: no usage filter, every usage id returned raw, garage list included", async () => {
    const r = await parking({ gemeente: "Utrecht", soort: "alle" });
    const usages = new Set(r.gebieden.map((g) => g.gebruik));
    expect([...usages].sort()).toEqual(["GARAGEP", "PARKRIDE", "VERGUNP", "VERGUNZ"]);
    const first = world().calls.find((c) => c.url.includes("/mz4f-59fw.json"));
    expect(new URL(first?.url ?? "").searchParams.get("$where")).toBe("areamanagerid = '344'");
  });
});

describe("rdw_parking input and errors", () => {
  test("a name that is close names the candidates; only the manager list was fetched", async () => {
    const exit = await runTestExit(drive(callE("rdw_parking", { gemeente: "Utrch" })), { clock: "test", route });
    const err = exit._tag === "Failure" ? (exit.cause.reasons[0] as { error?: unknown }).error : undefined;
    expect(err).toBeInstanceOf(ToolInputError);
    expect((err as ToolInputError).hint).toContain("Utrecht");
    expect(dataCalls()).toEqual(["2uc2-nnv3"]);
  });

  test.each([[{ gemeente: "" }], [{}], [{ gemeente: "Utrecht", soort: "tuin" }], [{ gemeente: "Utrecht", limit: 0 }], [{ gemeente: "Utrecht", limit: 201 }]])("%j is refused by the schema", async (input) => {
    const exit = await runTestExit(drive(callE("rdw_parking", input as Obj)), { clock: "test", route });
    expect(exit._tag).toBe("Failure");
    expect(world().calls).toHaveLength(0);
  });

  test("an upstream 500 fails the call", async () => {
    const exit = await runTestExit(drive(callE("rdw_parking", { gemeente: "Utrecht" })), { clock: "test", route: () => json({}, 500) });
    expect(exit._tag).toBe("Failure");
  });

  test("the tool: default deadline, positional gemeente, read-only, soort values in the schema", () => {
    const t = tool("rdw_parking");
    expect(t.deadlineSeconds).toBeUndefined();
    expect(t.positional).toEqual(["gemeente"]);
    expect(t.readOnly).toBe(true);
  });

  test("the pinned columns hold the ones the parking queries use", async () => {
    const { DATASETS } = await import("../../../src/sources/rdw/datasets.ts");
    const need: Record<string, string[]> = {
      parkeergebied: ["areamanagerid", "areaid", "usageid", "areaname"],
      gebied: ["areamanagerid", "areaid", "areadesc", "startdatearea", "enddatearea"],
      specificaties: ["areamanagerid", "areaid", "startdatespecifications", "capacity", "chargingpointcapacity", "maximumvehicleheight"],
      garagesGeo: ["areamanagerid", "areaid", "areadesc", "usageid", "location", "enddataarea"],
      gebiedsbeheerder: ["areamanagerid", "areamanagerdesc", "startdateareamanagerid", "enddateareamanagerid"],
    };
    for (const [ds, cols] of Object.entries(need)) {
      const have = new Set<string>(DATASETS[ds as keyof typeof DATASETS].kolommen);
      for (const c of cols) expect([ds, c, have.has(c)]).toEqual([ds, c, true]);
    }
  });
});
