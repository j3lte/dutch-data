import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { withDeadline } from "../../../src/core/deadline.ts";
import { ToolInputError } from "../../../src/core/errors.ts";
import { entrances } from "../../../src/sources/rdw/parking-geo.ts";
import { drive, json, runTest, runTestExit, world, type Route } from "../../support/effect.ts";
import { callE, fixture, quoted, tool, type Obj } from "./support.ts";

const SETS: Record<string, readonly Obj[]> = {
  "2uc2-nnv3": fixture("parking-gebiedsbeheerder.json"),
  "mz4f-59fw": fixture("parking-parkeergebied.json"),
  "adw6-9hsg": fixture("parking-gebied.json"),
  "b3us-f26s": fixture("parking-specificaties.json"),
  "nsk3-v9n7": fixture("parking-geometrie.json"),
  "c653-u9z2": fixture("parking-ingangen.json"),
  "k3dr-ge3w": fixture("parking-gps.json"),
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
  fout?: string;
  vormenUrl?: string;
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
    expect(byAreaId(r, "344_GALG")).toEqual({ areaId: "344_GALG", naam: "Garage Galgenwaard (Utrecht)", gebruik: "GARAGEP", capaciteit: 1008, laadpunten: 0, maxHoogteCm: 200, lat: 52.078, lon: 5.147, locatie: "ingang", actief: true, einde: null, exploitant: "Q-Park Nederland BV", ookAls: null });
    for (const id of ["nsk3-v9n7", "c653-u9z2", "k3dr-ge3w"]) expect(r.bron).toContain(`https://opendata.rdw.nl/d/${id}`);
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

  test("a municipal company's garage and an operator's without an entrance are included", async () => {
    const r = await parking({ gemeente: "Utrecht" });
    expect(byAreaId(r, "344_NEW")).toMatchObject({ capaciteit: 450, lat: null, exploitant: "Q-Park Nederland BV" });
    expect(r.gebieden.map((g) => g.exploitant)).toContain("Parkeren Utrecht BV");
  });

  test("not listed: another gemeente's row with this id as prefix", async () => {
    const r = await parking({ gemeente: "Utrecht", ookBeeindigd: true });
    const ids = r.gebieden.map((g) => g.areaId);
    expect(ids).not.toContain("344_VREEMD");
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

  test("double registrations of a site are one row, with the capacity's row kept and coordinates filled in", async () => {
    const r = await parking({ gemeente: "Utrecht" });
    expect(byAreaId(r, "PBU1")).toMatchObject({ naam: "Garage Jaarbeurs", capaciteit: 900, lat: 52.085, lon: 5.105, locatie: "ingang", ookAls: "JBPARK" });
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
    // operator: the newest specification row (318, not the 2015 row with 300), its own entrance's newest point
    expect(operator).toMatchObject({ naam: "Garage Hoog Catharijne P2 (Utrecht)", capaciteit: 318, laadpunten: 3, maxHoogteCm: 195, lat: 52.0896 });
  });

  test("the queries: one scope for the areas, the joins per (manager, areaid) pair", async () => {
    await parking({ gemeente: "Utrecht" });
    expect(areaQuery("mz4f-59fw")).toBe(`${SCOPE} AND usageid in ('GARAGEP','PARKEREN')`);
    for (const ds of ["b3us-f26s", "adw6-9hsg"]) {
      const w = areaQuery(ds);
      expect(w).toContain("(areamanagerid = '344' AND areaid in (");
      expect(w).toContain("(areamanagerid = '2449' AND areaid in ('344_P2'))");
      expect(w).toContain("(areamanagerid = '2448' AND areaid in ('344_NEW','344_GALG'))");
      expect(w).not.toContain("344_VREEMD");
      expect(w).toContain(" OR ");
    }
  });

  test("one request per dataset: managers, areas, the two joins, then shapes, entrances and their points", async () => {
    await parking({ gemeente: "Utrecht" });
    expect(dataCalls().sort()).toEqual(["2uc2-nnv3", "adw6-9hsg", "b3us-f26s", "c653-u9z2", "k3dr-ge3w", "mz4f-59fw", "nsk3-v9n7"]);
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
  test("parkride: P+R areas, also from general parking, doubles merged", async () => {
    const r = await parking({ gemeente: "Utrecht", soort: "parkride" });
    expect(r.gebieden.map((g) => [g.areaId, g.gebruik, g.capaciteit, g.ookAls])).toEqual([
      ["UITHOF", "PARKRIDE", 500, "PRUIT"],
      ["PRPAP", "PARKEREN", 700, null],
    ]);
    expect(r.totaal).toBe(2);
    expect(r.onduidelijk).toBeUndefined();
    expect(r.noot).toContain("1 area under general parking (PARKEREN) does not say whether it is a garage; soort garage lists it.");
    expect(r.noot).toContain("Left out: 1 lot, 4 garages, 1 test row (PARKEREN areas that are no P+R)");
    expect(areaQuery("mz4f-59fw")).toBe(`${SCOPE} AND usageid in ('PARKRIDE','PARKEREN')`);
  });

  test("vergunning covers VERGUNP and VERGUNZ, usage returned raw; a gebied row missing means open", async () => {
    const r = await parking({ gemeente: "344", soort: "vergunning" });
    expect(r.gebieden.map((g) => [g.areaId, g.gebruik, g.actief])).toEqual([["V1", "VERGUNP", true], ["Z1", "VERGUNZ", true]]);
    expect(r.noot).toBe("lat/lon of a zone is a point inside its largest part, not an address.");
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

const ZONES: Record<string, readonly Obj[]> = {
  ...SETS,
  "mz4f-59fw": [
    { areamanagerid: "344", areaid: "ZN", usageid: "BETAALDP", areaname: "Zone Noord" },
    { areamanagerid: "344", areaid: "ZN_A_1", usageid: "BETAALDP", areaname: "Straat A" },
    { areamanagerid: "344", areaid: "LEEG", usageid: "BETAALDP", areaname: "Zonder vlak" },
    { areamanagerid: "344", areaid: "BW1", usageid: "BEWONERP" },
    { areamanagerid: "344", areaid: "BW2", usageid: "BEWONERP" },
    { areamanagerid: "344", areaid: "BW3", usageid: "BEWONERP" },
    { areamanagerid: "344", areaid: "BL", usageid: "BLAUWEZ" },
    { areamanagerid: "344", areaid: "GAR", usageid: "GARAGEP" },
  ],
  "adw6-9hsg": [{ areamanagerid: "344", areaid: "BW3", enddatearea: "20200101" }],
  "nsk3-v9n7": [{ areamanagerid: "344", areaid: "Zn", areageometryastext: "POLYGON ((5 52, 5.01 52, 5.01 52.01, 5 52.01, 5 52))" }],
};

function zonesRoute(sets: Record<string, readonly Obj[]>): Route {
  return (u) => {
    const rows = sets[/([a-z0-9]{4}-[a-z0-9]{4})\.json$/.exec(u.pathname)?.[1] ?? ""];
    if (!rows) return undefined;
    const where = u.searchParams.get("$where") ?? "";
    if (!where.includes("usageid in")) return json(rows);
    const usages = new Set(quoted(where.slice(where.indexOf("usageid in"))));
    return json(rows.filter((r) => usages.has(String(r.usageid))));
  };
}

async function zones(input: Obj, sets = ZONES): Promise<Result> {
  return (await call({ gemeente: "Utrecht", soort: "betaald", ...input }, { route: zonesRoute(sets) })) as unknown as Result;
}

const POINT_NOTE = "lat/lon of a zone is a point inside its largest part, not an address.";
const VORMEN = "https://opendata.rdw.nl/resource/nsk3-v9n7.json?areamanagerid=344&$limit=5000";

describe("rdw_parking locations", () => {
  test("a zone takes a point in its shape, else its parent's, else none", async () => {
    const r = await zones({});
    const at = Object.fromEntries(r.gebieden.map((g) => [String(g.areaId), [g.locatie, g.lat, g.lon]]));
    expect(at).toEqual({ ZN: ["vlak", 52.005, 5.005], ZN_A_1: ["oudergebied Zn", 52.005, 5.005], LEEG: [null, null, null] });
    expect(r.noot).toBe(`${POINT_NOTE} 1 of 3 listed areas has no current shape in the registry (locatie null). 1 listed area has no shape of its own: lat/lon is a point inside the parent area named in locatie, not an address.`);
    expect(r.vormenUrl).toBe(VORMEN);
    expect(r.gebieden.every((g) => !("vorm" in g))).toBe(true);
    expect(dataCalls()).not.toContain("c653-u9z2");
    expect(r.bron).not.toContain("https://opendata.rdw.nl/d/c653-u9z2");
  });

  test("a sub-area without a name is told by its parent's: the name is asked with the area's own, in one request", async () => {
    const sets = {
      ...ZONES,
      "mz4f-59fw": ["1001_818", "1001_819"].map((areaid) => ({ areamanagerid: "344", areaid, usageid: "BETAALDP" })),
      "adw6-9hsg": [{ areamanagerid: "344", areaid: "1001_818" }, { areamanagerid: "344", areaid: "1001_819" }, { areamanagerid: "344", areaid: "1001", areadesc: "Wiepkingstraat" }],
      "nsk3-v9n7": [{ areamanagerid: "344", areaid: "1001", areageometryastext: "POLYGON ((5 52, 5.01 52, 5.01 52.01, 5 52.01, 5 52))" }],
    };
    const r = await zones({}, sets);
    expect(r.gebieden.map((g) => [g.areaId, g.naam, g.locatie])).toEqual([["1001_818", null, "oudergebied 1001 (Wiepkingstraat)"], ["1001_819", null, "oudergebied 1001 (Wiepkingstraat)"]]);
    expect(r.noot).toBe("2 listed areas have no shape of their own: lat/lon is a point inside the parent area named in locatie, not an address.");
    expect(areaQuery("adw6-9hsg")).toBe("(areamanagerid = '344' AND areaid in ('1001_818','1001','1001_819'))");
    expect(areaQuery("b3us-f26s")).toBe("(areamanagerid = '344' AND areaid in ('1001_818','1001_819'))");
  });

  test("the shape query: current rows, ids and their parents in upper case", async () => {
    await zones({});
    const where = areaQuery("nsk3-v9n7");
    expect(where).toStartWith("startdatearea <= '2026-12-21T00:00:00' AND (enddatearea IS NULL OR enddatearea > '2026-12-21T00:00:00') AND (");
    expect(where).toContain("areamanagerid = '344' AND upper(areaid) in (");
    for (const id of ["'ZN'", "'ZN_A'", "'ZN_A_1'", "'LEEG'"]) expect(where).toContain(id);
  });

  test("the entrance queries: current entrances of the sites, their points by entrance id", async () => {
    await parking({ gemeente: "Utrecht" });
    expect(areaQuery("c653-u9z2")).toContain("(areamanagerid = '2449' AND upper(areaid) in ('344_P2'))");
    expect(areaQuery("k3dr-ge3w")).toStartWith("locationreferencetype = 'I-O' AND locationreference in (");
  });

  test("a garage takes its vehicle entrance, else its shape; an entrance outside the Netherlands counts as none", async () => {
    const r = await parking({ gemeente: "Utrecht" });
    expect(byAreaId(r, "KVL")).toMatchObject({ locatie: "ingang", lat: 52.092 });
    expect(byAreaId(r, "BERLIJN")).toMatchObject({ locatie: null, lat: null, lon: null });
    expect(byAreaId(r, "344_NEW")).toMatchObject({ locatie: null });
    expect((await parking({ gemeente: "Utrecht", soort: "alle" })).gebieden.find((g) => g.areaId === "LOT")).toMatchObject({ locatie: "vlak", lat: 52.0705 });
    expect(r.noot).toContain("listed areas have no current entrance or shape in the registry (locatie null).");
    expect(r.noot).not.toContain(POINT_NOTE);
    expect(r.vormenUrl).toBeUndefined();
  });

  test("a point shape is called punt", async () => {
    expect((await parking({ gemeente: "Utrecht", soort: "vergunning" })).gebieden.map((g) => g.locatie)).toEqual(["vlak", "punt"]);
  });

  test("vorm adds the WKT to every row, null where there is none", async () => {
    const r = await zones({ vorm: true });
    expect(r.gebieden.map((g) => [g.areaId, g.vorm])).toEqual(
      r.gebieden.map((g) => [g.areaId, g.areaId === "ZN" ? "POLYGON ((5 52, 5.01 52, 5.01 52.01, 5 52.01, 5 52))" : null]),
    );
    const keys = Object.keys(r.gebieden[0] ?? {});
    for (const g of r.gebieden) expect(Object.keys(g)).toEqual(keys);
  });

  test("vorm after the same question without it: the shapes are there", async () => {
    const base = zonesRoute(ZONES);
    const run = Effect.gen(function* () {
      yield* TestClock.setTime(DEC_21);
      yield* callE("rdw_parking", { gemeente: "Utrecht", soort: "betaald" });
      return yield* callE("rdw_parking", { gemeente: "Utrecht", soort: "betaald", vorm: true });
    });
    const r = (await runTest(drive(run), { clock: "test", route: base })) as unknown as Result;
    expect(r.gebieden.find((g) => g.areaId === "ZN")?.vorm).toStartWith("POLYGON ((");
  });

  test("more entrances than fit in one request are asked in batches of 200, none left out", async () => {
    const ids = Array.from({ length: 450 }, (_, i) => String(i + 1));
    const base = zonesRoute({ "c653-u9z2": ids.map((id) => ({ areamanagerid: "344", areaid: `G${id}`, entranceexitid: id, vehicleentrance: "1" })) });
    const gps: Route = (u, c) => {
      if (!u.pathname.includes("k3dr-ge3w")) return base(u, c);
      const asked = quoted((u.searchParams.get("$where") ?? "").split(" in ")[1] ?? "");
      return json(asked.map((id) => ({ locationreference: id, latitude: "52.1", longitude: "5.1" })));
    };
    const many = await runTest(drive(entrances(ids.map((id) => ({ manager: "344", areaId: `G${id}` })), "20261221")), { clock: "test", route: gps });
    expect(many.size).toBe(450);
    expect(dataCalls().filter((d) => d === "k3dr-ge3w")).toHaveLength(3);
  });

  test("vorm stops at 60 000 characters and says how many shapes are left out", async () => {
    const ring = (i: number) => Array.from({ length: 1500 }, (_, v) => `5.${10000 + v * 3} 52.${10000 + i * 7 + (v % 2) * 50}`).join(", ");
    const ids = ["A", "B", "C"];
    const sets = {
      ...ZONES,
      "mz4f-59fw": ids.map((areaid) => ({ areamanagerid: "344", areaid, usageid: "BETAALDP" })),
      "nsk3-v9n7": ids.map((areaid, i) => ({ areamanagerid: "344", areaid, areageometryastext: `POLYGON ((${ring(i)}, 5.10000 52.${10000 + i * 7}))` })),
    };
    const r = await zones({ vorm: true }, sets);
    const given = r.gebieden.filter((g) => g.vorm !== null);
    expect(given.length).toBeGreaterThan(0);
    expect(given.length).toBeLessThan(3);
    expect(given.reduce((n, g) => n + String(g.vorm).length, 0)).toBeLessThanOrEqual(60_000);
    expect(r.noot).toContain(`${3 - given.length} shape${3 - given.length === 1 ? " is" : "s are"} left out (vorm null) to keep the answer small: ask for fewer areas with zoek, or see vormenUrl.`);
  });

  test.each([
    ["zn_a_1", ["ZN_A_1"]],
    ["straat", ["ZN_A_1"]],
    ["ZN", ["ZN"]],
    ["betaaldp", ["ZN_A_1", "ZN", "LEEG"]],
  ])("zoek %s narrows before the limit", async (zoek, ids) => {
    const r = await zones({ zoek });
    expect(r.gebieden.map((g) => String(g.areaId)).sort()).toEqual([...ids].sort());
    expect(r.totaal).toBe(ids.length);
  });

  test("zoek matches the id of a merged registration, and filters unclear areas", async () => {
    expect((await parking({ gemeente: "Utrecht", zoek: "JBPARK" })).gebieden.map((g) => g.areaId)).toEqual(["PBU1"]);
    expect((await parking({ gemeente: "Utrecht", zoek: "jaarbeurs" })).onduidelijk).toBeUndefined();
    expect((await parking({ gemeente: "Utrecht", zoek: "stadhuis" })).onduidelijk?.map((u) => u.areaId)).toEqual(["STADH"]);
  });

  test("an empty zoek is no search", async () => {
    expect((await zones({ zoek: "  " })).totaal).toBe(3);
  });

  test("zoek without a match says so, not that there are no zones", async () => {
    const r = await zones({ zoek: "nergens" });
    expect(r.noot).toBe('No area here matches zoek "nergens": without zoek there are 3, and soort alle searches every kind of area.');
    expect(r.totaal).toBe(0);
    expect(r.vormenUrl).toBeUndefined();
  });
});

/** `next` after a first call, `hours` later, in one world: what the first call cached is still there. */
function twice(input: Obj, hours: number, routes: { first: Route; next: Route }): Promise<Result> {
  let now = routes.first;
  const run = Effect.gen(function* () {
    yield* TestClock.setTime(DEC_21);
    yield* callE("rdw_parking", input);
    now = routes.next;
    yield* TestClock.setTime(DEC_21 + hours * 3_600_000);
    return yield* callE("rdw_parking", input);
  });
  return runTest(drive(run), { clock: "test", route: (u, c) => now(u, c) }) as unknown as Promise<Result>;
}

/** `route`, except that these datasets answer 500. */
function down(ids: readonly string[], base: Route = route): Route {
  return (u, c) => (ids.some((id) => u.pathname.includes(id)) ? json({}, 500) : base(u, c));
}

describe("rdw_parking locations while RDW fails", () => {
  test("a day later the shapes of the day before still answer", async () => {
    const base = zonesRoute(ZONES);
    const r = await twice({ gemeente: "Utrecht", soort: "betaald" }, 30, { first: base, next: down(["nsk3-v9n7"], base) });
    expect(r.gebieden.find((g) => g.areaId === "ZN")).toMatchObject({ locatie: "vlak", lat: 52.005 });
    expect(r.fout).toBeUndefined();
  });

  const failing = async (input: Obj, ids: string[], base?: Route) => (await call({ gemeente: "Utrecht", ...input }, { route: down(ids, base) })) as unknown as Result;

  test("no shapes: the zones are listed without a place, fout says why, and nothing claims that the registry has none", async () => {
    const r = await failing({ soort: "betaald", vorm: true }, ["nsk3-v9n7"], zonesRoute(ZONES));
    expect(r.gebieden.map((g) => [g.areaId, g.naam, g.lat, g.locatie, g.vorm])).toEqual([["LEEG", "Zonder vlak", null, null, null], ["ZN_A_1", "Straat A", null, null, null], ["ZN", "Zone Noord", null, null, null]].sort((a, b) => String(a[1]).localeCompare(String(b[1]))));
    expect(r.fout).toBe("Shapes not loaded (500: {}): locatie, vorm and lat/lon can be null for an area that has them. Try again later.");
    expect(r.noot).toBeUndefined();
    expect(r.bron).toHaveLength(4);
    expect(r.vormenUrl).toBe(VORMEN);
  });

  test.each([["c653-u9z2"], ["k3dr-ge3w"]])("no entrances (%s): the garages are listed, those with a shape still have a place", async (id) => {
    const r = await failing({ soort: "alle" }, [id]);
    expect(byAreaId(r, "344_GALG")).toMatchObject({ capaciteit: 1008, lat: null, locatie: null });
    expect(byAreaId(r, "LOT")).toMatchObject({ locatie: "vlak", lat: 52.0705 });
    expect(r.fout).toBe("Entrances not loaded (500: {}): locatie and lat/lon can be null for a garage, P+R or lot that has them. Try again later.");
    expect(r.noot).not.toContain("locatie null");
    expect(r.bron).toContain("https://opendata.rdw.nl/d/nsk3-v9n7");
    expect(r.bron).not.toContain("https://opendata.rdw.nl/d/c653-u9z2");
  });

  test("RDW that stops answering halfway: the areas come before the deadline of the call", async () => {
    const hang: Route = (u, c) => (["nsk3-v9n7", "c653-u9z2"].some((id) => u.pathname.includes(id)) ? new Promise<Response>(() => {}) : route(u, c));
    const run = Effect.gen(function* () {
      yield* TestClock.setTime(DEC_21);
      return yield* withDeadline("rdw_parking", 60)(callE("rdw_parking", { gemeente: "Utrecht" }));
    });
    const r = (await runTest(drive(run, 500), { clock: "test", route: hang })) as unknown as Result;
    expect(r.totaal).toBe(9);
    expect(r.fout).toContain("Shapes not loaded (");
    expect(r.fout).toContain("Entrances not loaded (");
  });

  test("the areas themselves failing still fails the call", async () => {
    const exit = await runTestExit(drive(callE("rdw_parking", { gemeente: "Utrecht" })), { clock: "test", route: down(["b3us-f26s"]) });
    expect(exit._tag).toBe("Failure");
  });

  test("a gemeente without zones whose other codes cannot be read: still the answer that it has none", async () => {
    const none = { ...ZONES, "mz4f-59fw": [{ areamanagerid: "344", areaid: "BW1", usageid: "BEWONERP" }] };
    const r = await failing({ soort: "betaald" }, ["adw6-9hsg"], zonesRoute(none));
    expect(r.totaal).toBe(0);
    expect(r.noot).toContain("has no paid zones registered with RDW");
    expect(r.fout).toBe("Other usage codes not loaded (500: {}).");
  });
});

describe("rdw_parking gemeente without zones", () => {
  const sets = { ...ZONES, "mz4f-59fw": (ZONES["mz4f-59fw"] as Obj[]).filter((r) => r.usageid !== "BETAALDP") };
  const SEE = "see the gemeente's website or the verordening in bekendmakingen_search.";
  const FREE = `That does not mean parking is free: ${SEE}`;
  const CODES = "It has areas under other usage codes: BEWONERP 2, BLAUWEZ 1; soort alle with zoek BEWONERP (or another of these codes) lists them.";

  test.each([
    ["betaald", `Utrecht has no paid zones registered with RDW. ${FREE}`],
    ["vergunning", `Utrecht has no permit zones registered with RDW. That does not mean nobody needs a permit: ${SEE}`],
    ["garage", "Utrecht has no garages registered with RDW."],
    ["parkride", "Utrecht has no P+R registered with RDW."],
  ])("%s: not an error, no wrong conclusion, and the codes it does register, current areas only, none that has its own soort", async (soort, none) => {
    // the garage in the set is one of the codes with a soort of its own; BW2 ends today, so it still counts
    const areas = soort === "garage" ? sets["mz4f-59fw"].filter((x) => x.usageid !== "GARAGEP") : sets["mz4f-59fw"];
    const periods = [...(ZONES["adw6-9hsg"] as Obj[]), { areamanagerid: "344", areaid: "BW2", enddatearea: "20261221" }];
    const r = await zones({ soort }, { ...sets, "mz4f-59fw": areas, "adw6-9hsg": periods });
    expect(r.totaal).toBe(0);
    expect(r.gebieden).toEqual([]);
    expect(r.noot).toBe(`${none} ${CODES}`);
    expect(r.vormenUrl).toBeUndefined();
  });

  test("no area at all: no codes to name, whatever the soort", async () => {
    const none = { ...ZONES, "mz4f-59fw": [] };
    expect((await zones({}, none)).noot).toBe(`Utrecht has no paid zones registered with RDW. ${FREE}`);
    expect((await zones({ soort: "alle" }, none)).noot).toBe("Utrecht has no parking areas registered with RDW.");
  });

  test("a search in a gemeente without zones says that there are none, not that the search has no hit", async () => {
    const r = await zones({ zoek: "nergens" }, sets);
    expect(r.noot).toStartWith("Utrecht has no paid zones registered with RDW.");
    expect(r.noot).not.toContain("nergens");
  });

  test("zones that have all ended are counted; with ookBeeindigd they are listed", async () => {
    const ended = { ...ZONES, "adw6-9hsg": ["ZN", "ZN_A_1", "LEEG"].map((areaid) => ({ areamanagerid: "344", areaid, enddatearea: "20200101" })) };
    const r = await zones({}, ended);
    expect(r.totaal).toBe(0);
    expect(r.noot).toStartWith(`Utrecht has no current paid zones registered with RDW (3 have ended: ookBeeindigd lists them). ${FREE}`);
    expect((await zones({ ookBeeindigd: true }, ended)).totaal).toBe(3);
  });

  test("an operator is called by its name", async () => {
    expect((await zones({ gemeente: "Interparking" }, { ...ZONES, "mz4f-59fw": [] })).noot).toStartWith("Interparking has no paid zones registered with RDW.");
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
      geometrie: ["areamanagerid", "areaid", "startdatearea", "enddatearea", "areageometryastext"],
      ingangen: ["areamanagerid", "areaid", "entranceexitid", "vehicleentrance", "startdateentranceorexit", "enddateentranceorexit"],
      gps: ["locationreferencetype", "locationreference", "latitude", "longitude", "startdatelocation", "enddatelocation"],
      gebiedsbeheerder: ["areamanagerid", "areamanagerdesc", "startdateareamanagerid", "enddateareamanagerid"],
    };
    for (const [ds, cols] of Object.entries(need)) {
      const have = new Set<string>(DATASETS[ds as keyof typeof DATASETS].kolommen);
      for (const c of cols) expect([ds, c, have.has(c)]).toEqual([ds, c, true]);
    }
  });
});
