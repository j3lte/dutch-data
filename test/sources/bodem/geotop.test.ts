/** bodem_geotop: requests, cache, answer, errors. Offline, against a made-up GeoTOP server. */
import { describe, expect, test } from "bun:test";
import { Cause, Clock, Effect, Exit, Ref } from "effect";
import { TestClock } from "effect/testing";
import { StaleNotes, type StaleNote } from "../../../src/core/cache/stale.ts";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { clientMessage } from "../../../src/core/errors.ts";
import { drillingLayers } from "../../../src/sources/bodem/drilling.ts";
import { geotopProfile } from "../../../src/sources/bodem/geotop.ts";
import { bodemPlace } from "../../../src/sources/bodem/place.ts";
import { drive, runTest, testSession, text, world, type Route, type TestServices, type TestSession } from "../../support/effect.ts";
import { geotop, geotopCalls, PEAT_ON_CLAY, type Server } from "./geotop-helpers.ts";
import { fixture, kindOf, xml } from "./helpers.ts";
import { maps, raster, soil } from "./maps.ts";

const DAM = "121400,487300";
const TERMS =
  "Source: TNO Geologische Dienst Nederland. The file refers to www.dinoloket.nl for its terms; the disclaimer there allows personal, non-commercial use, otherwise prior written permission of TNO is needed: https://www.dinoloket.nl/disclaimer";
const LAYER_KEYS = [
  "vanM",
  "totM",
  "vanMNAP",
  "totMNAP",
  "grondsoort",
  "eenheid",
  "kansMinPct",
  "kansMaxPct",
  "onzekerheidGrondsoort",
  "onzekerheidEenheid",
  "waarschijnlijker",
  "waarschijnlijkerPct",
];

const ask = (locatie = DAM, diepteM = 30) => geotopProfile({ locatie, diepteM });
const answer = (server: Server = {}, locatie = DAM, diepteM = 30) => runTest(ask(locatie, diepteM), { route: geotop(server) });
const notes = (r: { opmerkingen?: string[] }) => (r.opmerkingen ?? []).join("\n");
/** Backoffs of 1 ms: a test that fails on purpose waits for nothing. */
const fast = <A, E, R>(e: Effect.Effect<A, E, R>) => e.pipe(Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 }));
/** The cause of a failed call. */
async function causeOf(s: TestSession, effect: Effect.Effect<unknown, unknown, TestServices>): Promise<Cause.Cause<unknown>> {
  const exit = await s.runExit(drive(fast(effect)));
  if (!Exit.isFailure(exit)) throw new Error("expected a failure");
  return exit.cause;
}
/** The client message of a failed call. */
async function failed(s: TestSession, effect: Effect.Effect<unknown, unknown, TestServices>): Promise<string> {
  return clientMessage(await causeOf(s, effect), Date.now()).message;
}

async function withSession<A>(route: Route, use: (s: TestSession) => Promise<A>): Promise<A> {
  const s = testSession({ route, clock: "test" });
  try {
    return await use(s);
  } finally {
    await s.dispose();
  }
}

