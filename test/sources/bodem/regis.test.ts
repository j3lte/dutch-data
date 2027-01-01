/** bodem_regis: requests, cache, answer, errors. Offline, against a made-up REGIS II server. */
import { describe, expect, test } from "bun:test";
import { Cause, Clock, Effect, Ref } from "effect";
import { TestClock } from "effect/testing";
import { StaleNotes, type StaleNote } from "../../../src/core/cache/stale.ts";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { clientMessage } from "../../../src/core/errors.ts";
import { geotopProfile } from "../../../src/sources/bodem/geotop.ts";
import { UNITS } from "../../../src/sources/bodem/regis-codes.ts";
import { regisProfile } from "../../../src/sources/bodem/regis.ts";
import { drive, runTest, text, world, type Route } from "../../support/effect.ts";
import { geotop, geotopCalls } from "./geotop-helpers.ts";
import { COLUMN, NOTHING, regis, regisCalls, type Row, type Server } from "./regis-helpers.ts";
import { causeOf, failed, fast, withSession } from "./session.ts";

const HERE = "136950,455950";
const SEA = "50000,500000";
const TERMS =
  'Source: TNO Geologische Dienst Nederland. Two statements on its use: the national register lists REGIS II as CC0 without restrictions; the file says only "cc-by-" and names www.dinoloket.nl as its source, whose disclaimer allows personal, non-commercial use, otherwise prior written permission of TNO is needed: https://www.dinoloket.nl/disclaimer';
const LAYER_KEYS = ["vanM", "totM", "vanMNAP", "totMNAP", "eenheid", "naam", "khMPerDag", "khSdMPerDag", "kvMPerDag", "kvSdMPerDag", "kDM2PerDag", "cDagen"];

const ask = (locatie = HERE, diepteM?: number) => regisProfile({ locatie, diepteM });
const answer = (server: Server = {}, locatie = HERE, diepteM?: number) => runTest(ask(locatie, diepteM), { route: regis(server) });
const notes = (r: { opmerkingen?: string[] }) => (r.opmerkingen ?? []).join("\n");
const mv: Row = { code: "mv", top: 1 };
const sand: Row = { code: "NUBXz2", top: 1, bottom: 0, kh: 5, kD: 5, sdh: 1 };

