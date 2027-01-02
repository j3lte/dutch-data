/** bodem_pointcloud: links to the AHN laser points, with a fake download server that answers as seen on 2026-12-30. */
import { describe, expect, test } from "bun:test";
import { Clock, Effect } from "effect";
import { pointCloud } from "../../../src/sources/bodem/pointcloud.ts";
import { drive, json, runTest, testSession, text, world, type Route } from "../../support/effect.ts";

const STORE = "https://fsn1.your-objectstorage.com";
const POINT = "92769.9,436407.3";
const ALL = {
  "AHN6/01_LAZ/AHN6_2026_C_92000_436000.COPC.LAZ": 217_534_000,
  "AHN5_KM/01_LAZ/AHN5_C_092000_436000.COPC.LAZ": 167_645_000,
  "AHN4_KM/01_LAZ/AHN4_C_092000_436000.COPC.LAZ": 298_720_000,
  "AHN3_KM/01_LAZ/AHN3_C_092000_436000.COPC.LAZ": 156_519_000,
  "AHN2_KM/01_LAZ/AHN2_C_092000_436000.COPC.LAZ": 67_905_800,
};

type Answer = number | (() => Response);

/** The file whose presence proves that a 403 means "not there". */
const KNOWN = "AHN5_KM/01_LAZ/AHN5_C_092000_436000.COPC.LAZ";

/** basisdata.nl redirects everything; the storage behind it knows the files and answers 403 for the rest. */
function server(files: Record<string, Answer>): Route {
  return (u) => {
    if (u.hostname === "basisdata.nl") return new Response(null, { status: 307, headers: { location: `${STORE}${u.pathname}` } });
    if (u.origin !== STORE) return undefined;
    const path = u.pathname.replace("/hwh-ahn/", "");
    const a = files[path] ?? (path === KNOWN ? 167_645_000 : undefined);
    if (typeof a === "function") return a();
    if (a === undefined) return text("<Error><Code>AccessDenied</Code></Error>", 403, "application/xml");
    return new Response(null, { status: 200, headers: a > 0 ? { "content-length": String(a) } : {} });
  };
}

// on the test clock: the requests are spaced, and a retry waits
const ask = (locatie: string) => drive(pointCloud({ locatie }));
const at = (locatie: string, files: Record<string, Answer>) => runTest(ask(locatie), { route: server(files), clock: "test" });
const down = () => text("", 503, "text/plain");

