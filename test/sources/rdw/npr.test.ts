import { describe, expect, test } from "bun:test";
import { Clock, Effect, Exit, Ref } from "effect";
import { TestClock } from "effect/testing";
import { Cache } from "../../../src/core/cache/cache.ts";
import { StaleNotes, type StaleNote } from "../../../src/core/cache/stale.ts";
import { withDeadline } from "../../../src/core/deadline.ts";
import { UpstreamError } from "../../../src/core/errors.ts";
import { soql } from "../../../src/sources/rdw/client.ts";
import { assess, liveIndex, parseReading, reading, type Reading } from "../../../src/sources/rdw/npr.ts";
import { json, runDriven, runDrivenExit, text, world, type Route } from "../../support/effect.ts";
import { fixture, type Obj } from "./support.ts";

const WRAPPED = fixture<Obj>("npr-wrapped.json");
const UUID = "02b97e2b-bea0-42ce-801c-5462221b28f7";

/** A distinct valid uuid per number, so no call is answered from another's cache row; with letters, for the case tests. */
function uuid(n: number): string {
  return `abcdef00-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

function errorOf(exit: Exit.Exit<unknown, unknown>): unknown {
  return Exit.isFailure(exit) ? exit.cause.reasons.map((r) => (r as { error?: unknown }).error)[0] : undefined;
}

describe("parseReading", () => {
  test("the wrapped form", () => {
    expect(parseReading(WRAPPED)).toEqual({ naam: "ALM-P15 - Cubagarage", open: true, vol: false, capaciteit: 209, vrij: 167, tijd: 1798063269 });
  });
  test("without the wrapper, float seconds, negative free spaces", () => {
    expect(parseReading(fixture("npr-bare.json"))).toEqual({ naam: "KPK", open: true, vol: true, capaciteit: 422, vrij: -51, tijd: 1639497663 });
  });
  test("numbers as strings", () => {
    expect(parseReading(fixture("npr-strings.json"))).toEqual({ naam: "Lubeckplein", open: true, vol: false, capaciteit: 355, vrij: 171, tijd: 1751870878 });
  });
  test("booleans as strings", () => {
    expect(parseReading(fixture("npr-string-flags.json"))).toMatchObject({ open: true, vol: false, vrij: 224 });
  });
  test("missing or unreadable values are null", () => {
    const body = { facilityActualStatus: { lastUpdated: 1798063269, open: "misschien", vacantSpaces: "", parkingCapacity: "veel" } };
    expect(parseReading(body)).toEqual({ naam: "", open: null, vol: null, capaciteit: null, vrij: null, tijd: 1798063269 });
  });
  test.each([
    ["trimmed", { name: "P+R Zutphen Station ", description: "x" }, "P+R Zutphen Station"],
    ["the description for a blank name", { name: " ", description: "Lubeckplein" }, "Lubeckplein"],
  ])("name: %s", (_name, names, naam) => {
    expect(parseReading({ ...names, facilityActualStatus: { lastUpdated: 1798063269 } })?.naam).toBe(naam);
  });
  test.each([
    ["no status", { name: "x" }],
    ["no lastUpdated", { facilityActualStatus: { open: true } }],
    ["lastUpdated 0", { facilityActualStatus: { lastUpdated: 0 } }],
    ["a lastUpdated no Date can hold", { facilityActualStatus: { lastUpdated: 1e15 } }],
    ["not an object", "nee"],
    ["null", null],
    ["an empty wrapper", { parkingFacilityDynamicInformation: {} }],
  ])("%s gives null", (_name, body) => {
    expect(parseReading(body)).toBeNull();
  });
});

describe("assess", () => {
  const NOW = 1_800_000_000_000;
  function at(minutesAgo: number, over: Partial<Reading> = {}): Reading {
    return { naam: "x", open: true, vol: false, capaciteit: 200, vrij: 50, tijd: NOW / 1000 - minutesAgo * 60, ...over };
  }

  test("actueel: free spaces and a whole percentage", () => {
    expect(assess(at(3, { capaciteit: 209, vrij: 167 }), NOW)).toEqual({ status: "actueel", vrij: 167, capaciteit: 209, bezettingPct: 20, minutenOud: 3 });
  });
  test.each([
    ["empty", 200, 0],
    ["full", 0, 100],
  ])("a garage that is %s is actueel", (_name, vrij, bezettingPct) => {
    expect(assess(at(1, { vrij }), NOW)).toMatchObject({ status: "actueel", vrij, bezettingPct });
  });
  test.each([
    [60, "actueel"],
    [61, "verouderd"],
    [-15, "actueel"],
    [-16, "verouderd"],
  ])("%i minutes old is %s", (minutes, status) => {
    expect(assess(at(minutes), NOW).status).toBe(status as "actueel");
  });
  test("a clock a little ahead counts as 0 minutes old", () => {
    expect(assess(at(-2), NOW).minutenOud).toBe(0);
  });
  test("a clock far ahead is verouderd, with the minutes negative", () => {
    expect(assess(at(-120), NOW)).toEqual({ status: "verouderd", vrij: null, capaciteit: 200, bezettingPct: null, minutenOud: -120 });
  });
  test("verouderd returns no free spaces, also when they make no sense", () => {
    expect(assess(at(120, { vrij: -1 }), NOW)).toEqual({ status: "verouderd", vrij: null, capaciteit: 200, bezettingPct: null, minutenOud: 120 });
  });
  test.each([
    ["no free spaces", { vrij: null }, 200],
    ["negative", { vrij: -51 }, 200],
    ["above the capacity", { vrij: 201 }, 200],
    ["no capacity", { capaciteit: null }, null],
    ["capacity 0", { capaciteit: 0, vrij: 0 }, null],
  ])("onbetrouwbaar: %s", (_name, over, capaciteit) => {
    expect(assess(at(1, over), NOW)).toEqual({ status: "onbetrouwbaar", vrij: null, capaciteit, bezettingPct: null, minutenOud: 1 });
  });
});

/** An index with `open` open and `closed` limited live facilities, plus entries the map must drop. */
function indexBody(open: number, closed = 0): Obj {
  const live = (n: number, limitedAccess: boolean) => ({ identifier: uuid(n).toUpperCase(), name: `g${n}`, dynamicDataUrl: "https://x/y", limitedAccess });
  return {
    ParkingFacilities: [
      ...Array.from({ length: open }, (_, i) => live(i + 1, false)),
      ...Array.from({ length: closed }, (_, i) => live(open + i + 1, true)),
      { identifier: uuid(9000), name: "static only", staticDataUrl: "https://x/s", limitedAccess: false },
      { identifier: uuid(9001), name: "empty url", dynamicDataUrl: "", limitedAccess: false },
      { identifier: "00000000-0000-0000-0000-000000000000", dynamicDataUrl: "https://x/y", limitedAccess: false },
      { identifier: "../static", dynamicDataUrl: "https://x/y", limitedAccess: false },
      null,
    ],
  };
}

describe("liveIndex", () => {
  test("only live entries, uuid to open or besloten", async () => {
    const map = await runDriven(liveIndex(), { route: () => json(indexBody(100, 2)) });
    expect(Object.keys(map)).toHaveLength(102);
    expect(map[uuid(1)]).toBe("open");
    expect(map[uuid(101)]).toBe("besloten");
    expect(world().calls.map((c) => c.url)).toEqual(["https://npropendata.rdw.nl/parkingdata/v2/"]);
  });

  test("limitedAccess as a string", async () => {
    const body = indexBody(100);
    const entry = (n: number, limitedAccess: string) => ({ identifier: uuid(n), dynamicDataUrl: "https://x/y", limitedAccess });
    (body.ParkingFacilities as unknown[]).push(entry(201, "false"), entry(202, "true"));
    const map = await runDriven(liveIndex(), { route: () => json(body) });
    expect([map[uuid(201)], map[uuid(202)]]).toEqual(["open", "besloten"]);
  });

  test("the cache holds only the reduced map", async () => {
    const stored = Effect.gen(function* () {
      yield* liveIndex();
      const cache = yield* Cache;
      return yield* cache.peek<Obj>({ source: "rdw", key: "npr:index", ttlSeconds: 86_400 });
    });
    const value = await runDriven(stored, { route: () => json(indexBody(100)) });
    expect(Object.keys(value ?? {})).toHaveLength(100);
    expect(value?.[uuid(1)]).toBe("open");
    expect(JSON.stringify(value)).not.toContain("ParkingFacilities");
  });

  test("a second call within a day makes no request", async () => {
    await runDriven(Effect.andThen(liveIndex(), liveIndex()), { route: () => json(indexBody(100)) });
    expect(world().calls).toHaveLength(1);
  });

  const BROKEN: [string, () => Response][] = [
    ["no ParkingFacilities", () => json({ error: "nee" })],
    ["fewer than 100 live entries", () => json(indexBody(99))],
    ["a list", () => json([])],
    ["a page", () => text("<html>onderhoud</html>", 200, "text/html")],
    ["too large", () => json(indexBody(100), 200, { "content-length": "16000001" })],
  ];

  test.each(BROKEN)("%s fails and is not cached", async (_name, broken) => {
    let answer = broken;
    const twice = Effect.gen(function* () {
      const first = yield* Effect.exit(liveIndex());
      answer = () => json(indexBody(100));
      return { first, second: yield* liveIndex() };
    });
    const { first, second } = await runDriven(twice, { route: () => answer() });
    expect(errorOf(first)).toBeInstanceOf(UpstreamError);
    expect(Object.keys(second)).toHaveLength(100);
    expect(world().calls).toHaveLength(2);
  });

  test.each([...BROKEN, ["a 503", () => text("down", 503)] as [string, () => Response]])("%s: the stored map answers, with a note", async (_name, broken) => {
    let answer = () => json(indexBody(100));
    const calls = Effect.gen(function* () {
      yield* liveIndex();
      answer = broken;
      yield* TestClock.adjust("2 days");
      const notes = yield* Ref.make<StaleNote[]>([]);
      const map = yield* liveIndex().pipe(Effect.provideService(StaleNotes, notes));
      return { map, notes: yield* Ref.get(notes) };
    });
    const { map, notes } = await runDriven(calls, { route: () => answer() });
    expect(world().calls.length).toBeGreaterThan(1);
    expect(Object.keys(map)).toHaveLength(100);
    expect(notes.map((n) => n.source)).toEqual(["rdw"]);
  });

  test("a broken index does not cut off the readings", async () => {
    const calls = Effect.gen(function* () {
      for (let i = 0; i < 6; i++) yield* Effect.exit(liveIndex());
      return yield* reading(UUID);
    });
    const r = await runDriven(calls, { route: (u) => (u.pathname.includes("/dynamic/") ? json(WRAPPED) : json([])) });
    expect(r?.vrij).toBe(167);
  });

  test("an index that hangs leaves time for readings within a tool call", async () => {
    let hangs = false;
    const route: Route = (u) => {
      if (u.pathname.includes("/dynamic/")) return json(WRAPPED);
      return hangs ? new Promise<Response>(() => undefined) : json(indexBody(100));
    };
    const calls = Effect.gen(function* () {
      yield* liveIndex();
      hangs = true;
      yield* TestClock.adjust("2 days");
      const call = Effect.gen(function* () {
        const start = yield* Clock.currentTimeMillis;
        const map = yield* liveIndex();
        const waitedMs = (yield* Clock.currentTimeMillis) - start;
        return { map, waitedMs, r: yield* reading(UUID) };
      });
      return yield* withDeadline("rdw_test", 60)(call);
    });
    const { map, waitedMs, r } = await runDriven(calls, { route });
    expect(Object.keys(map)).toHaveLength(100);
    expect(waitedMs).toBeLessThan(35_000);
    expect(r?.vrij).toBe(167);
  });
});

/** NPR as measured: 401 without a body for a limited facility, 404 with a text for an unknown id. */
function npr(status: number): Response {
  if (status === 200) return json(WRAPPED);
  return text(status === 404 ? "Guid is empty and therefore not valid." : "", status);
}

describe("reading", () => {
  test("GET on the dynamic route, lowercase uuid", async () => {
    const r = await runDriven(reading(UUID.toUpperCase()), { route: () => npr(200) });
    expect(r?.vrij).toBe(167);
    expect(world().calls.map((c) => c.url)).toEqual([`https://npropendata.rdw.nl/parkingdata/v2/dynamic/${UUID}`]);
  });

  test.each(["", "abc", "../static", `${UUID}/x`, `${UUID}?a=1`])("no request for %p", async (bad) => {
    expect(await runDriven(reading(bad), { route: () => npr(200) })).toBeNull();
    expect(world().calls).toHaveLength(0);
  });

  test.each([401, 404])("%i is null, not retried and never counted towards the cutoff", async (status) => {
    const calls = Effect.gen(function* () {
      const nulls: unknown[] = [];
      for (let i = 1; i <= 7; i++) nulls.push(yield* reading(uuid(i)));
      return { nulls, after: yield* reading(UUID) };
    });
    const { nulls, after } = await runDriven(calls, { route: (u) => npr(u.pathname.endsWith(UUID) ? 200 : status) });
    expect(nulls).toEqual(Array.from({ length: 7 }, () => null));
    expect(after?.vrij).toBe(167);
    expect(world().calls).toHaveLength(8);
  });

  test("a body without a status is null", async () => {
    expect(await runDriven(reading(UUID), { route: () => json({ name: "x" }) })).toBeNull();
  });

  test("a 200 that is not JSON fails and is not cached", async () => {
    let page = true;
    const twice = Effect.gen(function* () {
      const first = yield* Effect.exit(reading(UUID));
      page = false;
      return { first, second: yield* reading(UUID) };
    });
    const { first, second } = await runDriven(twice, { route: () => (page ? text("<html>", 200, "text/html") : npr(200)) });
    expect(errorOf(first)).toBeInstanceOf(UpstreamError);
    expect(second?.vrij).toBe(167);
  });

  test("a 503 is retried once", async () => {
    const exit = await runDrivenExit(reading(UUID), { route: () => text("down", 503) });
    expect(errorOf(exit)).toBeInstanceOf(UpstreamError);
    expect(world().calls).toHaveLength(2);
  });

  test("cached for 60 seconds", async () => {
    const calls = Effect.gen(function* () {
      yield* reading(UUID);
      yield* TestClock.adjust("30 seconds");
      yield* reading(UUID);
      const within = world().calls.length;
      yield* TestClock.adjust("31 seconds");
      yield* reading(UUID);
      return within;
    });
    expect(await runDriven(calls, { route: () => npr(200) })).toBe(1);
    expect(world().calls).toHaveLength(2);
  });

  test("no public reading is remembered for 60 seconds too", async () => {
    await runDriven(Effect.andThen(reading(UUID), reading(UUID)), { route: () => npr(401) });
    expect(world().calls).toHaveLength(1);
  });

  test("at most 10 requests a second", async () => {
    const calls = Effect.gen(function* () {
      const start = yield* Clock.currentTimeMillis;
      yield* Effect.forEach(Array.from({ length: 21 }, (_, i) => uuid(i + 1)), reading, { concurrency: "unbounded" });
      return (yield* Clock.currentTimeMillis) - start;
    });
    expect(await runDriven(calls, { route: () => npr(200) })).toBeGreaterThanOrEqual(2_000);
  });

  test("readings waiting for their turn do not hold up opendata.rdw.nl", async () => {
    const calls = Effect.gen(function* () {
      const start = yield* Clock.currentTimeMillis;
      const readings = Effect.forEach(Array.from({ length: 21 }, (_, i) => uuid(i + 1)), reading, { concurrency: "unbounded" });
      // half a second later, so the readings are queued first
      const rows = Effect.sleep(500).pipe(Effect.andThen(soql("keuringen", {})), Effect.andThen(Clock.currentTimeMillis));
      const [, done] = yield* Effect.all([readings, rows], { concurrency: "unbounded" });
      return done - start;
    });
    const route: Route = (u) => (u.hostname === "npropendata.rdw.nl" ? npr(200) : json([{ a: "1" }]));
    expect(await runDriven(calls, { route })).toBeLessThan(1_000);
  });

  test("a facility that hangs gives up after two tries of 10 seconds", async () => {
    const calls = Effect.gen(function* () {
      const start = yield* Clock.currentTimeMillis;
      const exit = yield* Effect.exit(reading(UUID));
      return { exit, waitedMs: (yield* Clock.currentTimeMillis) - start };
    });
    const { exit, waitedMs } = await runDriven(calls, { route: () => new Promise<Response>(() => undefined) });
    expect((errorOf(exit) as UpstreamError).reason).toBe("timeout");
    expect(world().calls).toHaveLength(2);
    expect(waitedMs).toBeLessThan(25_000);
  });

  test.each<[string, () => Response]>([
    ["a 503", () => text("down", 503)],
    ["a page", () => text("<html>", 200, "text/html")],
  ])("a stored reading stands in for %s, for 10 minutes", async (_name, broken) => {
    let answer = () => npr(200);
    const calls = Effect.gen(function* () {
      yield* reading(UUID);
      answer = broken;
      yield* TestClock.adjust("5 minutes");
      const stale = yield* reading(UUID);
      yield* TestClock.adjust("6 minutes");
      return { stale, gone: yield* Effect.exit(reading(UUID)) };
    });
    const { stale, gone } = await runDriven(calls, { route: () => answer() });
    expect(stale?.vrij).toBe(167);
    expect(errorOf(gone)).toBeInstanceOf(UpstreamError);
  });

  test("a cutoff on the NPR host does not block opendata.rdw.nl", async () => {
    const route: Route = (u) => (u.hostname === "npropendata.rdw.nl" ? text("down", 503) : json([{ a: "1" }]));
    const calls = Effect.gen(function* () {
      for (let i = 1; i <= 5; i++) yield* Effect.exit(reading(uuid(i)));
      return { blocked: yield* Effect.exit(reading(uuid(6))), rows: yield* soql("keuringen", {}) };
    });
    const { blocked, rows } = await runDriven(calls, { route });
    expect((errorOf(blocked) as { _tag?: string })._tag).toBe("SourceUnavailable");
    expect(rows).toEqual([{ a: "1" }]);
  });
});