describe("bodem_geotop: the answer", () => {
  test("has the fixed keys, the model, the cell, the layers, the terms and the citation", async () => {
    const r = await answer({ runs: PEAT_ON_CLAY });
    expect(Object.keys(r)).toEqual([
      "locatie",
      "punt",
      "soortGegeven",
      "model",
      "bovenkantMNAP",
      "bovenkant",
      "gevraagdeDiepteM",
      "bereiktM",
      "lagen",
      "eenheden",
      "perGrondsoort",
      "opmerkingen",
      "voorwaarden",
      "bron",
    ]);
    expect(r.soortGegeven).toBe("model");
    expect(r.punt).toMatchObject({ x: 121400, y: 487300 });
    expect(r.model).toEqual({ naam: "GeoTOP", versie: "1.6.1", celM: 100, laagM: 0.5, cel: { xVan: 121400, xTot: 121500, yVan: 487300, yTot: 487400 }, onderkantMNAP: -50 });
    expect(r.bovenkantMNAP).toBe(1);
    expect(r.bovenkant).toContain("water bottom");
    expect([r.gevraagdeDiepteM, r.bereiktM]).toEqual([30, 2]);
    expect(r.lagen.map((l) => Object.keys(l))).toEqual([LAYER_KEYS, LAYER_KEYS]);
    expect(r.lagen.map((l) => [l.grondsoort, l.eenheid])).toEqual([
      ["organisch materiaal (veen)", "NUNIHO"],
      ["klei", "NUNAWO"],
    ]);
    expect(r.eenheden[0]).toEqual({ code: "NUNIHO", naam: "Formatie van Nieuwkoop, Hollandveen Laagpakket" });
    expect(r.voorwaarden).toBe(TERMS);
    expect(r.bron).toBe("TNO - GDN (2025) BRO GeoTOP v1.6.1, https://www.dinoloket.nl/ondergrondmodellen/kaart");
  });

  test("the notes of every profile say what the model is not, each once", async () => {
    // as deep as the model: no note of its own
    const r = await answer({}, DAM, 2);
    expect(r.opmerkingen).toHaveLength(5);
    const all = notes(r);
    for (const part of ["not a measurement", "one street or building", "https://basisregistratieondergrond.nl/", "Rivierengebied do not yet meet", "Soares", "not always the class with the highest chance", "null does not mean", "not proof", "can exceed 1", "m NAP", "bodem_place", "bodem_nearby soort=boring", "bodem_drilling"])
      expect(all.split(part).length - 1, part).toBe(1);
    expect(all).not.toMatch(/30 m|goes on|ends at|No model data|number instead|Unit names/);
  });

  test("a note on the quality below 30 m, only when rows go deeper", async () => {
    const runs = [{ n: 101 }];
    expect(notes(await answer({ runs }, DAM, 31))).toContain("below 30 m");
    expect(notes(await answer({ runs }, DAM, 30))).not.toContain("below 30 m");
    // asked deep, but the model has 2 m only
    expect(notes(await answer({ runs: PEAT_ON_CLAY }, DAM, 60))).not.toContain("below 30 m");
  });

  test("says that the last layer goes on below the cut", async () => {
    expect(notes(await answer({ runs: [{ n: 20 }] }, DAM, 2))).toContain("goes on below");
  });

  test("says where the model ends when asked deeper", async () => {
    const r = await answer({ runs: [{ n: 102 }] }, DAM, 60);
    expect([r.gevraagdeDiepteM, r.bereiktM]).toEqual([60, 51]);
    expect(notes(r)).toContain("ends at -50 m NAP");
  });

  test("names a gap with its heights", async () => {
    const r = await answer({ runs: [{ n: 2 }, { n: 3, gap: true }, { n: 2 }] });
    expect(r.lagen).toHaveLength(2);
    expect(notes(r)).toContain("No model data from 0 to -1.5 m NAP");
  });

  test("notes a number that has no name", async () => {
    const r = await answer({ runs: [{ n: 2, strat: 7777 }] });
    expect(r.eenheden).toEqual([{ code: "7777", naam: null }]);
    expect(notes(r)).toContain("number instead of a name");
  });

  test("another version than the names: said, and cited without a year", async () => {
    const r = await answer({ grid: { title: "geotop v01r7 (100m)" } });
    expect(r.model.versie).toBe("1.7");
    expect(r.bron).toBe("TNO - GDN BRO GeoTOP v1.7, https://www.dinoloket.nl/ondergrondmodellen/kaart");
    expect(notes(r)).toContain("Unit names are those of GeoTOP 1.6.1");
    // said of 1.6.1 only
    expect(notes(r)).not.toContain("quality rules");
  });

  test("a title without a version number is cited as it is", async () => {
    const r = await answer({ grid: { title: "geotop next" } });
    expect(r.bron).toStartWith("TNO - GDN BRO GeoTOP (geotop next), https://");
  });

  test("keeps the notes of the place", async () => {
    const r = await answer({}, "4.8926,52.3731");
    expect(r.opmerkingen?.[0]).toContain("swapped");
  });

  test("the point as typed decides the cell, not the rounded one", async () => {
    const east = await answer({}, "121400,487300");
    const west = await answer({}, "121399.99,487299.99");
    expect(east.model.cel).toEqual({ xVan: 121400, xTot: 121500, yVan: 487300, yTot: 487400 });
    expect(west.model.cel).toEqual({ xVan: 121300, xTot: 121400, yVan: 487200, yTot: 487300 });
    expect(west.punt).toMatchObject({ x: 121400, y: 487300 });
  });
});