describe("bodem_regis: the answer", () => {
  test("has the fixed keys, the model, the cell, the terms, the citation and the address of the column", async () => {
    const r = await answer();
    expect(Object.keys(r)).toEqual(["locatie", "punt", "soortGegeven", "model", "bovenkantMNAP", "bovenkant", "bereiktM", "lagen", "opmerkingen", "voorwaarden", "bron", "bestand"]);
    expect(r.soortGegeven).toBe("model");
    expect(r.punt).toMatchObject({ x: 136950, y: 455950 });
    expect(r.model).toEqual({ naam: "REGIS II", versie: "2.2.3", celM: 100, cel: { xVan: 136900, xTot: 137000, yVan: 455900, yTot: 456000 } });
    expect([r.bovenkantMNAP, r.bereiktM]).toEqual([10, 70.25]);
    expect(r.bovenkant).toContain("water bottom");
    expect(r.voorwaarden).toBe(TERMS);
    expect(r.bron).toBe("TNO - GDN (2025) BRO REGIS II v2.2.3, https://www.dinoloket.nl/ondergrondmodellen/kaart");
    expect(r.bestand).toBe(world().calls.at(-1)?.url);
  });

  test("gives each layer as the file has it: depth from the top, m NAP, name, and null for what is not there", async () => {
    const { lagen } = await answer();
    for (const l of lagen) expect(Object.keys(l)).toEqual(LAYER_KEYS);
    const nap = (l: { naam: string | null }) => l.naam;
    expect(lagen.map((l) => LAYER_KEYS.filter((k) => k !== "naam").map((k) => l[k as keyof typeof l]))).toEqual([
      [0, 2, 10, 8, "NUhlc", null, null, null, null, null, null],
      [2, 2.5, 8, 7.5, "NUBXz2", 6, 2, null, null, null, null],
      [2.5, 6.5, 7.5, 3.5, "NUBXz3", 5, 2.5, null, null, 12.5, null],
      [6.5, 8.5, 3.5, 1.5, "NUWAk1", null, null, 0.002, 0.001, null, 1000],
      [8.5, 28.5, 1.5, -18.5, "NUMSc", 2, 1, 0.01, 0.02, 40, 2000],
      [28.5, 70.25, -18.5, -60.25, "CKMAq", null, null, null, null, 300, null],
    ]);
    expect(lagen.map(nap)).toEqual([
      "Holocene afzettingen, complexe eenheid",
      "Formatie van Boxtel, tweede zandige eenheid",
      "Formatie van Boxtel, derde zandige eenheid",
      "Formatie van Waalre, eerste kleiige eenheid",
      "Formatie van Maassluis, complexe eenheid",
      "Formatie van Maastricht, kalksteeneenheid",
    ]);
  });

  test("depths have no float noise", async () => {
    const { lagen } = await answer({ rows: [{ code: "mv", top: 5.04 }, { code: "NUhlc", top: 5.04, bottom: -5.57 }, { code: "NUBXz2", top: -5.57, bottom: -5.61, kh: 5 }] });
    expect(lagen.map((l) => [l.vanM, l.totM])).toEqual([[0, 10.61], [10.61, 10.65]]);
  });

  test("the notes of every column say what the model is not, each once", async () => {
    const r = await answer({ rows: [mv, sand] });
    expect(r.opmerkingen).toHaveLength(6);
    const all = notes(r);
    for (const part of ["1:100,000", "not a measurement", "a street or a building site", "https://www.broloket.nl/", "not electrical conductivity (bodem_cpt, bodem_resistivity)", "salt or fresh", "never 0 and never impermeable", "only the part of a layer below the model's own groundwater table", "the whole layer", "standard deviation", "one value for the whole unit", "a sum of c or kD misses", "ends at 0 m NAP", "which does not mean impermeable"])
      expect(all.split(part).length - 1, part).toBe(1);
  });

  test("names the layers without any value, how thick they are, and a reason only where TNO gives one", async () => {
    const all = notes(await answer());
    expect(all).toContain("TNO gives no values for NUhlc (2 m: Holocene layers, which vary too much");
    expect(all).toContain("missing knowledge: such a layer can hold clay as well as sand");
    expect(all).not.toContain("no reason");
    expect(notes(await answer({ rows: [mv, { code: "NUgsc", top: 1, bottom: -94.4 }] }))).toContain("NUgsc (95.4 m: layers pushed up by land ice");
    const other = notes(await answer({ rows: [mv, { code: "NUBXz3", top: 1, bottom: 0 }] }));
    expect(other).toContain("no values for NUBXz3 (1 m), and no reason");
    expect(other).not.toContain("missing knowledge");
  });

  test.each<[string, Row]>([["no kD", { code: "NUBXz2", top: 1, bottom: 0, kh: 5, sdh: 1 }], ["kD 0", { ...sand, kD: 0 }]])("sand with kh and %s lies above the groundwater table, and is not impermeable", async (_name, row) => {
    const all = notes(await answer({ rows: [mv, row, { code: "NUBXz3", top: 0, bottom: -1, kh: 5, kD: 5, sdh: 1 }] }));
    expect(all).toContain("(NUBXz2): next to nothing of the layer lies below the groundwater table of the model. It is not impermeable.");
  });

  test("a kD of 0 is given as 0", async () => {
    expect((await answer({ rows: [mv, { ...sand, kD: 0 }] })).lagen[0]?.kDM2PerDag).toBe(0);
  });

  test("limestone has kD only; without it, it lies above the groundwater table", async () => {
    expect(notes(await answer())).toContain("Limestone has kD only");
    const dry = notes(await answer({ rows: [mv, { code: "CKGPq", top: 1, bottom: 0 }] }));
    expect(dry).toContain("Limestone has kD only, for the part below the groundwater table");
    expect(dry).not.toMatch(/no values for|missing knowledge/);
    expect(notes(await answer({ rows: [mv, { code: "CKVAc", top: 1, bottom: 0, kh: 1, kv: 1, kD: 1, c: 1, sdh: 0.5, sdv: 0.5 }] }))).not.toContain("Limestone");
  });

  test("a value without its standard deviation: not given, not 0", async () => {
    const clay: Row = { code: "NUDRGIk1", top: 1, bottom: 0, kv: 0.003, c: 333 };
    expect(notes(await answer({ rows: [mv, clay] }))).toContain("No standard deviation for NUDRGIk1: not given, not 0.");
    expect(notes(await answer({ rows: [mv, { ...clay, sdv: 0.001 }] }))).not.toContain("No standard deviation");
    expect(notes(await answer({ rows: [mv, { code: "NUBXz2", top: 1, bottom: 0, kh: 5, kD: 5 }] }))).toContain("No standard deviation for NUBXz2");
  });

  // TNO 2017: a few cells have a unit of minus 1 to 9 cm, without values
  test("a unit with its top below its bottom is left out and named; the rest of the column answers", async () => {
    const rows: Row[] = [mv, sand, { code: "NUEEz3", top: 0, bottom: 0.01 }, { code: "NUDRz1", top: 0.01, bottom: -3, kh: 9, kD: 27, sdh: 4 }];
    const r = await answer({ rows });
    expect(r.lagen.map((l) => l.eenheid)).toEqual(["NUBXz2", "NUDRz1"]);
    expect(notes(r)).toContain("Left out: NUEEz3, whose top is below its bottom");
    expect(notes(r)).not.toMatch(/has no layer between|overlap|not shown/);
    // nothing else there: no column
    expect((await answer({ rows: [mv, { code: "NUEEz3", top: 1, bottom: 1.01 }] })).reden).toContain("not modelled");
  });

  test("says where the file has no layer, and where two overlap", async () => {
    const deep: Row = { code: "NUDRz1", top: -2, bottom: -3, kh: 9, kD: 27, sdh: 4 };
    const gap = await answer({ rows: [mv, sand, deep] });
    expect(notes(gap)).toContain("The file has no layer between 0 and -2 m NAP.");
    expect(notes(gap)).not.toContain("overlap");
    const overlap = notes(await answer({ rows: [mv, sand, { ...deep, top: 0.5 }] }));
    expect(overlap).toContain("Two layers of the file overlap between 0 and 0.5 m NAP.");
    expect(overlap).not.toContain("has no layer between");
    expect(notes(await answer())).not.toMatch(/has no layer between|overlap/);
  });

  test("a gap between the top and the first layer is said, also when diepteM ends in it", async () => {
    const rows: Row[] = [mv, { code: "NUDRz1", top: -2, bottom: -3, kh: 9, kD: 27, sdh: 4 }];
    expect(notes(await answer({ rows }))).toContain("The file has no layer between 1 and -2 m NAP.");
    const shallow = await runTest(ask(HERE, 2), { route: regis({ rows }) });
    expect([shallow.lagen, shallow.bereiktM]).toEqual([[], 0]);
    expect(notes(shallow)).toContain("The file has no layer between 1 and -2 m NAP.");
    expect(notes(shallow)).toContain("Deeper layers not shown: 1.");
  });

  test("a gap that starts above diepteM is said, one below it is not", async () => {
    const rows: Row[] = [mv, sand, { code: "NUDRz1", top: -2, bottom: -3, kh: 9, kD: 27, sdh: 4 }];
    const upTo = async (diepteM: number) => notes(await runTest(ask(HERE, diepteM), { route: regis({ rows }) }));
    expect(await upTo(2)).toContain("The file has no layer between 0 and -2 m NAP.");
    expect(await upTo(1)).not.toContain("has no layer between");
  });

  test("a first layer above the top is no overlap of two layers", async () => {
    const r = await answer({ rows: [{ code: "mv", top: 0.5 }, sand] });
    expect(r.lagen[0]?.vanM).toBe(-0.5);
    expect(notes(r)).toContain("The first layer starts above the top of the model in this cell");
    expect(notes(r)).not.toContain("overlap");
    expect(notes(await answer())).not.toContain("starts above the top");
  });

  test("names the layers whose standard deviation is above the value", async () => {
    expect(notes(await answer())).toContain("larger than the value: NUMSc.");
    expect(notes(await answer({ rows: [mv, { ...sand, sdh: 5.1 }] }))).toContain("larger than the value: NUBXz2.");
    expect(notes(await answer({ rows: [mv, { ...sand, sdh: 5 }] }))).not.toContain("larger than the value");
  });

  test("a depth keeps the layers that start above it, whole, and says what is left out", async () => {
    const r = await answer({}, HERE, 7);
    expect([r.gevraagdeDiepteM, r.bereiktM]).toEqual([7, 8.5]);
    expect(r.lagen.map((l) => l.eenheid)).toEqual(["NUhlc", "NUBXz2", "NUBXz3", "NUWAk1"]);
    expect(r.lagen.at(-1)?.cDagen).toBe(1000);
    expect(notes(r)).toContain("Deeper layers not shown: 2.");
    expect(notes(r)).toContain("ends at -60.25 m NAP");
    // notes are about what is shown
    expect(notes(r)).not.toContain("Limestone");
    // one that starts on the depth is below it
    expect((await answer({}, HERE, 2)).lagen).toHaveLength(1);
    const all = await answer({}, HERE, 1600);
    expect([all.lagen.length, all.gevraagdeDiepteM, all.bereiktM]).toEqual([6, 1600, 70.25]);
    expect(notes(all)).not.toContain("not shown");
  });

  test("a code without a name stays a code", async () => {
    const r = await answer({ rows: [mv, { ...sand, code: "NUXXz9" }] });
    expect(r.lagen[0]).toMatchObject({ eenheid: "NUXXz9", naam: null });
    expect(notes(r)).toContain("naam null");
    expect(notes(await answer())).not.toContain("naam null");
  });

  test("another version than the names: said, and cited without a year", async () => {
    const r = await answer({ grid: { title: "REGIS v02r3s0" } });
    expect(r.model.versie).toBe("2.3.0");
    expect(r.bron).toBe("TNO - GDN BRO REGIS II v2.3.0, https://www.dinoloket.nl/ondergrondmodellen/kaart");
    expect(notes(r)).toContain("Unit names are those of REGIS II 2.2.3");
    expect(notes(await answer())).not.toContain("Unit names");
  });

  test("the point as typed decides the cell, not the rounded one", async () => {
    expect((await answer({}, "136900,455900")).model.cel).toMatchObject({ xVan: 136900, yVan: 455900 });
    expect((await answer({}, "136899.99,455899.99")).model.cel).toMatchObject({ xVan: 136800, yVan: 455800 });
  });

  test("keeps the notes of the place", async () => {
    expect((await answer({}, "5.1214,52.0907")).opmerkingen?.[0]).toContain("swapped");
  });
});

