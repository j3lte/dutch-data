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
  onduidelijk?: Obj[];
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

const GARAGES = [
  "Garage Berlijnplein",
  "Garage Galgenwaard (Utrecht)",
  "Garage Hoog Catharijne P2 (Utrecht)",
  "Garage Jaarbeurs",
  "Garage Stationsplein",
  "Garage Vaartsche Rijn",
  "Gemeentegarage P2",
  "Kop van Lombok",
  "Morgen pas dicht",
];

function byAreaId(r: Result, areaId: string): Obj | undefined {
  return r.gebieden.find((g) => g.areaId === areaId);
}

function areaQuery(dataset: string): string {
  return new URL(world().calls.find((c) => c.url.includes(`/${dataset}.json`))?.url ?? "").searchParams.get("$where") ?? "";
}

const SCOPE = "(areamanagerid in ('344','2590') OR starts_with(areaid, '344\\_') OR starts_with(areaid, '344-'))";

describe("rdw_parking garages", () => {
  test("registered garages, those under general parking, operators' and a municipal company's, sorted by name", async () => {
    const r = await parking({ gemeente: "utrecht" });
    expect(r.gemeente).toEqual({ naam: "Utrecht", areamanagerid: "344" });
    expect(r.gebieden.map((g) => g.naam)).toEqual(GARAGES);
    expect(r.totaal).toBe(9);
    expect(r.afgekapt).toBeUndefined();
    expect(byAreaId(r, "344_GALG")).toEqual({ areaId: "344_GALG", naam: "Garage Galgenwaard (Utrecht)", gebruik: "GARAGEP", capaciteit: 1008, laadpunten: 0, maxHoogteCm: 200, lat: 52.0780792, lon: 5.1470599, actief: true, einde: null, exploitant: "Q-Park Nederland BV", ookAls: null });
    expect(r.noot).toContain("Coordinates come from RDW's garage list, last updated 2025-03-03: garages not on it have none.");
    expect(r.bron).toContain("https://opendata.rdw.nl/d/t5pc-eb34");
  });

  test("a PARKEREN garage is listed with its capacity, also when only areadesc says it is one", async () => {
    const r = await parking({ gemeente: "Utrecht" });
    expect(byAreaId(r, "KVL")).toMatchObject({ naam: "Kop van Lombok", gebruik: "PARKEREN", capaciteit: 240 });
    expect(byAreaId(r, "BERLIJN")).toMatchObject({ naam: "Garage Berlijnplein", capaciteit: 600 });
  });

  test("the area's own id is dropped from the front of its name", async () => {
    const r = await parking({ gemeente: "Utrecht" });
    expect(byAreaId(r, "GAR7")?.naam).toBe("Garage Vaartsche Rijn");
  });

  test("a municipal company's garage and an operator's that the garage list lacks are included", async () => {
    const r = await parking({ gemeente: "Utrecht" });
    expect(byAreaId(r, "344_NEW")).toMatchObject({ capaciteit: 450, lat: null, exploitant: "Q-Park Nederland BV" });
    expect(r.gebieden.map((g) => g.exploitant)).toContain("Parkeren Utrecht BV");
  });

  test("not listed: another gemeente's row with this id as prefix, and what only the garage list has", async () => {
    const r = await parking({ gemeente: "Utrecht", ookBeeindigd: true });
    const ids = r.gebieden.map((g) => g.areaId);
    expect(ids).not.toContain("344_VREEMD");
    expect(ids).not.toContain("344_OLD");
  });

  test("a lot, P+R areas and a test row are left out and counted; an unclear name is listed apart", async () => {
    const r = await parking({ gemeente: "Utrecht" });
    expect(r.noot).toContain("Left out: 1 lot, 2 P+R, 1 test row (PARKEREN areas that are no garage); soort alle lists them.");
    expect(r.noot).toContain("1 area under general parking (PARKEREN) does not say whether it is a garage: see `onduidelijk`; it is not in `totaal`.");
    expect(r.onduidelijk).toEqual([{ areaId: "STADH", naam: "Stadhuis", capaciteit: 90, maxHoogteCm: 200, einde: null, exploitant: "Utrecht" }]);
  });

  test("an ended area with an unclear name: only with ookBeeindigd, in onduidelijk with its end date", async () => {
    expect((await parking({ gemeente: "Utrecht" })).onduidelijk?.map((u) => u.areaId)).toEqual(["STADH"]);
    const r = await parking({ gemeente: "Utrecht", ookBeeindigd: true });
    expect(r.onduidelijk?.map((u) => [u.areaId, u.einde])).toEqual([["PLEIN", "2022-06-30"], ["STADH", null]]);
  });

  test("a garage that only the old garage list has is named in the note, not listed", async () => {
    const r = await parking({ gemeente: "Utrecht" });
    // 344_OLD is there too, but the registry has that garage (Stationsplein) under a new id
    expect(r.noot).toContain("RDW's garage list also names Garage Verdwenen (Utrecht): not in the registry under that name (closed or renamed).");
    expect(r.gebieden.map((g) => g.areaId)).not.toContain("344_WEG");
    expect((await parking({ gemeente: "Utrecht", soort: "alle" })).noot).toContain("Garage Verdwenen");
    expect((await parking({ gemeente: "Utrecht", soort: "parkride" })).noot).not.toContain("Garage Verdwenen");
    expect((await parking({ gemeente: "Q-Park Nederland BV" })).noot ?? "").not.toContain("Garage Verdwenen");
  });

  test("double registrations of a site are one row, with the capacity's row kept and coordinates filled in", async () => {
    const r = await parking({ gemeente: "Utrecht" });
    expect(byAreaId(r, "PBU1")).toMatchObject({ naam: "Garage Jaarbeurs", capaciteit: 900, lat: 52.085, lon: 5.105, ookAls: "JBPARK" });
    expect(byAreaId(r, "JBPARK")).toBeUndefined();
    expect(r.noot).toContain(
      "1 double registration of a site was merged (`ookAls`). A site registered under two different names can still be listed twice, so summed capacities are an upper estimate.",
    );
  });

  test("an ended registration is never merged", async () => {
    const r = await parking({ gemeente: "Utrecht", ookBeeindigd: true });
    expect(byAreaId(r, "GALGOUD")).toMatchObject({ actief: false, ookAls: null });
    expect(byAreaId(r, "344_GALG")?.ookAls).toBeNull();
  });

  test("an operator asked by itself: garages with one name in two gemeenten stay two rows", async () => {
    const r = await parking({ gemeente: "2448" });
    expect(r.gebieden.filter((g) => g.naam === "Garage Centrum").map((g) => [g.areaId, g.ookAls])).toEqual([["363_CENTR", null], ["599_CENTR", null]]);
    expect(r.noot ?? "").not.toContain("merged");
  });

  test("an operator asked by itself: no prefix", async () => {
    await parking({ gemeente: "Interparking" });
    expect(areaQuery("mz4f-59fw")).toBe("areamanagerid in ('2449') AND usageid in ('GARAGEP','PARKEREN')");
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

  test("the queries: one scope for areas and garage list, the joins per (manager, areaid) pair", async () => {
    await parking({ gemeente: "Utrecht" });
    expect(areaQuery("mz4f-59fw")).toBe(`${SCOPE} AND usageid in ('GARAGEP','PARKEREN')`);
    expect(areaQuery("t5pc-eb34")).toBe(SCOPE);
    for (const ds of ["b3us-f26s", "adw6-9hsg"]) {
      const w = areaQuery(ds);
      expect(w).toContain("(areamanagerid = '344' AND areaid in (");
      expect(w).toContain("(areamanagerid = '2449' AND areaid in ('344_P2'))");
      expect(w).toContain("(areamanagerid = '2448' AND areaid in ('344_NEW','344_GALG'))");
      expect(w).not.toContain("344_VREEMD");
      expect(w).toContain(" OR ");
    }
  });

  test("one request per dataset: managers, areas, garage list, then the two joins", async () => {
    await parking({ gemeente: "Utrecht" });
    expect(dataCalls().sort()).toEqual(["2uc2-nnv3", "adw6-9hsg", "b3us-f26s", "mz4f-59fw", "t5pc-eb34"]);
  });

  test("a gebied that ended is listed with ookBeeindigd, flagged inactive with its end date", async () => {
    const r = await parking({ gemeente: "Utrecht", ookBeeindigd: true });
    expect(r.gebieden.filter((g) => ["GISTEREN", "MORGEN", "OUD"].includes(String(g.areaId))).map((g) => [g.areaId, g.actief, g.einde])).toEqual([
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

  test("limit cuts the list after merging and says so", async () => {
    const r = await parking({ gemeente: "Utrecht", limit: 2 });
    expect(r.gebieden).toHaveLength(2);
    expect(r.totaal).toBe(9);
    expect(r.afgekapt).toBe(true);
  });
});

describe("rdw_parking soorten", () => {
  test("parkride: P+R areas, also from general parking, doubles merged; no garage list, no coordinate note", async () => {
    const r = await parking({ gemeente: "Utrecht", soort: "parkride" });
    expect(r.gebieden.map((g) => [g.areaId, g.gebruik, g.capaciteit, g.ookAls])).toEqual([
      ["UITHOF", "PARKRIDE", 500, "PRUIT"],
      ["PRPAP", "PARKEREN", 700, null],
    ]);
    expect(r.totaal).toBe(2);
    expect(dataCalls()).not.toContain("t5pc-eb34");
    expect(r.bron).not.toContain("https://opendata.rdw.nl/d/t5pc-eb34");
    expect(r.onduidelijk).toBeUndefined();
    expect(r.noot).toContain("1 area under general parking (PARKEREN) does not say whether it is a garage; soort garage lists it.");
    expect(r.noot).toContain("Left out: 1 lot, 4 garages, 1 test row (PARKEREN areas that are no P+R)");
    expect(r.noot).not.toContain("Coordinates");
    expect(areaQuery("mz4f-59fw")).toBe(`${SCOPE} AND usageid in ('PARKRIDE','PARKEREN')`);
  });

  test("vergunning covers VERGUNP and VERGUNZ, usage returned raw; a gebied row missing means open", async () => {
    const r = await parking({ gemeente: "344", soort: "vergunning" });
    expect(r.gebieden.map((g) => [g.areaId, g.gebruik, g.actief])).toEqual([["V1", "VERGUNP", true], ["Z1", "VERGUNZ", true]]);
    expect(r.noot).toBeUndefined();
    expect(areaQuery("mz4f-59fw")).toBe(`${SCOPE} AND usageid in ('VERGUNP','VERGUNZ')`);
  });

  test("alle: no usage filter, every usage id returned raw, nothing merged or left out", async () => {
    const r = await parking({ gemeente: "Utrecht", soort: "alle" });
    const usages = new Set(r.gebieden.map((g) => g.gebruik));
    expect([...usages].sort()).toEqual(["GARAGEP", "PARKEREN", "PARKRIDE", "VERGUNP", "VERGUNZ"]);
    expect(r.gebieden.every((g) => g.ookAls === null)).toBe(true);
    expect(byAreaId(r, "JBPARK")).toBeDefined();
    expect(byAreaId(r, "LOT")).toBeDefined();
    expect(r.noot).not.toContain("upper estimate");
    expect(r.onduidelijk).toBeUndefined();
    expect(r.noot).toContain("a site can be listed more than once");
    expect(areaQuery("mz4f-59fw")).toBe(SCOPE);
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
