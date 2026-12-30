/** bodem_pointcloud: links to the AHN laser points, with a fake download server that answers as seen on 2026-12-30. */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { pointCloud } from "../../../src/sources/bodem/pointcloud.ts";
import { runTest, text, world, type Route } from "../../support/effect.ts";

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

/** basisdata.nl redirects everything; the storage behind it knows the files and answers 403 for the rest. */
function server(files: Record<string, Answer>): Route {
  return (u) => {
    if (u.hostname === "basisdata.nl") return new Response(null, { status: 307, headers: { location: `${STORE}${u.pathname}` } });
    if (u.origin !== STORE) return undefined;
    const a = files[u.pathname.replace("/hwh-ahn/", "")];
    if (typeof a === "function") return a();
    if (a === undefined) return text("<Error><Code>AccessDenied</Code></Error>", 403, "application/xml");
    return new Response(null, { status: 200, headers: a > 0 ? { "content-length": String(a) } : {} });
  };
}

const quick = { ...UpstreamSettings.defaultValue(), backoffMs: 1 };
const at = (locatie: string, files: Record<string, Answer>) => runTest(pointCloud({ locatie }).pipe(Effect.provideService(UpstreamSettings, quick)), { route: server(files) });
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
    const r = await at(POINT, { ...ALL, "AHN6/01_LAZ/AHN6_2026_C_92000_436000.COPC.LAZ": down, "AHN5_KM/01_LAZ/AHN5_C_092000_436000.COPC.LAZ": down });
    expect(r.bestanden.map((b) => b.versie)).toEqual(["AHN4", "AHN3", "AHN2"]);
    expect(r.nietGevonden).toBeUndefined();
    expect(r.fout).toHaveLength(2);
    expect(r.fout?.[0]).toStartWith("AHN6 (2026): could not be checked:");
  });

  test("nothing found while one check failed: no claim that there is nothing", async () => {
    const r = await at(POINT, { "AHN5_KM/01_LAZ/AHN5_C_092000_436000.COPC.LAZ": down });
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
    const e = await runTest(Effect.flip(pointCloud({ locatie: POINT })).pipe(Effect.provideService(UpstreamSettings, quick)), { route: () => down() });
    expect(e._tag).toMatch(/^(UpstreamError|SourceUnavailable)$/);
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