test("the codes and names are the ones compared with TNO's table, in the order of the file", () => {
  // Compared on 2027-01-01 with the layer names of REGIS.nc v2.2.3 and with Table 4.2 of TNO's memo. After a change that
  // was compared again, put the new hash here.
  expect(new Bun.CryptoHasher("sha256").update(JSON.stringify(Object.entries(UNITS))).digest("hex")).toBe("8879058afa60bfa923e3317aefcfff94b5d10b7e37c605ba88da9b90d83e5a25");
});

test("every unit has a name of its own that ends with the kind and number of its code", () => {
  const names = Object.values(UNITS);
  expect(names).toHaveLength(131);
  expect(new Set(names).size).toBe(131);
  const ends: Record<string, string> = { z: "zandige eenheid", k: "kleiige eenheid", v: "venige eenheid", b: "bruinkooleenheid", c: "complexe eenheid", q: "kalksteeneenheid" };
  const order = ["", "eerste ", "tweede ", "derde ", "vierde ", "vijfde "];
  for (const [code, naam] of Object.entries(UNITS)) {
    const [, kind = "", number = "0"] = /([zkvbcq])(\d?)$/.exec(code) ?? [];
    expect(naam, code).toEndWith(`, ${order[Number(number)]}${ends[kind]}`);
  }
});