describe("bodem_geotop: no column", () => {
  test("outside the grid: only the .das is read, with a reason, terms and citation", async () => {
    const r = await answer({}, "176000,317500");
    expect(geotopCalls()).toEqual(["das"]);
    expect(r.reden).toContain("outside the grid");
    expect(r.reden).toContain("South Limburg");
    expect(r.lagen).toEqual([]);
    expect([r.eenheden, r.perGrondsoort, r.bereiktM, r.bovenkantMNAP]).toEqual([[], [], 0, null]);
    expect(r).not.toHaveProperty("bovenkant");
    expect(r.model).not.toHaveProperty("cel");
    expect(r.voorwaarden).toBe(TERMS);
    expect(r.bron).toContain("GeoTOP v1.6.1");
    expect(notes(r)).not.toContain("Soares");
  });

  test("not modelled: a reason of its own, the cell, terms and citation", async () => {
    const r = await answer({ runs: [] }, "257000,471000");
    expect(r.reden).toContain("no model here");
    expect(r.reden).not.toContain("outside the grid");
    expect(r.model.cel).toEqual({ xVan: 257000, xTot: 257100, yVan: 471000, yTot: 471100 });
    expect([r.lagen, r.bovenkantMNAP, r.bereiktM]).toEqual([[], null, 0]);
    expect(r.voorwaarden).toBe(TERMS);
    expect(r.bron).toContain("GeoTOP v1.6.1");
    expect(r).not.toHaveProperty("opmerkingen");
  });
});