describe("bodem_pointcloud", () => {
  test("the point of issue 220: every version newest first, with size, years, licence and the official link", async () => {
    const r = await at(POINT, ALL);
    expect(r.tegel).toEqual({ naam: "092000_436000", xVan: 92000, xTot: 93000, yVan: 436000, yTot: 437000 });
    expect(r.bestanden.map((b) => [b.versie, b.gevlogen, b.grootteMB, b.licentie])).toEqual([
      ["AHN6", "2026", 217.5, "CC BY 4.0"],
      ["AHN5", "2022-2024", 167.6, "CC BY 4.0"],
      ["AHN4", "2020-2022", 298.7, "CC0 1.0"],
      ["AHN3", "2014-2019", 156.5, "CC0 1.0"],
      ["AHN2", "2007-2012", 67.9, "CC0 1.0"],
    ]);
    expect(r.bestanden.map((b) => b.link)).toEqual(Object.keys(ALL).map((p) => `https://basisdata.nl/hwh-ahn/${p}`));
    expect(r.nietGevonden).toBeUndefined();
    expect(r.fout).toBeUndefined();
    expect(r.opmerkingen?.join(" ")).not.toContain("AHN6 comes out in parts");
  });

  test("an address, and a postcode with the note that it covers more", async () => {
    const found = { response: { numFound: 1, docs: [{ type: "adres", weergavenaam: "Domplein 29, 3512JE Utrecht", centroide_ll: "POINT(5.12141 52.09073)", id: "adr-1", score: 12 }] } };
    const files = server({ "AHN4_KM/01_LAZ/AHN4_C_136000_455000.COPC.LAZ": 1_000_000 });
    const route: Route = (u, c) => (u.pathname.includes("locatieserver") ? json(found) : files(u, c));
    const r = await runTest(ask("Domplein 29, Utrecht"), { route, clock: "test" });
    expect([r.locatie, r.tegel.naam]).toEqual(["Domplein 29, 3512JE Utrecht", "136000_455000"]);
    expect(r.bestanden.map((b) => b.versie)).toEqual(["AHN4"]);
    const one = await runTest(ask("3512JE"), { route, clock: "test" });
    expect(one.opmerkingen?.[0]).toBe("A postcode covers several addresses; this is about one of them: Domplein 29, 3512JE Utrecht.");
  });

  test("only HEAD requests: no file is downloaded", async () => {
    await at(POINT, ALL);
    expect(world().calls.length).toBeGreaterThan(0);
    expect(world().calls.every((c) => c.method === "HEAD")).toBe(true);
  });

  test("AHN6 of 2025 has its own name; a version without a file is named", async () => {
    const r = await at("233500,581500", { "AHN6/01_LAZ/AHN6_2025_C_233000_581000.COPC.LAZ": 299_052_000, "AHN4_KM/01_LAZ/AHN4_C_233000_581000.COPC.LAZ": 154_457_000 });
    expect(r.bestanden.map((b) => [b.versie, b.gevlogen])).toEqual([["AHN6", "2025"], ["AHN4", "2020-2022"]]);
    expect(r.nietGevonden).toEqual(["AHN5", "AHN3", "AHN2"]);
  });

  test("no AHN6 yet: said why", async () => {
    const { "AHN6/01_LAZ/AHN6_2026_C_92000_436000.COPC.LAZ": _, ...older } = ALL;
    const r = await at(POINT, older);
    expect(r.nietGevonden).toEqual(["AHN6"]);
    expect(r.opmerkingen?.join(" ")).toContain("AHN6 comes out in parts");
  });

  test("a file that could not be checked is not called absent", async () => {
    const r = await at(POINT, { ...ALL, "AHN6/01_LAZ/AHN6_2026_C_92000_436000.COPC.LAZ": down, "AHN4_KM/01_LAZ/AHN4_C_092000_436000.COPC.LAZ": down });
    expect(r.bestanden.map((b) => b.versie)).toEqual(["AHN5", "AHN3", "AHN2"]);
    expect(r.nietGevonden).toBeUndefined();
    expect(r.fout).toHaveLength(2);
    expect(r.fout?.[0]).toStartWith("AHN6 (2026): could not be checked:");
  });

  test("nothing found while one check failed: no claim that there is nothing", async () => {
    const r = await at("55500,435500", { "AHN5_KM/01_LAZ/AHN5_C_055000_435000.COPC.LAZ": down });
    expect(r.bestanden).toEqual([]);
    expect(r.melding).toBeUndefined();
    expect(r.nietGevonden).toEqual(["AHN6", "AHN4", "AHN3", "AHN2"]);
  });

  test("no file at all: a message, not an error", async () => {
    const r = await at("55500,435500", {});
    expect(r.bestanden).toEqual([]);
    expect(r.melding).toContain("No AHN laser points for this square kilometre");
    expect(r.opmerkingen).toBeUndefined();
  });

  test("the server is down: an error", async () => {
    const e = await runTest(Effect.flip(ask(POINT)), { route: () => down(), clock: "test" });
    expect(e._tag).toMatch(/^(UpstreamError|SourceUnavailable)$/);
  });

  describe("a refusal is not an absent file", () => {
    const refuse: Route = (u) => (u.hostname === "basisdata.nl" ? text("blocked", 403) : undefined);

    test("everything refused, also the file that exists: an error that says so", async () => {
      const e = await runTest(Effect.flip(ask("55500,435500")), { route: refuse, clock: "test" });
      expect(e).toMatchObject({ _tag: "UpstreamError", reason: "overloaded", status: 403 });
      expect(e.message).toContain("basisdata.nl) refuses a file that exists");
    });

    test("nothing of it is kept: the next call finds the files", async () => {
      let blocked = true;
      const session = testSession({ route: (u, c) => (blocked ? refuse(u, c) : server(ALL)(u, c)), clock: "test" });
      try {
        await session.run(Effect.flip(ask(POINT)));
        blocked = false;
        await session.run(drive(Effect.sleep(61_000)));
        expect((await session.run(ask(POINT))).bestanden).toHaveLength(5);
      } finally {
        await session.dispose();
      }
    });

    test("a refusal that begins right after a good answer: an error, and nothing of it is kept", async () => {
      let blocked = false;
      const other = { ...ALL, "AHN5_KM/01_LAZ/AHN5_C_093000_436000.COPC.LAZ": 1_000_000 };
      const session = testSession({ route: (u, c) => (blocked ? refuse(u, c) : server(other)(u, c)), clock: "test" });
      try {
        await session.run(ask(POINT));
        blocked = true;
        expect(await session.run(Effect.flip(ask("93500,436500")))).toMatchObject({ status: 403 });
        blocked = false;
        await session.run(drive(Effect.sleep(61_000)));
        expect((await session.run(ask("93500,436500"))).bestanden.map((b) => b.versie)).toEqual(["AHN5"]);
      } finally {
        await session.dispose();
      }
    });

    test("after a refusal the server is left alone for a minute", async () => {
      const session = testSession({ route: refuse, clock: "test" });
      try {
        await session.run(Effect.flip(ask(POINT)));
        const before = session.world.calls.length;
        expect(before).toBeLessThanOrEqual(7);
        await session.run(Effect.flip(ask("55500,435500")));
        expect(session.world.calls.length).toBe(before);
      } finally {
        await session.dispose();
      }
    });

    test("the control file itself is gone (404): the files found stay, the rest is not called absent", async () => {
      const r = await at("55500,435500", { [KNOWN]: () => text("", 404), "AHN4_KM/01_LAZ/AHN4_C_055000_435000.COPC.LAZ": 1_000_000 });
      expect(r.bestanden.map((b) => b.versie)).toEqual(["AHN4"]);
      expect(r.nietGevonden).toBeUndefined();
      expect(r.fout?.[0]).toContain("may still exist");
    });

    test("a 404 is an absent file too", async () => {
      const r = await at("233500,581500", { "AHN5_KM/01_LAZ/AHN5_C_233000_581000.COPC.LAZ": () => text("", 404) });
      expect(r.nietGevonden).toContain("AHN5");
    });
  });

  test("a second call for the same square asks nothing, also not for the absent files", async () => {
    const session = testSession({ route: server(ALL), clock: "test" });
    try {
      await session.run(ask(POINT));
      const before = session.world.calls.length;
      const again = await session.run(ask("92100,436100"));
      expect(again.bestanden).toHaveLength(5);
      expect(session.world.calls.length).toBe(before);
    } finally {
      await session.dispose();
    }
  });

  test("many places in a row: at most 60 requests in 5 minutes, then an error that says when", async () => {
    const session = testSession({ route: server(ALL), clock: "test" });
    try {
      const run = (i: number) => session.run(Effect.result(ask(`${100_500 + i * 1000},436500`)));
      const results = [];
      for (let i = 0; i < 12; i++) results.push(await run(i));
      const asked = session.world.calls.filter((c) => new URL(c.url).hostname === "basisdata.nl");
      expect(asked).toHaveLength(60);
      const last = results.at(-1);
      expect(last?._tag === "Failure" ? last.failure.message : "answered").toContain("try again later");
    } finally {
      await session.dispose();
    }
  });

  test("a file that hangs holds up the others for two short tries only", async () => {
    const hang = () => new Promise<Response>(() => {});
    const route: Route = (u, c) => (u.pathname.includes("/AHN4_KM/") ? hang() : server(ALL)(u, c));
    const [ms, r] = await runTest(
      drive(
        Effect.gen(function* () {
          const start = yield* Clock.currentTimeMillis;
          const out = yield* pointCloud({ locatie: POINT });
          return [(yield* Clock.currentTimeMillis) - start, out] as const;
        }),
      ),
      { route, clock: "test" },
    );
    expect(r.bestanden.map((b) => b.versie)).toEqual(["AHN6", "AHN5", "AHN3", "AHN2"]);
    expect(r.fout?.[0]).toStartWith("AHN4 (2020-2022): could not be checked:");
    expect(ms).toBeLessThan(25_000);
  });

  test("a size the server does not give is null", async () => {
    expect((await at(POINT, { "AHN5_KM/01_LAZ/AHN5_C_092000_436000.COPC.LAZ": 0 })).bestanden[0]?.grootteMB).toBeNull();
  });

  test.each([
    ["92000,436500", "092000_436000", "091000_436000"],
    ["92049.9,436500", "092000_436000", "091000_436000"],
    ["92050,436500", "092000_436000", undefined],
    ["92949.9,436500", "092000_436000", undefined],
    ["92950,436500", "092000_436000", "093000_436000"],
    ["92500,436999.9", "092000_436000", "092000_437000"],
    ["92999,436001", "092000_436000", "093000_436000, 092000_435000, 093000_435000"],
  ])("%s lies in %s, near %s", async (locatie, naam, near) => {
    const r = await at(locatie, { "AHN5_KM/01_LAZ/AHN5_C_092000_436000.COPC.LAZ": 1_000_000 });
    expect(r.tegel.naam).toBe(naam);
    const note = r.opmerkingen?.find((n) => n.includes("edge of the square"));
    if (near) expect(note).toEndWith(`can continue in ${near}.`);
    else expect(note).toBeUndefined();
  });
});
