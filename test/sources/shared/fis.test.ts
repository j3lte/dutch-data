import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { FIS, fairwayNames, fisList, operatingTimes } from "../../../src/sources/shared/fis.ts";
import { AppConfig } from "../../../src/core/config.ts";
import { Cache } from "../../../src/core/cache/cache.ts";
import { UpstreamError } from "../../../src/core/errors.ts";
import { latch, proveTwoAtATime } from "../../support/latch.ts";
import { drive, json, runDriven, testSession, text, world } from "../../support/effect.ts";
import type { Route } from "../../support/effect.ts";

const C = { source: "rws", breakerKey: "rws-fis" };

function bridge(i: number): Record<string, unknown> {
  return {
    Id: 1000 + i,
    GeoType: "bridge",
    Name: `Brug ${i}`,
    Geometry: "POINT (4.48 51.91)",
    VinCode: "7058",
    RouteId: 31596,
    RouteKmBegin: 12.252,
    City: "Rotterdam",
    FairwayId: 9917,
    CanOpen: i % 2 === 0,
    IsRemoteControlled: false,
    PhoneNumber: "010-1234567",
    OperatingTimesId: 32795,
  };
}

const SCHEDULE = {
  Id: 32795,
  Name: "Bedientijden spoorbrug",
  NormalSchedules: [
    {
      From: "--01-05",
      Mon: { OperatingTimes: [{ FromTime: "06:00", ToTime: "22:00" }] },
      Sat: { OperatingTimes: [{ FromTime: "08:00", ToTime: "16:00" }] },
      Sun: { OperatingTimes: [{ FromTime: "00:00", ToTime: "23:59", Recommendation: "GEEN" }] },
      Holiday: { OperatingTimes: [] },
    },
  ],
  HolidaySchedules: [{ OperatingTimes: [{ FromTime: "09:00", ToTime: "20:00" }], Holiday: "EASTER", OffsetDays: 0 }],
  ExceptionSchedules: [{ OperatingTimes: [{ FromTime: "06:00", ToTime: "16:00" }], ValidOnDay: "--12-24" }],
  OperatingPeriods: [{ huge: true }],
};

interface Fake {
  gens?: number[];
  bridges?: number;
  gone?: number;
}

/** FIS: geogeneration answers `gens` in turn; lists page by 500 (the server's silent cap); `gone` answers 410. */
function fis(o: Fake = {}): Route {
  const gens = [...(o.gens ?? [5033])];
  const bridges = Array.from({ length: o.bridges ?? 1200 }, (_, i) => bridge(i));
  return (u) => {
    if (!u.href.startsWith(FIS)) return undefined;
    if (u.pathname.endsWith("/geogeneration")) return json({ GeoType: "geogeneration", GeoGeneration: gens.length > 1 ? gens.shift() : gens[0] });
    const [, gen, type] = /\/(\d+)\/(\w+)$/.exec(u.pathname) ?? [];
    if (Number(gen) === o.gone) return text("Generation is no longer available", 410);
    const offset = Number(u.searchParams.get("offset") ?? 0);
    const all: unknown[] = type === "bridge" ? bridges : type === "lock" ? [bridge(99)] : type === "operatingtimes" ? [SCHEDULE] : type === "fairway" ? [{ Id: 1, Name: "Maas" }, { Id: 2, Name: "Maas" }, { Id: 3, Name: "Waal" }] : [];
    return json({ GeoGeneration: Number(gen), Offset: offset, Count: 500, TotalCount: all.length, Result: all.slice(offset, offset + 500) });
  };
}

function listCalls(): string[] {
  return world().calls.map((c) => new URL(c.url)).filter((u) => !u.pathname.endsWith("/geogeneration")).map((u) => `${u.pathname.split("/").slice(-2).join("/")}@${u.searchParams.get("offset")}`);
}