describe("bodem_geotop: requests and cache", () => {
  test("GETs the .das and one column, with the cell's indices and every array once", async () => {
    await answer();
    const range = "[1078][1488][0:1:312]";
    const data = ["strat", "lithok", "onz_lk", "onz_ls", "kans_1", "kans_2", "kans_3", "kans_4", "kans_5", "kans_6", "kans_7", "kans_8", "kans_9"];
    expect(geotopCalls()).toEqual(["das", ["x[1078]", "y[1488]", "z[0:1:312]", ...data.map((n) => `${n}.${n}${range}`)].join(",")]);
    expect(world().calls.map((c) => c.method)).toEqual(["GET", "GET"]);
    expect(world().calls[1]?.url).toStartWith("https://www.dinodata.nl/opendap/GeoTOP/geotop.nc.ascii?");
  });

  test("a shifted origin in the .das moves the indices, not the cell", async () => {
    const r = await answer({ grid: { x: [13700, 278300], y: [338300, 619400] } });
    expect(geotopCalls()[1]).toStartWith("x[1077],y[1490],");
    expect(r.model.cel).toMatchObject({ xVan: 121400, yVan: 487300 });
  });

  test("one value per 100 m square for 7 days: another point in it asks nothing", async () => {
    await withSession(geotop(), async (s) => {
      await s.run(drive(ask()));
      const again = await s.run(drive(ask("121499,487399", 5)));
      expect(geotopCalls()).toHaveLength(2);
      expect(again.punt).toMatchObject({ x: 121499, y: 487399 });
      await s.run(drive(ask("121500,487300")));
      expect(geotopCalls()).toHaveLength(4);
      await s.run(drive(TestClock.adjust("6 days")));
      await s.run(drive(ask()));
      expect(geotopCalls()).toHaveLength(4);
      await s.run(drive(TestClock.adjust("2 days")));
      await s.run(drive(ask()));
      expect(geotopCalls()).toHaveLength(6);
    });
  });

  test("outside the grid is cached too", async () => {
    await withSession(geotop(), async (s) => {
      await s.run(drive(ask("176000,317500")));
      const r = await s.run(drive(ask("176050,317550")));
      expect(geotopCalls()).toEqual(["das"]);
      expect(r.reden).toContain("outside the grid");
    });
  });

  test.each<[string, object]>([
    ["holds a cell more west", { cel: { xVan: 121300, yVan: 487300 } }],
    ["holds a cell more south", { cel: { xVan: 121400, yVan: 487200 } }],
    ["says outside the grid", {}],
  ])("a stored value that %s is not used", async (_name, stored) => {
    const meta = { titel: "geotop v01r6s1", versie: "1.6.1", x0: 13600, y0: 338500, z0: -50, nx: 2646, ny: 2811, nz: 313 };
    await withSession(geotop(), async (s) => {
      const seed = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const store = yield* CacheStore;
        yield* store.put("bodem", { key: "geotop:1214:4873", body: JSON.stringify({ meta, ...stored }), kind: "json", fetchedAt: now, freshUntil: now + 3_600_000, staleUntil: now + 3_600_000 });
      });
      // on the same clock as the call, else the row is long expired and proves nothing
      await s.run(drive(seed));
      const r = await s.run(drive(ask()));
      expect(geotopCalls()).toHaveLength(2);
      expect(r.model.cel).toMatchObject({ xVan: 121400, yVan: 487300 });
      expect(r.lagen).toHaveLength(2);
    });
  });

  test("while the server is down a stored column still answers, marked stale", async () => {
    let down = false;
    const route: Route = (u, c) => (down ? text("down", 503) : geotop()(u, c));
    await withSession(route, async (s) => {
      await s.run(drive(ask()));
      down = true;
      await s.run(drive(TestClock.adjust("8 days")));
      const { r, stale } = await s.run(
        drive(
          Effect.gen(function* () {
            const ref = yield* Ref.make<StaleNote[]>([]);
            const r = yield* fast(ask()).pipe(Effect.provideService(StaleNotes, ref));
            return { r, stale: yield* Ref.get(ref) };
          }),
        ),
      );
      expect(r.lagen).toHaveLength(2);
      expect(stale).toEqual([expect.objectContaining({ source: "bodem" })]);
      expect(stale[0]?.reason).toContain("503");
    });
  });
});