describe("bodem_regis: no column", () => {
  test("nothing modelled in the cell: a reason, the cell, terms and citation", async () => {
    const r = await answer({ rows: NOTHING }, SEA);
    expect(r.reden).toContain("not modelled");
    expect([r.lagen, r.bovenkantMNAP, r.bereiktM]).toEqual([[], null, 0]);
    expect(r.model.cel).toMatchObject({ xVan: 50000, yVan: 500000 });
    expect(r.voorwaarden).toBe(TERMS);
    expect(r.bestand).toContain("x[500],y[2000]");
    expect(r).not.toHaveProperty("bovenkant");
    expect(r).not.toHaveProperty("opmerkingen");
  });

  test("outside the grid: only the .das is read, and it is cached", async () => {
    const small: Partial<NonNullable<Server["grid"]>> = { x: [0, 100000] };
    await withSession(regis({ grid: small }), async (s) => {
      const r = await s.run(drive(ask()));
      expect(r.reden).toContain("outside the grid");
      expect(r.model).not.toHaveProperty("cel");
      expect(r).not.toHaveProperty("bestand");
      expect(r.bron).toContain("REGIS II v2.2.3");
      await s.run(drive(ask()));
      expect(regisCalls()).toEqual(["das"]);
    });
  });
});

describe("bodem_regis: requests and cache", () => {
  test("GETs the .das and one column, with the cell's indices, the names and every array once", async () => {
    await answer();
    const data = ["top", "bottom", "kh", "kv", "kD", "c", "sdh", "sdv"];
    expect(regisCalls()).toEqual(["das", ["x[1369]", "y[1559]", "layer", ...data.map((n) => `${n}.${n}[0:1:*][1559][1369]`)].join(",")]);
    expect(world().calls.map((c) => c.method)).toEqual(["GET", "GET"]);
  });

  test("a shifted origin in the .das moves the indices, not the cell", async () => {
    const r = await answer({ grid: { x: [100, 280100], y: [299800, 624800] } });
    expect(regisCalls()[1]).toStartWith("x[1368],y[1561],");
    expect(r.model.cel).toMatchObject({ xVan: 136900, yVan: 455900 });
  });

  test("one value per 100 m square for 7 days: another point or depth in it asks nothing", async () => {
    await withSession(regis(), async (s) => {
      await s.run(drive(ask()));
      expect((await s.run(drive(ask("136999,455901", 1)))).lagen).toHaveLength(1);
      expect(regisCalls()).toHaveLength(2);
      await s.run(drive(ask("137000,455950")));
      expect(regisCalls()).toHaveLength(4);
      await s.run(drive(TestClock.adjust("6 days")));
      await s.run(drive(ask()));
      expect(regisCalls()).toHaveLength(4);
      await s.run(drive(TestClock.adjust("2 days")));
      await s.run(drive(ask()));
      expect(regisCalls()).toHaveLength(6);
    });
  });

  test("GeoTOP and REGIS II of one cell are two values in the cache", async () => {
    const [g, r] = [geotop(), regis()];
    await withSession((u, c) => r(u, c) ?? g(u, c), async (s) => {
      await s.run(drive(geotopProfile({ locatie: HERE, diepteM: 30 })));
      const own = await s.run(drive(ask()));
      expect(own.lagen).toHaveLength(6);
      expect(own.model.naam).toBe("REGIS II");
    });
  });

  test("a stored value of another cell is not used", async () => {
    const meta = { titel: "REGIS v02r2s3", versie: "2.2.3", x0: 0, y0: 300000, nx: 2800, ny: 3250 };
    await withSession(regis(), async (s) => {
      const seed = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const store = yield* CacheStore;
        yield* store.put("bodem", { key: "regis:1369:4559", body: JSON.stringify({ meta, cel: { xVan: 136800, yVan: 455900 }, column: { units: [] } }), kind: "json", fetchedAt: now, freshUntil: now + 3_600_000, staleUntil: now + 3_600_000 });
      });
      await s.run(drive(seed));
      expect((await s.run(drive(ask()))).lagen).toHaveLength(6);
    });
  });

  test("while the server is down a stored column still answers, marked stale", async () => {
    let down = false;
    const route: Route = (u, c) => (down ? text("down", 503) : regis()(u, c));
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
      expect(r.lagen).toHaveLength(6);
      expect(stale).toEqual([expect.objectContaining({ source: "bodem" })]);
    });
  });
});

