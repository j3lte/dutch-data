import { describe, expect, test } from "bun:test";
import { Clock, Effect } from "effect";
import { runTool } from "../../../src/core/runner.ts";
import { CacheStore, type Row as CacheRow } from "../../../src/core/cache/store.ts";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { VEHICLE_FIELDS, FUEL_FIELDS } from "../../../src/sources/rdw/vehicle.ts";
import { DATASETS } from "../../../src/sources/rdw/datasets.ts";
import { json, runDriven, runDrivenExit, testSession, drive, world } from "../../support/effect.ts";
import { callE, quoted, rdwRoute, tool, VEHICLE_SETS, type Obj } from "./support.ts";

const route = rdwRoute(VEHICLE_SETS);

function call(input: Obj, env: Record<string, string> = {}): Promise<Obj> {
  return runDriven(callE("rdw_vehicle", input), { route, env });
}

describe("rdw_vehicle input", () => {
  test("documented examples decode with defaults", async () => {
    const r = await call({ kentekens: ["AB-12-CD"] });
    expect((r.voertuigen as Obj[]).map((v) => v.kenteken)).toEqual(["AB12CD"]);
  });
  test.each([[{ kentekens: [] }], [{ kentekens: ["A", "B", "C", "D", "E", "F"] }], [{}], [{ kentekens: "AB12CD" }]])("%j is refused by the schema", async (input) => {
    const exit = await runDrivenExit(callE("rdw_vehicle", input as Obj), { route });
    expect(exit._tag).toBe("Failure");
    expect(world().calls).toHaveLength(0);
  });
  test.each(["AB1%", "AB*", "%", "AB12CD'; drop"])("%j: no wildcards, a hint to give the full plate, no request", async (plate) => {
    const exit = await runDrivenExit(callE("rdw_vehicle", { kentekens: [plate] }), { route });
    const err = exit._tag === "Failure" ? (exit.cause.reasons[0] as { error?: unknown }).error : undefined;
    expect(err).toBeInstanceOf(ToolInputError);
    expect((err as ToolInputError).hint).toContain("full plate");
    expect(world().calls).toHaveLength(0);
  });
  test("the tool says exact plates only and points to rdw_fleet_count", () => {
    const t = tool("rdw_vehicle");
    expect(t.description).toContain("Exact plates only");
    expect(t.description).toContain("rdw_fleet_count");
    expect(t.readOnly).toBe(true);
  });
});