describe("bodem_geotop: errors", () => {
  const OTHER = "the other bodem tools do not use it";

  test.each<[string, Server]>([
    ["another cell", { tamper: (a) => (a.x = [121500]) }],
    ["a row one north", { tamper: (a) => (a.y = [487400]) }],
    ["other heights", { tamper: (a) => (a.z = a.z.map((z) => z + 0.5)) }],
    ["a short array", { tamper: (a) => a.kans_9?.pop() }],
    ["an origin off the 100 m lines", { grid: { x: [13650, 278250] } }],
  ])("%s is an error, never a shifted cell, and is not stored", async (_name, server) => {
    await withSession(geotop(server), async (s) => {
      const cause = await causeOf(s, ask());
      expect(Cause.squash(cause)).toMatchObject({ _tag: "UpstreamError", status: 200, reason: "refused" });
      const message = clientMessage(cause, Date.now()).message;
      expect(message).toContain("GeoTOP server (dinodata.nl)");
      expect(message).toContain("the GeoTOP file changed");
      expect(message).toContain(OTHER);
      const calls = geotopCalls().length;
      await failed(s, ask());
      expect(geotopCalls()).toHaveLength(calls * 2);
    });
  });

  test.each<[string, number, Server]>([
    ["an Error body with 400", 400, { column: () => text('Error {\n    code = 400;\n    message = "bad";\n}', 400) }],
    ["an Error body with 200", 503, { column: () => text('Error {\n    code = 500;\n    message = "bad";\n}') }],
    ["an HTML page instead of the .das", 503, { das: () => text("<html>maintenance</html>") }],
  ])("%s is an error that names the server", async (_name, status, server) => {
    await withSession(geotop(server), async (s) => {
      const cause = await causeOf(s, ask());
      expect(Cause.squash(cause)).toMatchObject({ _tag: "UpstreamError", status, reason: "status" });
      const message = clientMessage(cause, Date.now()).message;
      expect(message).toStartWith("bodem upstream error");
      expect(message).toContain("GeoTOP server (dinodata.nl)");
      expect(message).toContain(OTHER);
    });
  });

  test("a 503 is retried once", async () => {
    await withSession(geotop({ das: () => text("down", 503) }), async (s) => {
      expect(await failed(s, ask())).toContain("(HTTP 503)");
      expect(geotopCalls()).toEqual(["das", "das"]);
    });
  });

  test("a body far above a real one is refused", async () => {
    await withSession(geotop({ column: () => text(`Dataset: geotop.nc\n${" ".repeat(210_000)}`) }), async (s) => {
      expect(await failed(s, ask())).toContain("200000");
    });
  });

  // a column that keeps failing is cut off too, although each .das before it answers
  test.each<[string, Server]>([
    ["503 on the .das", { das: () => text("down", 503) }],
    ["Error bodies with 200 on the .das", { das: () => text("Error {\n}") }],
    ["503 on the column", { column: () => text("down", 503) }],
    ["Error bodies with 200 on the column", { column: () => text("Error {\n}") }],
  ])("after repeated %s only GeoTOP is cut off: the other bodem tools still answer", async (_name, server) => {
    const bhr = fixture("object-bhrgt.xml");
    const others: Route = (u, c) =>
      u.hostname === "publiek.broservices.nl" ? (kindOf(u) === "bhrgt" ? xml(bhr) : undefined) : maps({ soilarea: soil("Rn44C", "Rn44C", "klei"), GHG: raster("21"), dtm_05m: raster("2.0363") })(u, c);
    const gt = geotop(server);
    await withSession((u, c) => gt(u, c) ?? others(u, c), async (s) => {
      for (let i = 0; i < 5; i++) await failed(s, ask());
      const failing = () => geotopCalls().filter((c) => (c === "das") === (server.das !== undefined)).length;
      const calls = failing();
      const message = await failed(s, ask());
      expect(calls).toBeGreaterThan(0);
      expect(failing()).toBe(calls);
      expect(message).toContain("GeoTOP server (dinodata.nl");
      expect(message).toContain(OTHER);
      expect(message).toContain("retry in");
      const place = await s.run(drive(bodemPlace({ locatie: "140000.25,455000.25" })));
      expect(place.bodem.waarde?.[0]?.code).toBe("Rn44C");
      expect(place.maaiveld.fout).toBeUndefined();
      const drilling = await s.run(drive(drillingLayers({ bhr: "BHR000000378640", register: "BHR-GT" })));
      expect(drilling.lagen.length).toBeGreaterThan(0);
    });
  });

  test("an address that is no address is an input error before any request to TNO", async () => {
    const none: Route = (u, c) => (u.pathname.includes("locatieserver") ? text('{"response":{"docs":[]}}', 200, "application/json") : geotop()(u, c));
    await withSession(none, async (s) => {
      await failed(s, ask("ergens in Twente"));
      expect(geotopCalls()).toEqual([]);
    });
  });
});
