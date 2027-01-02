import { describe, expect, test } from "bun:test";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { bridgeOpenings, bridgeOpeningsAt } from "../../../src/sources/ndw/bridges.ts";
import { FIS } from "../../../src/sources/shared/fis.ts";
import { json, type Route, runDriven, runTest } from "../../support/effect.ts";
import { feeds, fixtureXml } from "./helpers.ts";

// fixture: NLAPN002062253700374 in progress (certain, from 15:34:42Z, no end) at 52.13482 4.663064;
// NLHAA002020469800079 planned 2026-12-18 19:36-19:42Z and 2026-12-19 12:07-12:13Z at 52.38556 4.646385
const M_LAT = 1 / 111_195;

function fisBridge(id: number, naam: string, lat: number, lon: number): Record<string, unknown> {
  return { Id: id, GeoType: "bridge", Name: naam, Geometry: `POINT (${lon} ${lat})`, City: "x", FairwayId: 1, CanOpen: true };
}

const BRIDGES = [
  fisBridge(1, "Julianabrug", 52.13482 + 80 * M_LAT, 4.663064),
  fisBridge(2, "Buitenrustbrug", 52.38556 + 400 * M_LAT, 4.646385),
  fisBridge(3, "Verre brug", 53.2, 6.5),
];

const fis: Route = (u) => {
  if (!u.href.startsWith(FIS)) return undefined;
  if (u.pathname.endsWith("/geogeneration")) return json({ GeoType: "geogeneration", GeoGeneration: 5033 });
  const all = u.pathname.endsWith("/bridge") ? BRIDGES : [];
  return json({ GeoGeneration: 5033, Offset: 0, Count: 500, TotalCount: all.length, Result: all });
};

const vild: Route = (u) =>
  u.pathname.endsWith("/vild/MapServer/1/query")
    ? json({ features: [{ attributes: { loc_nr: 4242, roadnumber: "N201", roadname: " ", first_name: "Hefbrug Uithoorn", secnd_name: "x" }, geometry: { x: 4.8, y: 52.2 } }], exceededTransferLimit: false })
    : undefined;

const pdok: Route = (u) => (u.hostname === "api.pdok.nl" ? json({ response: { numFound: 1, docs: [{ type: "woonplaats", weergavenaam: "Haarlem", centroide_ll: "POINT(4.636 52.381)" }] } }) : undefined);

/** One planned opening as DATEX II, optionally with an AlertC point instead of a usable FIS neighbour. */
function opening(id: string, ris: string, start: string, end: string, lat: number, lon: number, alertc?: number): string {
  const ac = alertc === undefined ? "" : `<loc:alertCPoint><loc:alertCMethod4PrimaryPointLocation><loc:alertCLocation><loc:specificLocation>${alertc}</loc:specificLocation></loc:alertCLocation></loc:alertCMethod4PrimaryPointLocation></loc:alertCPoint>`;
  return `<sit:situation id="${id}"><sit:situationRecord xsi:type="sit:GeneralNetworkManagement" id="${id}_01" version="1"><sit:probabilityOfOccurrence>riskOf</sit:probabilityOfOccurrence><sit:validity><com:validityTimeSpecification><com:overallStartTime>${start}</com:overallStartTime><com:overallEndTime>${end}</com:overallEndTime></com:validityTimeSpecification></sit:validity><sit:locationReference xsi:type="loc:PointLocation"><loc:externalReferencing><loc:externalLocationCode>${ris}</loc:externalLocationCode></loc:externalReferencing><loc:pointByCoordinates><loc:pointCoordinates><loc:latitude>${lat}</loc:latitude><loc:longitude>${lon}</loc:longitude></loc:pointCoordinates></loc:pointByCoordinates>${ac}</sit:locationReference><sit:generalNetworkManagementType>bridgeSwingInOperation</sit:generalNetworkManagementType></sit:situationRecord></sit:situation>`;
}

function withOpenings(extra: string[]): string {
  const xml = fixtureXml("brugopeningen.xml");
  const at = xml.lastIndexOf("</sit:situation>") + "</sit:situation>".length;
  return xml.slice(0, at) + extra.join("") + xml.slice(at);
}

const T0 = Date.parse("2026-12-18T15:40:00Z");
const routes = (bridges?: string): Route => (u, c) => feeds({ ...(bridges ? { bridges } : {}) })(u, c) ?? fis(u, c) ?? vild(u, c) ?? pdok(u, c);
type Row = { brug: Record<string, unknown>; nuOpen: boolean; openingen: { van: string; tot: string | null }[] };

async function openings(input: Record<string, unknown> = {}, bridges?: string, now = T0) {
  const r = await runDriven(bridgeOpeningsAt({ limit: 20, ...input }, now), { route: routes(bridges) });
  return { ...r, rows: r.bruggen as unknown as Row[] };
}