describe("bodem_regis: errors", () => {
  const USERS = "the other bodem tools do not use this server";

  test.each<[string, Server]>([
    ["another cell", { tamper: (l) => l.map((s) => (s.startsWith("x,") ? "x, 137000" : s)) }],
    ["a short array", { tamper: (l) => l.slice(0, -1) }],
    ["an origin off the 100 m lines", { grid: { x: [50, 280050] } }],
  ])("%s is an error, never a shifted cell, and is not stored", async (_name, server) => {
    await withSession(regis(server), async (s) => {
      const cause = await causeOf(s, ask());
      expect(Cause.squash(cause)).toMatchObject({ _tag: "UpstreamError", status: 200, reason: "refused" });
      const message = clientMessage(cause, Date.now()).message;
      for (const part of ["REGIS II server (dinodata.nl)", "the REGIS II file changed", USERS]) expect(message).toContain(part);
      const calls = regisCalls().length;
      await failed(s, ask());
      expect(regisCalls()).toHaveLength(calls * 2);
    });
  });

  test.each<[string, number, Server]>([
    ["an Error body with 400", 400, { column: () => text('Error {\n    code = 400;\n    message = "bad";\n}', 400) }],
    ["an Error body with 200", 503, { column: () => text('Error {\n    code = 500;\n    message = "bad";\n}') }],
    ["an HTML page instead of the .das", 503, { das: () => text("<html>maintenance</html>") }],
  ])("%s is an error that names the server", async (_name, status, server) => {
    await withSession(regis(server), async (s) => {
      const cause = await causeOf(s, ask());
      expect(Cause.squash(cause)).toMatchObject({ _tag: "UpstreamError", status, reason: "status" });
      expect(clientMessage(cause, Date.now()).message).toContain("REGIS II server (dinodata.nl)");
    });
  });

  const failing = { das: () => text("down", 503) };
  const failingColumn = { column: () => text("down", 503) };
  test.each<[string, Server]>([["the .das", failing], ["the column", failingColumn]])("after repeated 503s on %s only REGIS II is cut off: GeoTOP still answers", async (_name, server) => {
    const [g, r] = [geotop(), regis(server)];
    await withSession((u, c) => r(u, c) ?? g(u, c), async (s) => {
      for (let i = 0; i < 5; i++) await failed(s, ask());
      expect(await failed(s, ask())).toContain("retry in");
      expect((await s.run(drive(geotopProfile({ locatie: HERE, diepteM: 30 })))).lagen).toHaveLength(2);
    });
  });

  test("the other way round: with GeoTOP cut off, REGIS II still answers", async () => {
    const [g, r] = [geotop(failing), regis()];
    await withSession((u, c) => r(u, c) ?? g(u, c), async (s) => {
      const layers = () => geotopProfile({ locatie: HERE, diepteM: 30 });
      for (let i = 0; i < 5; i++) await failed(s, layers());
      expect(await failed(s, layers())).toContain("retry in");
      expect(geotopCalls().length).toBeGreaterThan(0);
      expect((await s.run(drive(ask()))).lagen).toHaveLength(COLUMN.length - 3);
    });
  });
});