describe("fisList", () => {
  test("pages by 500 until TotalCount, after one geogeneration request", async () => {
    const list = await runDriven(fisList(C, "bridge"), { route: fis() });
    expect(list).toHaveLength(1200);
    expect(listCalls()).toEqual(["5033/bridge@0", "5033/bridge@500", "5033/bridge@1000"]);
    expect(world().calls[1]?.url).toContain("count=500");
  });

  test("projection: our fields only, POINT is lon lat", async () => {
    const [b] = await runDriven(fisList(C, "bridge"), { route: fis({ bridges: 1 }) });
    expect(b).toEqual({ id: 1000, naam: "Brug 0", soort: "bridge", vaarwegId: 9917, plaats: "Rotterdam", lat: 51.91, lon: 4.48, kanOpenen: true, afstandBediend: false, telefoon: "010-1234567", bedieningstijdenId: 32795, parentId: null, routeKm: 12.252 });
  });

  test("a POLYGON gives a point inside it", async () => {
    const route: Route = (u) =>
      u.pathname.endsWith("/geogeneration")
        ? json({ GeoGeneration: 1 })
        : json({ TotalCount: 1, Result: [{ Id: 1, Name: "Sluis", Geometry: "POLYGON ((5 52, 5.002 52, 5.002 52.002, 5 52.002, 5 52))" }] });
    const [l] = await runDriven(fisList(C, "lock"), { route });
    expect(l?.lat).toBeCloseTo(52.001, 3);
    expect(l?.lon).toBeCloseTo(5.001, 3);
  });

  test("410 for an old generation: fetch the generation again and retry once", async () => {
    const list = await runDriven(fisList(C, "bridge"), { route: fis({ gens: [5000, 5033], gone: 5000, bridges: 2 }) });
    expect(list).toHaveLength(2);
    expect(world().calls.filter((c) => c.url.endsWith("/geogeneration"))).toHaveLength(2);
    expect(listCalls()).toEqual(["5000/bridge@0", "5033/bridge@0"]);
  });

  test("a second call in the same process makes no request", async () => {
    await runDriven(Effect.flatMap(fisList(C, "bridge"), () => fisList(C, "bridge")), { route: fis({ bridges: 2 }) });
    expect(world().calls).toHaveLength(2);
  });
});

describe("fisList: shape drift and generations", () => {
  function only(body: unknown): Route {
    return (u) => (u.pathname.endsWith("/geogeneration") ? json({ GeoGeneration: 7 }) : json(body));
  }

  test("a page without a Result array is an UpstreamError naming FIS, not a crash", async () => {
    const e = await runDriven(Effect.flip(fisList(C, "bridge")), { route: only({ TotalCount: 3, Result: "x" }) });
    expect(e).toBeInstanceOf(UpstreamError);
    expect(e.message).toContain("FIS");
  });

  test("a page without its TotalCount is refused, not taken for the whole list", async () => {
    const e = await runDriven(Effect.flip(fisList(C, "bridge")), { route: only({ Result: [bridge(1)] }) });
    expect(e).toMatchObject({ source: "rws", status: 200, reason: "refused" });
  });

  test("fewer records than TotalCount (a short later page) is an UpstreamError, not a cut list", async () => {
    const route: Route = (u) => {
      if (u.pathname.endsWith("/geogeneration")) return json({ GeoGeneration: 7 });
      const offset = Number(u.searchParams.get("offset"));
      return json({ TotalCount: 1200, Result: offset === 0 ? Array.from({ length: 500 }, (_, i) => bridge(i)) : [] });
    };
    const e = await runDriven(Effect.flip(fisList(C, "bridge")), { route });
    expect(e).toBeInstanceOf(UpstreamError);
  });

  test("an empty list is an UpstreamError (never cached as 'no bridges')", async () => {
    const e = await runDriven(Effect.flip(fisList(C, "bridge")), { route: only({ TotalCount: 0, Result: [] }) });
    expect(e).toBeInstanceOf(UpstreamError);
  });

  test("after a 410 the new generation is kept: the next list asks for it directly", async () => {
    await runDriven(Effect.flatMap(fisList(C, "bridge"), () => fisList(C, "lock")), { route: fis({ gens: [5000, 5033], gone: 5000, bridges: 2 }) });
    expect(world().calls.filter((c) => c.url.endsWith("/geogeneration"))).toHaveLength(2);
    expect(listCalls()).toEqual(["5000/bridge@0", "5033/bridge@0", "5033/lock@0"]);
  });
});