describe("rdw_vehicle output", () => {
  test("one vehicle: values, numbers as numbers, dates ISO, the placeholder is null", async () => {
    const r = (await call({ kentekens: ["ab-12-cd"] })) as { voertuigen: Obj[]; nietGevonden: string[]; bron: string[] };
    const v = r.voertuigen[0] as Obj;
    expect(v).toMatchObject({
      kenteken: "AB12CD",
      voertuigsoort: "Personenauto",
      merk: "KIA",
      handelsbenaming: "SPORTAGE",
      kleur: "GROEN",
      tweedeKleur: null,
      inrichting: "MPV",
      datumEersteToelating: "2024-12-03",
      vervaldatumApk: "2028-12-03",
      wamVerzekerd: "Ja",
      catalogusprijsEur: 43575,
      massaRijklaarKg: 1649,
      cilinderinhoudCc: 1598,
      aantalZitplaatsen: 5,
      zuinigheidsklasse: "B",
      europeseCategorie: "M1",
    });
    expect(v.carrosserie).toEqual([{ type: "AF", europeseOmschrijving: "Multipurpose vehicle (MPV)" }]);
    expect(r.nietGevonden).toEqual([]);
    expect(r.bron).toEqual(["https://opendata.rdw.nl/d/m9d7-ebf2", "https://opendata.rdw.nl/d/8ys7-d773", "https://opendata.rdw.nl/d/vezc-m2t6"]);
  });

  test("fuels in sequence order, a plug-in/full hybrid shows both rows with their hybride class", async () => {
    const r = (await call({ kentekens: ["AB12CD"] })) as { voertuigen: Obj[] };
    const fuels = (r.voertuigen[0] as Obj).brandstoffen as Obj[];
    expect(fuels.map((f) => [f.brandstof, f.hybride])).toEqual([
      ["Elektriciteit", "NOVC-HEV"],
      ["Benzine", "NOVC-HEV"],
    ]);
    expect(fuels[0]).toMatchObject({ elektrischVermogenKw: 44.2, vermogenKw: null, co2WltpGPerKm: null, emissieklasse: "Z" });
    expect(fuels[1]).toMatchObject({ vermogenKw: 117.6, co2WltpGPerKm: 127, uitlaatemissieniveau: "EURO 6 EA", emissieklasse: "6" });
  });

  test("uniform keys: every vehicle, fuel and body row has the same keys (TOON prints one table)", async () => {
    const r = (await call({ kentekens: ["AB12CD", "00BBL8"] })) as { voertuigen: Obj[] };
    expect(r.voertuigen.map((v) => v.kenteken)).toEqual(["AB12CD", "00BBL8"]);
    const [a, b] = r.voertuigen as [Obj, Obj];
    expect(Object.keys(a)).toEqual(Object.keys(b));
    expect(Object.keys(a)).toEqual([...VEHICLE_FIELDS.map((f) => f.key), "brandstoffen", "carrosserie"]);
    const fuelKeys = FUEL_FIELDS.map((f) => f.key);
    for (const v of r.voertuigen) for (const f of v.brandstoffen as Obj[]) expect(Object.keys(f)).toEqual(fuelKeys);
    // the truck has no second colour, price or zuinigheidsklasse: null, never a missing key
    expect(b).toMatchObject({ merk: "MERCEDES-BENZ", tweedeKleur: null, zuinigheidsklasse: null });
  });

  test("an unknown plate is nietGevonden, the others still answer", async () => {
    const r = (await call({ kentekens: ["ZZ-99-ZZ", "AB12CD", "zz99zz"] })) as { voertuigen: Obj[]; nietGevonden: string[] };
    expect(r.voertuigen.map((v) => v.kenteken)).toEqual(["AB12CD"]);
    expect(r.nietGevonden).toEqual(["ZZ99ZZ"]);
  });

  test("assen: true adds axle rows and one more request; default has no assen key", async () => {
    const plain = (await call({ kentekens: ["AB12CD"] })) as { voertuigen: Obj[] };
    expect("assen" in (plain.voertuigen[0] as Obj)).toBe(false);
    expect(world().calls).toHaveLength(3);
    const r = (await call({ kentekens: ["AB12CD"], assen: true })) as { voertuigen: Obj[]; bron: string[] };
    expect(world().calls).toHaveLength(4);
    const axles = (r.voertuigen[0] as Obj).assen as Obj[];
    expect(axles).toHaveLength(2);
    expect(axles[0]).toMatchObject({ nr: 1, aangedreven: "J", plaats: "V", spoorbreedteCm: 162, aslastWettelijkKg: 1260, afstandTotVolgendeAsCm: 268 });
    expect(axles[1]).toMatchObject({ nr: 2, aangedreven: "N", afstandTotVolgendeAsCm: null });
    expect(r.bron).toContain("https://opendata.rdw.nl/d/3huj-srit");
  });

  test("alles: true adds every non-null field as velden, dates ISO, no _dt twins, no api_ urls", async () => {
    const r = (await call({ kentekens: ["AB12CD"], alles: true })) as { voertuigen: Obj[] };
    const velden = (r.voertuigen[0] as Obj).velden as Obj;
    expect(velden).toMatchObject({ type: "NQ5E", uitvoering: "A61B11", vervaldatum_apk: "2028-12-03", datum_eerste_toelating: "2024-12-03", lengte: "452" });
    expect(Object.keys(velden).filter((k) => k.startsWith("api_") || k.endsWith("_dt") || k === "kenteken")).toEqual([]);
    // the whole row is asked for, not a column list
    expect(new URL(world().calls[0]?.url ?? "").searchParams.has("$select")).toBe(false);
  });
});

describe("rdw_vehicle requests", () => {
  test("one `in` query per dataset with the normalised, de-duplicated plates; a column list; no token header", async () => {
    await call({ kentekens: ["ab-12-cd", "AB12CD", "00-bbl-8"] });
    const calls = world().calls;
    expect(calls.map((c) => new URL(c.url).pathname).sort()).toEqual(["/resource/8ys7-d773.json", "/resource/m9d7-ebf2.json", "/resource/vezc-m2t6.json"]);
    for (const c of calls) {
      const q = new URL(c.url).searchParams;
      expect(quoted(q.get("$where"))).toEqual(["AB12CD", "00BBL8"]);
      expect(q.get("$where")).toStartWith("kenteken in (");
      expect(c.headers["x-app-token"]).toBeUndefined();
    }
  });

  test("`alles` only changes the vehicle row's cache key: the children are shared with the short answer", async () => {
    await runDriven(Effect.all([callE("rdw_vehicle", { kentekens: ["AB12CD"] }), callE("rdw_vehicle", { kentekens: ["AB12CD"], alles: true })], { concurrency: 1 }), { route });
    expect(world().calls).toHaveLength(4);
    expect(new URL(world().calls[3]?.url ?? "").pathname).toBe("/resource/m9d7-ebf2.json");
  });

  test("every selected column exists in the pinned dataset columns", () => {
    const cols = new Set<string>(DATASETS.voertuigen.kolommen);
    for (const f of VEHICLE_FIELDS) expect([f.col, cols.has(f.col)]).toEqual([f.col, true]);
    const fuel = new Set<string>(DATASETS.brandstof.kolommen);
    for (const f of FUEL_FIELDS) expect([f.col, fuel.has(f.col)]).toEqual([f.col, true]);
  });

  test("the app token goes in a header when configured", async () => {
    await call({ kentekens: ["AB12CD"] }, { RDW_APP_TOKEN: "tok-123" });
    for (const c of world().calls) {
      expect(c.headers["x-app-token"]).toBe("tok-123");
      expect(c.url).not.toContain("tok-123");
    }
  });
});