describe("ndw_bridge_openings", () => {
  test("three situations on two RIS codes are two bridges; the one opening now first", async () => {
    const r = await openings();
    expect(r.aantal).toBe(2);
    expect(r.rows.map((b) => b.brug.ris)).toEqual(["NLAPN002062253700374", "NLHAA002020469800079"]);
    expect(r.rows[0]).toMatchObject({ nuOpen: true, openingen: [{ van: "2026-12-18T16:34:42+01:00", tot: null }] });
    expect(r.rows[1]?.nuOpen).toBe(false);
    expect(r.rows[1]?.openingen).toEqual([
      { van: "2026-12-18T20:36:00+01:00", tot: "2026-12-18T20:42:00+01:00" },
      { van: "2026-12-19T13:07:00+01:00", tot: "2026-12-19T13:13:00+01:00" },
    ]);
    expect(r.bron).toMatch(/^NDW planningsfeed brugopeningen, /);
  });

  test("the nearest FIS bridge within 150 m names it, with the distance", async () => {
    const r = await openings();
    expect(r.rows[0]?.brug).toEqual({ naam: "Julianabrug", naamBron: "FIS (nearest, 80 m)", ris: "NLAPN002062253700374", lat: 52.13482, lon: 4.663064 });
  });

  test("a FIS bridge 400 m away is not used: no name without an AlertC code", async () => {
    const r = await openings();
    expect(r.rows[1]?.brug).toMatchObject({ naam: null, naamBron: null });
  });

  test("without a FIS bridge nearby, the VILD name of the AlertC code", async () => {
    const r = await openings({}, withOpenings([opening("X1", "NLUIT0001", "2026-12-18T17:00:00Z", "2026-12-18T17:05:00Z", 52.2, 4.8, 4242)]));
    expect(r.rows.find((b) => b.brug.ris === "NLUIT0001")?.brug).toMatchObject({ naam: "Hefbrug Uithoorn", naamBron: "VILD" });
  });

  test("at most the next 5 openings per bridge; past ones dropped", async () => {
    const extra = Array.from({ length: 7 }, (_, i) => opening(`P${i}`, "NLHAA002020469800079", `2026-12-20T0${i}:00:00Z`, `2026-12-20T0${i}:05:00Z`, 52.38556, 4.646385));
    const r = await openings({}, withOpenings(extra), Date.parse("2026-12-18T19:50:00Z"));
    const haa = r.rows.find((b) => b.brug.ris === "NLHAA002020469800079");
    expect(haa?.openingen).toHaveLength(5);
    expect(haa?.openingen[0]?.van).toBe("2026-12-19T13:07:00+01:00");
  });

  test("naam matches word prefixes, accents and case ignored", async () => {
    expect((await openings({ naam: "juli" })).rows.map((b) => b.brug.naam)).toEqual(["Julianabrug"]);
    expect((await openings({ naam: "brug" })).rows).toHaveLength(0);
  });

  test("bij: within 15 km, nearest first", async () => {
    const r = await openings({ bij: "Haarlem" });
    expect(r.bij).toMatchObject({ naam: expect.any(String) });
    expect(r.rows.map((b) => b.brug.ris)).toEqual(["NLHAA002020469800079"]);
    expect(r.rows[0]?.brug.afstandKm).toBe(0.9);
  });

  test("limit cuts the bridges, aantal stays", async () => {
    const r = await openings({ limit: 1 });
    expect(r.rows).toHaveLength(1);
    expect(r.aantal).toBe(2);
  });

  test("the tool allows 180 s and reads the clock: after both planned openings only the open bridge is left", async () => {
    const { source } = await import("../../../src/sources/ndw/index.ts");
    expect(source.tools.find((t) => t.name === "ndw_bridge_openings")?.deadlineSeconds).toBe(180);
    const r = await runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-19T12:30:00Z"));
        // the throttle waits on the clock: run the call in a fiber and move time on
        const fiber = yield* Effect.forkChild(bridgeOpenings({ limit: 20 }));
        for (let i = 0; i < 20; i++) yield* TestClock.adjust("1 second");
        return yield* Fiber.join(fiber);
      }),
      { route: routes(), clock: "test" },
    );
    expect((r.bruggen as unknown as Row[]).map((b) => b.brug.ris)).toEqual(["NLAPN002062253700374"]);
  });

  test("open for more than 2 hours without an end time: not nuOpen but stale-flagged, after the bridges open now", async () => {
    const r = await openings({}, undefined, Date.parse("2026-12-18T18:00:00Z"));
    const apn = r.rows.find((b) => b.brug.ris === "NLAPN002062253700374");
    expect(apn).toMatchObject({ nuOpen: false, openSinds: "2026-12-18T16:34:42+01:00" });
    expect(String(r.let)).toMatch(/1 bridge.*more than 2 hours/);
  });

  test("a feed without publicationTime says unknown time, not 1970", async () => {
    const r = await openings({}, fixtureXml("brugopeningen.xml").replace(/<com:publicationTime>[^<]*<\/com:publicationTime>/, ""));
    expect(r.bron).toBe("NDW planningsfeed brugopeningen, unknown time");
  });
});

describe("ndw_bridge_openings: url", () => {
  test("one url after bron, also when no bridge matches", async () => {
    const r = await openings();
    expect(r.url).toBe("https://docs.ndw.nu/producten/situatieberichten-v3/planningsfeed-brugopeningen/");
    expect(Object.keys(r).indexOf("url")).toBe(Object.keys(r).indexOf("bron") + 1);
    const none = await openings({ naam: "bestaatniet" });
    expect(none.aantal).toBe(0);
    expect(none.url).toBe("https://docs.ndw.nu/producten/situatieberichten-v3/planningsfeed-brugopeningen/");
  });
});

describe("ndw_bridge_openings: an opening with an end time", () => {
  const xml = withOpenings([opening("p1", "NLTEST1", "2026-12-18T15:30:00Z", "2026-12-18T15:50:00Z", 53.2, 6.5).replace("riskOf", "certain")]);
  const test1 = async (now: number) => (await openings({ naam: "Verre" }, xml, now)).rows[0];

  test("is open now while it runs", async () => {
    expect(await test1(T0)).toMatchObject({ nuOpen: true });
  });
  test("is gone once the end has passed, and not open before the start", async () => {
    expect(await test1(T0 + 3_600_000)).toBeUndefined();
    expect(await test1(T0 - 3_600_000)).toMatchObject({ nuOpen: false });
  });
});