describe("fisList: per-page cache and concurrency", () => {
  test("a failure on page 13 keeps pages 1-12: the retry fetches only the missing page", async () => {
    let failing = true;
    const route: Route = (u) => {
      if (u.pathname.endsWith("/geogeneration")) return json({ GeoGeneration: 7 });
      const offset = Number(u.searchParams.get("offset"));
      if (offset === 12 * 500 && failing) return text("boom", 404);
      return json({ TotalCount: 6500, Result: Array.from({ length: 500 }, (_, i) => bridge(offset + i)) });
    };
    const session = testSession({ route, clock: "test" });
    try {
      const exit = await session.runExit(drive(fisList(C, "bridge")));
      expect(exit._tag).toBe("Failure");
      failing = false;
      const before = session.world.calls.length;
      const list = await session.run(drive(fisList(C, "bridge")));
      expect(list).toHaveLength(6500);
      const again = session.world.calls.slice(before).map((c) => new URL(c.url)).filter((u) => !u.pathname.endsWith("/geogeneration"));
      expect(again.map((u) => u.searchParams.get("offset"))).toEqual(["6000"]);
    } finally {
      await session.dispose();
    }
  });

  test("ndw copies the pages rws stored, into its own cache", async () => {
    const NDW = { source: "ndw", breakerKey: "ndw-fis" };
    const s = testSession({ route: fis(), clock: "test" });
    try {
      const rws = await s.run(drive(fisList(C, "bridge")));
      const before = s.world.calls.length;
      expect(await s.run(drive(fisList(NDW, "bridge")))).toEqual(rws);
      // its own generation request, no list pages
      expect(s.world.calls.slice(before).map((c) => c.url)).toEqual([`${FIS}/geogeneration`]);
      const own = await s.run(Effect.flatMap(Cache, (cache) => cache.peek({ source: "ndw", key: "fis:5033:bridge:2", ttlSeconds: 60 })));
      expect(own).toMatchObject({ total: 1200 });
    } finally {
      await s.dispose();
    }
  });

  test("looking in the other source's cache does not create its file", async () => {
    const s = testSession({ route: fis({ bridges: 2 }), clock: "test" });
    try {
      await s.run(drive(fisList(C, "bridge")));
      const { cacheDir } = await s.run(AppConfig);
      expect(["rws.db", "ndw.db"].map((f) => existsSync(join(cacheDir, f)))).toEqual([true, false]);
    } finally {
      await s.dispose();
    }
  });

  test("pages of another generation are not copied", async () => {
    const s = testSession({ route: fis({ gens: [5000, 5033], bridges: 2 }), clock: "test" });
    try {
      await s.run(drive(fisList(C, "bridge")));
      await s.run(drive(fisList({ source: "ndw", breakerKey: "ndw-fis" }, "bridge")));
      expect(s.world.calls.filter((c) => c.url.includes("/bridge?")).map((c) => c.url)).toEqual([5000, 5033].map((g) => `${FIS}/${g}/bridge?count=500&offset=0`));
    } finally {
      await s.dispose();
    }
  });

  test("pages after the first load exactly two at a time", async () => {
    const pages: Route = (u) => {
      if (u.pathname.endsWith("/geogeneration")) return json({ GeoGeneration: 7 });
      const offset = Number(u.searchParams.get("offset"));
      return json({ TotalCount: 3000, Result: Array.from({ length: 500 }, (_, i) => bridge(offset + i)) });
    };
    const l = latch(pages, (u) => !u.pathname.endsWith("/geogeneration") && u.searchParams.get("offset") !== "0");
    const [list] = await runDriven(Effect.all([fisList(C, "bridge"), proveTwoAtATime(l)], { concurrency: 2 }), { route: l.route });
    expect(list).toHaveLength(3000);
    expect(l.peak()).toBe(2);
  });
});

describe("fairwayNames and operatingTimes", () => {
  test("fairway id → name (names repeat)", async () => {
    const m = await runDriven(fairwayNames(C), { route: fis() });
    expect([...m]).toEqual([
      [1, "Maas"],
      [2, "Maas"],
      [3, "Waal"],
    ]);
  });

  test("schedules compacted: seasons by weekday, GEEN is no operation, holidays and exceptions kept", async () => {
    const m = await runDriven(operatingTimes(C, [32795, 999]), { route: fis() });
    expect(m.size).toBe(1);
    expect(m.get(32795)).toEqual({
      naam: "Bedientijden spoorbrug",
      seizoenen: [{ vanaf: "01-05", ma: ["06:00-22:00"], za: ["08:00-16:00"], zo: ["geen bediening"], feestdag: [] }],
      feestdagen: [{ dag: "EASTER", tijden: ["09:00-20:00"] }],
      uitzonderingen: [{ datum: "12-24", tijden: ["06:00-16:00"] }],
    });
  });
});