describe("rdw_vehicle failures and cache", () => {
  test("an upstream 500 is an UpstreamError and an isError result, not a defect", async () => {
    const exit = await runDrivenExit(callE("rdw_vehicle", { kentekens: ["AB12CD"] }), { route: () => json({}, 500) });
    const err = exit._tag === "Failure" ? (exit.cause.reasons[0] as { error?: unknown }).error : undefined;
    expect(err).toBeInstanceOf(UpstreamError);
    const out = await runDriven(runTool(tool("rdw_vehicle"), { kentekens: ["AB12CD"] }, { decode: true, deadline: true, format: "json" }), { route: () => json({}, 500) });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("rdw upstream error (HTTP 500)");
  });

  test("a second call is served from the cache", async () => {
    await runDriven(Effect.all([callE("rdw_vehicle", { kentekens: ["AB12CD"] }), callE("rdw_vehicle", { kentekens: ["ab-12-cd"] })], { concurrency: 1 }), { route });
    expect(world().calls).toHaveLength(3);
  });

  /** A session over the fake RDW with a switch to take it down, and helpers to read and age what the cache stored. */
  function staleKit(env: Record<string, string> = {}) {
    const state = { down: false, status: 503 };
    const s = testSession({ clock: "test", env, route: (u, c) => (state.down ? new Response("down", { status: state.status }) : route(u, c)) });
    const outcome = () => s.run(drive(runTool(tool("rdw_vehicle"), { kentekens: ["AB12CD"] }, { decode: true, deadline: true, format: "json" })));
    const rows = (): Promise<CacheRow[]> =>
      s.run(
        Effect.gen(function* () {
          const store = yield* CacheStore;
          const keys = (yield* store.query("rdw", "SELECT key FROM entries WHERE key LIKE 'vehicle:%'")) as { key: string }[];
          const out: CacheRow[] = [];
          for (const k of keys) {
            const row = yield* store.get("rdw", k.key);
            if (row) out.push(row);
          }
          return out;
        }),
      );
    /** Stored rows `ageMs` old by the session's clock; the fresh time ends at once so the next call fetches. */
    const age = (stored: readonly CacheRow[], ageMs: number) =>
      s.run(
        Effect.gen(function* () {
          const store = yield* CacheStore;
          const at = (yield* Clock.currentTimeMillis) - ageMs;
          for (const r of stored) yield* store.put("rdw", { ...r, body: r.read()!, fetchedAt: at, freshUntil: at + 1, staleUntil: at + (r.staleUntil - r.fetchedAt) });
        }),
      );
    return { s, state, outcome, rows, age };
  }

  test("stale fallback: 50 min old and past its fresh time, a 503 is answered from the cache with a stale line; 2 h old is an error", async () => {
    const k = staleKit();
    try {
      const first = await k.outcome();
      expect(first.isError).toBe(false);
      const stored = await k.rows();
      expect(stored).toHaveLength(3);
      // vehicle data is about a person: a stand-in may be at most 1 h old
      for (const r of stored) expect(r.staleUntil - r.fetchedAt).toBe(3_600_000);
      await k.age(stored, 50 * 60_000);
      k.state.down = true;
      const stale = await k.outcome();
      expect(stale.isError).toBe(false);
      expect(stale.text).toBe(first.text);
      expect(stale.stale[0]).toMatch(/^stale: rdw data from .*HTTP 503/);
      await k.age(await k.rows(), 2 * 3_600_000);
      expect((await k.outcome()).isError).toBe(true);
    } finally {
      await k.s.dispose();
    }
  });

  test("the app token never shows in result text, stale notes, errors or log lines (also on an upstream 500)", async () => {
    const TOKEN = "tok-secret-9f3a";
    const lines: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    const realLevel = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = "debug";
    process.stderr.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    const k = staleKit({ RDW_APP_TOKEN: TOKEN });
    const seen: string[] = [];
    try {
      const first = await k.outcome();
      seen.push(first.text);
      await k.age(await k.rows(), 50 * 60_000);
      k.state.down = true;
      const stale = await k.outcome();
      seen.push(stale.text, ...stale.stale);
      expect(stale.stale.length).toBeGreaterThan(0);
      k.state.status = 500;
      await k.age(await k.rows(), 2 * 3_600_000);
      const failed = await k.outcome();
      expect(failed.isError).toBe(true);
      seen.push(failed.text, ...failed.stale);
      // the token was really sent, so the checks above can fail
      expect(k.s.world.calls.some((c) => c.headers["x-app-token"] === TOKEN)).toBe(true);
    } finally {
      process.stderr.write = realWrite;
      if (realLevel === undefined) delete process.env.LOG_LEVEL;
      else process.env.LOG_LEVEL = realLevel;
      await k.s.dispose();
    }
    expect(lines.length).toBeGreaterThan(0);
    for (const text of [...seen, ...lines]) expect(text).not.toContain(TOKEN);
  });
});
