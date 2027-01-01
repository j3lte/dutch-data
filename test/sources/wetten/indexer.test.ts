import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { join } from "node:path";
import { Clock, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { Background } from "../../../src/core/background.ts";
import { dayAt } from "../../../src/lib/dates.ts";
import { openDb } from "../../../src/db/index.ts";
import { INDEX_FILE, indexDb } from "../../../src/sources/wetten/index-db.ts";
import { buildIndex, catchUp, ensureIndex, rebuildDue } from "../../../src/sources/wetten/indexer.ts";
import { SpawnChild } from "../../../src/sources/wetten/spawn.ts";
import type { BwbVersion } from "../../../src/sources/wetten/types.ts";
import { type Route, runDriven, runTest, text, world } from "../../support/effect.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// A day in the middle of a half-year: on 1 and 2 January and July an index from yesterday gets a full rebuild, no catch-up.
beforeEach(() => void setSystemTime(new Date("2026-12-18T10:00:00Z")));
afterEach(() => void setSystemTime());

function record(id: string, titel: string): string {
  return `<record><recordData><gzd><originalData><overheidbwb:meta>
    <dcterms:identifier>${id}</dcterms:identifier><dcterms:title>${titel}</dcterms:title><dcterms:type>wet</dcterms:type>
    <dcterms:modified>2026-12-17</dcterms:modified>
    <overheidbwb:geldigheidsperiode_startdatum>2020-01-01</overheidbwb:geldigheidsperiode_startdatum>
    <overheidbwb:geldigheidsperiode_einddatum>9999-12-31</overheidbwb:geldigheidsperiode_einddatum>
    <overheidbwb:zichtperiode_startdatum>2020-01-01</overheidbwb:zichtperiode_startdatum>
    <overheidbwb:locatie_toestand>https://repository.test/bwb/${id}/xml/${id}.xml</overheidbwb:locatie_toestand>
  </overheidbwb:meta></originalData></gzd></recordData></record>`;
}

function page(ids: readonly string[], total: number, next?: number): string {
  const nextTag = next === undefined ? "" : `<nextRecordPosition>${next}</nextRecordPosition>`;
  const recs = ids.map((id) => record(id, `Regeling ${id}`)).join("");
  return `<?xml version="1.0"?><searchRetrieveResponse><numberOfRecords>${total}</numberOfRecords><records>${recs}</records>${nextTag}</searchRetrieveResponse>`;
}

/** Three pages for the build query (startRecord 1, 3, 5); `fail` makes that page an HTML error body. */
const PAGES: Record<string, string> = {
  "1": page(["BWBR0000001", "BWBR0000002"], 5, 3),
  "3": page(["BWBR0000003", "BWBR0000004"], 5, 5),
  "5": page(["BWBR0000005"], 5),
};

function query(u: URL): string {
  return u.searchParams.get("query") ?? "";
}

interface Pages {
  route: Route;
  inFlight: { now: number; max: number };
}

function threePages(o: { fail?: string; delayMs?: number } = {}): Pages {
  const inFlight = { now: 0, max: 0 };
  const route: Route = async (u) => {
    if (u.hostname !== "zoekservice.overheid.nl") return undefined;
    const start = u.searchParams.get("startRecord") ?? "";
    inFlight.now++;
    inFlight.max = Math.max(inFlight.max, inFlight.now);
    await new Promise((r) => setTimeout(r, o.delayMs ?? 0));
    inFlight.now--;
    if (query(u).startsWith("dcterms.modified")) return text(page(["BWBR0000009"], 1));
    if (o.fail === start) return text("<html><body>Onderhoud</body></html>", 200, "text/html");
    const body = PAGES[start];
    return body === undefined ? undefined : text(body);
  };
  return { route, inFlight };
}

function sruCalls(): URL[] {
  return world().calls.map((c) => new URL(c.url)).filter((u) => u.hostname === "zoekservice.overheid.nl");
}

function version(bwbId: string): BwbVersion {
  return {
    bwbId,
    titel: `Regeling ${bwbId}`,
    type: "wet",
    rechtsgebied: [],
    overheidsdomein: [],
    geldigVanaf: "2020-01-01",
    geldigTot: null,
    zichtVanaf: "2020-01-01",
    toestandUri: "",
    xmlUrl: `https://repository.test/bwb/${bwbId}/xml/${bwbId}.xml`,
    modified: "2026-01-01",
  };
}

/** A switched generation holding one version, built at `builtAt`. */
const seed = Effect.fn("test.seed")(function* (builtAt: number) {
  const db = yield* indexDb();
  const gen = yield* db.beginGeneration();
  yield* db.upsertVersions(gen, [version("BWBR0000100")]);
  yield* db.switchGeneration(gen, { builtAt, coverageFrom: dayAt(builtAt) });
  return db;
});

/** Today as the code under test sees it: the driven TestClock runs ahead of the wall clock, so `Date.now()` could be a day behind at midnight. */
const today = Effect.map(Clock.currentTimeMillis, dayAt);

/** Waits until the background key is idle: on the driven TestClock (no cap here: `drive`'s real-time budget fails a hang). */
const settle = Effect.fn("test.settle")(function* () {
  const bg = yield* Background;
  while (yield* bg.running("wetten-index")) yield* Effect.sleep(10);
});

interface Spawned {
  command: string;
  args: readonly string[];
}

function recorder(): { calls: Spawned[]; spawn: (command: string, args: readonly string[]) => Effect.Effect<boolean> } {
  const calls: Spawned[] = [];
  return { calls, spawn: (command, args) => Effect.sync(() => (calls.push({ command, args }), true)) };
}

describe("buildIndex", () => {
  test("pages sequentially, 1000 per request, then switches the generation and releases the lease", async () => {
    const pages = threePages();
    const out = await runDriven(
      Effect.gen(function* () {
        const day = yield* today;
        const result = yield* buildIndex("me");
        const db = yield* indexDb();
        const state = yield* db.state();
        const hits = yield* db.search({ query: "BWBR0000005", peildatum: day, max: 5 });
        return { day, result, state, hits, otherCanTake: yield* db.takeLease("other", 60_000) };
      }),
      { route: pages.route },
    );
    expect(out.result).toBe("built");
    const calls = sruCalls();
    expect(calls.map((u) => u.searchParams.get("startRecord"))).toEqual(["1", "3", "5"]);
    expect(calls.every((u) => u.searchParams.get("maximumRecords") === "1000")).toBe(true);
    expect(query(calls[0] as URL)).toBe(`overheidbwb.geldigheidsdatum=${out.day}`);
    expect(pages.inFlight.max).toBe(1);
    expect(out.state.generation).not.toBeNull();
    expect(out.state.coverage?.from).toBe(out.day);
    expect(out.state.building).toBe(false);
    expect(out.otherCanTake).toBe(true);
  });

  test("a failure on page 2 leaves no generation and releases the lease", async () => {
    const out = await runDriven(
      Effect.gen(function* () {
        const result = yield* buildIndex("me");
        const db = yield* indexDb();
        return { result, state: yield* db.state() };
      }),
      { route: threePages({ fail: "3" }).route },
    );
    expect(out.result).toBe("failed");
    expect(out.state.generation).toBeNull();
    expect(out.state.building).toBe(false);
    expect(sruCalls()).toHaveLength(2);
  });

  test("the generation is switched only after the last page", async () => {
    const out = await runDriven(
      Effect.gen(function* () {
        const result = yield* buildIndex("me");
        return { result, state: yield* (yield* indexDb()).state() };
      }),
      { route: threePages({ fail: "5" }).route },
    );
    expect(out.result).toBe("failed");
    expect(out.state.generation).toBeNull();
  });

  test("a held lease answers busy without any SRU call", async () => {
    const result = await runDriven(
      Effect.gen(function* () {
        yield* (yield* indexDb()).takeLease("other", 60_000);
        return yield* buildIndex("me");
      }),
      { route: threePages().route },
    );
    expect(result).toBe("busy");
    expect(sruCalls()).toHaveLength(0);
  });
});

describe("a build killed halfway", () => {
  test("interrupted during page 2: no generation, lease released", async () => {
    let reached = (): void => undefined;
    const atPage2 = new Promise<void>((r) => (reached = r));
    const route: Route = (u) => {
      if (u.hostname !== "zoekservice.overheid.nl") return undefined;
      const start = u.searchParams.get("startRecord") ?? "";
      if (start === "3") {
        reached();
        return new Promise<Response>(() => {});
      }
      const body = PAGES[start];
      return body === undefined ? undefined : text(body);
    };
    const out = await runDriven(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(buildIndex("me"));
        yield* Effect.promise(() => atPage2);
        yield* Fiber.interrupt(fiber);
        const db = yield* indexDb();
        return { state: yield* db.state(), otherCanTake: yield* db.takeLease("other", 60_000) };
      }),
      { route },
    );
    expect(out.state.generation).toBeNull();
    expect(out.state.building).toBe(false);
    expect(out.otherCanTake).toBe(true);
  });

  /**
   * A dead builder: an expired lease of another owner and its unswitched staging rows, begun over an hour ago (an
   * automatic run waits an hour after a build that did not finish).
   */
  const deadBuilder = Effect.fn("test.deadBuilder")(function* () {
    const db = yield* indexDb();
    yield* db.takeLease("dead", 1);
    const gen = yield* db.beginGeneration();
    yield* db.upsertVersions(gen, [version("BWBR0000777")]);
    const file = join(world().cacheDir, INDEX_FILE);
    yield* Effect.promise(() => setMeta(file, "build_started_at", Date.now() - 2 * HOUR));
    yield* Effect.sleep(5);
    return db;
  });

  async function setMeta(file: string, key: string, value: number): Promise<void> {
    const raw = await openDb(file);
    try {
      raw.prepare("UPDATE meta SET value = ? WHERE key = ?").run(String(value), key);
    } finally {
      raw.close();
    }
  }

  async function versionRows(cacheDir: string, bwbId: string): Promise<number> {
    const raw = await openDb(join(cacheDir, INDEX_FILE));
    try {
      return raw.prepare("SELECT COUNT(*) AS n FROM versions WHERE bwb_id = ?").get<{ n: number }>(bwbId)?.n ?? -1;
    } finally {
      raw.close();
    }
  }

  test("the next build takes over an expired lease and drops the dead staging rows", async () => {
    let dir = "";
    const out = await runDriven(
      Effect.gen(function* () {
        const db = yield* deadBuilder();
        const result = yield* buildIndex("me");
        dir = world().cacheDir;
        const stale = yield* Effect.promise(() => versionRows(dir, "BWBR0000777"));
        const fresh = yield* Effect.promise(() => versionRows(dir, "BWBR0000005"));
        return { result, state: yield* db.state(), stale, fresh };
      }),
      { route: threePages().route },
    );
    expect(out.result).toBe("built");
    expect(out.state.generation).not.toBeNull();
    expect(out.state.building).toBe(false);
    expect(out.stale).toBe(0);
    expect(out.fresh).toBe(1);
  });

  test("server mode: ensureIndex takes over after a dead builder", async () => {
    const out = await runDriven(
      Effect.gen(function* () {
        const db = yield* deadBuilder();
        const note = yield* ensureIndex();
        yield* settle();
        const dir = world().cacheDir;
        return { note, state: yield* db.state(), stale: yield* Effect.promise(() => versionRows(dir, "BWBR0000777")) };
      }),
      { processMode: "server", route: threePages().route },
    );
    expect(out.note).toBe("building");
    expect(out.state.generation).not.toBeNull();
    expect(out.stale).toBe(0);
    expect(sruCalls()).toHaveLength(3);
  });
});

describe("rebuildDue", () => {
  const at = (iso: string) => Date.parse(iso);
  test.each([
    ["no build yet", null, "2026-12-18T10:00:00Z", true],
    ["a day old", "2026-12-17T10:00:00Z", "2026-12-18T10:00:00Z", false],
    ["crossed 1 July", "2026-06-30T10:00:00Z", "2026-07-01T10:00:00Z", true],
    ["built on 1 July itself", "2026-07-01T06:00:00Z", "2026-07-02T10:00:00Z", false],
    ["crossed 1 January", "2026-12-31T10:00:00Z", "2027-01-01T10:00:00Z", true],
    ["older than 30 days", "2026-08-01T10:00:00Z", "2026-09-01T10:00:00Z", true],
    ["29 days, no boundary", "2026-08-01T10:00:00Z", "2026-08-30T10:00:00Z", false],
  ])("%s", (_name, builtAt, now, due) => {
    expect(rebuildDue(builtAt === null ? null : at(builtAt), at(now))).toBe(due);
  });
});

describe("catchUp", () => {
  test("pages dcterms.modified from the last catch-up day into the live generation", async () => {
    const builtAt = Date.now() - 25 * HOUR;
    const out = await runDriven(
      Effect.gen(function* () {
        const db = yield* seed(builtAt);
        const before = yield* db.state();
        const day = yield* today;
        const result = yield* catchUp("me");
        return { day, result, before, after: yield* db.state(), hit: yield* db.byBwbId("BWBR0000009", day) };
      }),
      { route: threePages().route },
    );
    expect(out.result).toBe("caught-up");
    expect(sruCalls().map(query)).toEqual([`dcterms.modified>=${dayAt(builtAt)}`]);
    expect(out.after.generation).toBe(out.before.generation);
    expect(out.after.caughtUpAt).toBeGreaterThan(builtAt);
    expect(out.after.coverage?.to).toBe(out.day);
    expect(out.hit?.bwbId).toBe("BWBR0000009");
  });

  test.each(["2026-07-01", "2027-01-01"])("a full rebuild after crossing %s, and only once", async (day) => {
    const now = Date.parse(`${day}T08:00:00Z`);
    const single = page(["BWBR0000001"], 1);
    const result = await runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        yield* seed(now - DAY);
        const first = yield* catchUp("me");
        yield* TestClock.adjust("25 hours");
        return [first, yield* catchUp("me")];
      }),
      { clock: "test", route: (u) => (u.hostname === "zoekservice.overheid.nl" ? text(single) : undefined) },
    );
    expect(result).toEqual(["built", "caught-up"]);
    expect(sruCalls().map(query)).toEqual([`overheidbwb.geldigheidsdatum=${day}`, `dcterms.modified>=${day}`]);
  });
});

describe("ensureIndex", () => {
  test("server mode: two concurrent calls fork one build; it finishes in the background", async () => {
    const out = await runDriven(
      Effect.gen(function* () {
        const notes = yield* Effect.all([ensureIndex(), ensureIndex()], { concurrency: 2 });
        yield* settle();
        return { notes, state: yield* (yield* indexDb()).state() };
      }),
      { processMode: "server", route: threePages().route },
    );
    expect(out.notes).toEqual(["building", "building"]);
    expect(world().forks.filter((f) => f.started)).toEqual([{ key: "wetten-index", started: true }]);
    expect(sruCalls()).toHaveLength(3);
    expect(out.state.generation).not.toBeNull();
  });

  test("cli mode: spawns the index child once, no SRU call", async () => {
    const spawned = recorder();
    const note = await runDriven(ensureIndex().pipe(Effect.provideService(SpawnChild, spawned.spawn)), { route: threePages().route });
    expect(note).toBe("building");
    expect(spawned.calls).toEqual([{ command: process.execPath, args: [process.argv[1] ?? "", "wetten", "index", "--quiet"] }]);
    expect(sruCalls()).toHaveLength(0);
    expect(world().forks).toHaveLength(0);
  });

  test("cli mode: a held lease means someone builds already: no spawn", async () => {
    const spawned = recorder();
    const note = await runDriven(
      Effect.gen(function* () {
        yield* (yield* indexDb()).takeLease("other", 60_000);
        return yield* ensureIndex();
      }).pipe(Effect.provideService(SpawnChild, spawned.spawn)),
      { route: threePages().route },
    );
    expect(note).toBe("building");
    expect(spawned.calls).toHaveLength(0);
  });

  test("ready index with catch-up due: server forks the catch-up", async () => {
    const builtAt = Date.now() - 25 * HOUR;
    const out = await runDriven(
      Effect.gen(function* () {
        const db = yield* seed(builtAt);
        const note = yield* ensureIndex();
        yield* settle();
        return { note, state: yield* db.state() };
      }),
      { processMode: "server", route: threePages().route },
    );
    expect(out.note).toBe("ready");
    expect(world().forks).toEqual([{ key: "wetten-index", started: true }]);
    expect(sruCalls().map(query)).toEqual([`dcterms.modified>=${dayAt(builtAt)}`]);
    expect(out.state.caughtUpAt).toBeGreaterThan(builtAt);
  });

  test.each(["2027-01-01", "2026-07-01"])("on %s the rebuild starts at the first call, also within a day of the last catch-up; then nothing is due", async (day) => {
    const now = Date.parse(`${day}T08:00:00Z`);
    setSystemTime(new Date(now));
    const notes = await runDriven(
      Effect.gen(function* () {
        const db = yield* seed(now - 20 * DAY);
        yield* db.markCaughtUp(now - 12 * HOUR, dayAt(now - 12 * HOUR));
        const first = yield* ensureIndex();
        yield* settle();
        const second = yield* ensureIndex();
        yield* settle();
        return [first, second];
      }),
      { processMode: "server", route: threePages().route },
    );
    expect(notes).toEqual(["ready", "ready"]);
    expect(world().forks).toEqual([{ key: "wetten-index", started: true }]);
    expect(new Set(sruCalls().map(query))).toEqual(new Set([`overheidbwb.geldigheidsdatum=${day}`]));
  });

  test("cli mode on 1 January, within a day of the last catch-up: the rebuild goes to the child, no inline SRU", async () => {
    const now = Date.parse("2027-01-01T08:00:00Z");
    setSystemTime(new Date(now));
    const spawned = recorder();
    const note = await runDriven(
      Effect.gen(function* () {
        const db = yield* seed(now - 20 * DAY);
        yield* db.markCaughtUp(now - 12 * HOUR, dayAt(now - 12 * HOUR));
        return yield* ensureIndex();
      }).pipe(Effect.provideService(SpawnChild, spawned.spawn)),
      { route: threePages().route },
    );
    expect(note).toBe("ready");
    expect(sruCalls()).toHaveLength(0);
    expect(spawned.calls.map((c) => c.args.slice(1))).toEqual([["wetten", "index", "--quiet", "--catch-up"]]);
  });

  test("ready index, no catch-up due: nothing runs", async () => {
    const spawned = recorder();
    const note = await runDriven(
      Effect.gen(function* () {
        yield* seed(Date.now() - HOUR);
        return yield* ensureIndex();
      }).pipe(Effect.provideService(SpawnChild, spawned.spawn)),
      { route: threePages().route },
    );
    expect(note).toBe("ready");
    expect(sruCalls()).toHaveLength(0);
    expect(spawned.calls).toHaveLength(0);
  });

  test("cli mode: the catch-up runs inline and is cut at 5 s", async () => {
    const now = Date.parse("2026-12-18T10:00:00Z");
    const spawned = recorder();
    const hang: Route = (u) => (u.hostname === "zoekservice.overheid.nl" ? new Promise<Response>(() => {}) : undefined);
    const out = await runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const db = yield* seed(now - 25 * HOUR);
        const fiber = yield* Effect.forkChild(ensureIndex());
        yield* TestClock.adjust(4_999);
        const runningBeforeCut = fiber.pollUnsafe() === undefined;
        yield* TestClock.adjust(1);
        const note = yield* Fiber.join(fiber);
        return { note, runningBeforeCut, state: yield* db.state(), otherCanTake: yield* db.takeLease("other", 60_000) };
      }).pipe(Effect.provideService(SpawnChild, spawned.spawn)),
      { clock: "test", route: hang },
    );
    expect(out.note).toBe("ready");
    expect(sruCalls()).toHaveLength(1);
    expect(out.state.caughtUpAt).toBe(now - 25 * HOUR);
    expect(out.runningBeforeCut).toBe(true);
    expect(out.otherCanTake).toBe(true);
    // the cut catch-up goes to the child: retrying inline would repeat the same 5 s
    expect(spawned.calls.map((c) => c.args.slice(1))).toEqual([["wetten", "index", "--quiet", "--catch-up"]]);
  });

  test("cli mode: a catch-up gap over 2 days goes to the child, no inline SRU", async () => {
    const spawned = recorder();
    const note = await runDriven(
      Effect.gen(function* () {
        yield* seed(Date.now() - 3 * DAY);
        return yield* ensureIndex();
      }).pipe(Effect.provideService(SpawnChild, spawned.spawn)),
      { route: threePages().route },
    );
    expect(note).toBe("ready");
    expect(sruCalls()).toHaveLength(0);
    expect(spawned.calls.map((c) => c.args.slice(1))).toEqual([["wetten", "index", "--quiet", "--catch-up"]]);
  });

  test("cli mode: one process spawns at most one child", async () => {
    const spawned = recorder();
    const notes = await runDriven(Effect.all([ensureIndex(), ensureIndex()]).pipe(Effect.provideService(SpawnChild, spawned.spawn)), { route: threePages().route });
    expect(notes).toEqual(["building", "building"]);
    expect(spawned.calls).toHaveLength(1);
  });

  test("cli mode: a failed spawn answers unavailable", async () => {
    const note = await runDriven(ensureIndex().pipe(Effect.provideService(SpawnChild, () => Effect.succeed(false))), { route: threePages().route });
    expect(note).toBe("unavailable");
  });

  test("cli mode: the catch-up inline finishes when quick", async () => {
    const builtAt = Date.now() - 25 * HOUR;
    const out = await runDriven(
      Effect.gen(function* () {
        const db = yield* seed(builtAt);
        const note = yield* ensureIndex();
        return { note, state: yield* db.state() };
      }).pipe(Effect.provideService(SpawnChild, recorder().spawn)),
      { route: threePages().route },
    );
    expect(out.note).toBe("ready");
    expect(out.state.caughtUpAt).toBeGreaterThan(builtAt);
  });

  test("cli mode: a full rebuild due goes to the child, not inline", async () => {
    const spawned = recorder();
    const note = await runDriven(
      Effect.gen(function* () {
        yield* seed(Date.now() - 40 * DAY);
        return yield* ensureIndex();
      }).pipe(Effect.provideService(SpawnChild, spawned.spawn)),
      { route: threePages().route },
    );
    expect(note).toBe("ready");
    expect(spawned.calls).toHaveLength(1);
    expect(sruCalls()).toHaveLength(0);
  });

  test.each(["server", "cli"] as const)("WETTEN_INDEX=off (%s): no fork, no spawn", async (processMode) => {
    const spawned = recorder();
    const note = await runDriven(ensureIndex().pipe(Effect.provideService(SpawnChild, spawned.spawn)), { processMode, env: { WETTEN_INDEX: "off" }, route: threePages().route });
    expect(note).toBe("disabled");
    expect(world().forks).toHaveLength(0);
    expect(spawned.calls).toHaveLength(0);
    expect(sruCalls()).toHaveLength(0);
  });

  test("WETTEN_INDEX=off still uses an index built by hand", async () => {
    const note = await runDriven(
      Effect.gen(function* () {
        yield* seed(Date.now() - 40 * DAY);
        return yield* ensureIndex();
      }).pipe(Effect.provideService(SpawnChild, recorder().spawn)),
      { processMode: "server", env: { WETTEN_INDEX: "off" }, route: threePages().route },
    );
    expect(note).toBe("ready");
    expect(world().forks).toHaveLength(0);
  });

  test("CACHE_DISABLED: disabled, nothing runs", async () => {
    const spawned = recorder();
    const note = await runDriven(ensureIndex().pipe(Effect.provideService(SpawnChild, spawned.spawn)), { env: { CACHE_DISABLED: "true" }, route: threePages().route });
    expect(note).toBe("disabled");
    expect(spawned.calls).toHaveLength(0);
  });
});

// Builds fail on page 1 here: one SRU request per run, so the source throttle (5/s) never waits on the TestClock.
describe("no automatic retry within an hour of a failed run", () => {
  const NOW = Date.parse("2026-12-18T10:00:00Z");

  test("server mode: a failed build is not restarted by the next call, but is after 1 h", async () => {
    const out = await runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const result = yield* buildIndex("me");
        const st = yield* (yield* indexDb()).state();
        const callsAfterFail = sruCalls().length;
        const soon = yield* ensureIndex();
        const forksSoon = world().forks.length;
        yield* TestClock.adjust(HOUR);
        const later = yield* ensureIndex();
        return { result, st, callsAfterFail, soon, forksSoon, later };
      }),
      { clock: "test", processMode: "server", route: threePages({ fail: "1" }).route },
    );
    expect(out.result).toBe("failed");
    expect(out.st.buildStartedAt).toBe(NOW);
    expect(out.callsAfterFail).toBe(1);
    expect(out.soon).toBe("unavailable");
    expect(out.forksSoon).toBe(0);
    expect(out.later).toBe("building");
    expect(world().forks.filter((f) => f.started)).toEqual([{ key: "wetten-index", started: true }]);
  });

  test("cli mode: a failed build is not respawned for 1 h", async () => {
    const spawned = recorder();
    const notes = await runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        yield* buildIndex("me");
        const soon = yield* ensureIndex();
        yield* TestClock.adjust(HOUR);
        return [soon, yield* ensureIndex()];
      }).pipe(Effect.provideService(SpawnChild, spawned.spawn)),
      { clock: "test", route: threePages({ fail: "1" }).route },
    );
    expect(notes).toEqual(["unavailable", "building"]);
    expect(spawned.calls).toHaveLength(1);
  });

  test("a rebuild that failed with an old index in place is not restarted within 1 h", async () => {
    const spawned = recorder();
    const out = await runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        yield* seed(NOW - 40 * DAY);
        const result = yield* buildIndex("me");
        const soon = yield* ensureIndex();
        const spawnedSoon = spawned.calls.length;
        yield* TestClock.adjust(HOUR);
        const later = yield* ensureIndex();
        return { result, soon, spawnedSoon, later };
      }).pipe(Effect.provideService(SpawnChild, spawned.spawn)),
      { clock: "test", route: threePages({ fail: "1" }).route },
    );
    expect(out.result).toBe("failed");
    expect(out.soon).toBe("ready");
    expect(out.spawnedSoon).toBe(0);
    expect(out.later).toBe("ready");
    expect(spawned.calls).toHaveLength(1);
  });

  test("cli mode: a failed inline catch-up is not repeated for 1 h", async () => {
    const failing: Route = (u) => (u.hostname === "zoekservice.overheid.nl" ? text("<html>Onderhoud</html>", 200, "text/html") : undefined);
    const out = await runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const db = yield* seed(NOW - 25 * HOUR);
        yield* ensureIndex();
        const st = yield* db.state();
        const afterFirst = sruCalls().length;
        yield* ensureIndex();
        const afterSecond = sruCalls().length;
        yield* TestClock.adjust(HOUR);
        yield* ensureIndex();
        return { st, afterFirst, afterSecond, afterHour: sruCalls().length };
      }).pipe(Effect.provideService(SpawnChild, recorder().spawn)),
      { clock: "test", route: failing },
    );
    expect(out.st.catchUpStartedAt).toBe(NOW);
    expect(out.afterFirst).toBe(1);
    expect(out.afterSecond).toBe(1);
    expect(out.afterHour).toBe(2);
  });

  test("the hand command ignores the guard: buildIndex runs right after a failure", async () => {
    const calls = await runDriven(
      Effect.gen(function* () {
        yield* buildIndex("me");
        yield* buildIndex("me");
        return sruCalls().length;
      }),
      { route: threePages({ fail: "1" }).route },
    );
    expect(calls).toBe(2);
  });
});

// Driven TestClock: a catch-up page followed by a build page meets the source throttle, which `drive` advances.
describe("a catch-up too large for paging", () => {
  const mass: Route = (u) => {
    if (u.hostname !== "zoekservice.overheid.nl") return undefined;
    const q = query(u);
    // a mass re-stamp: 30,000 records modified since yesterday
    if (q.startsWith("dcterms.modified")) return text(page(["BWBR0000009"], 30_000, 1001));
    return text(page(["BWBR0000001"], 1));
  };

  test("a first page over 25,000 records stops and runs a full build instead", async () => {
    const builtAt = Date.now() - 25 * HOUR;
    const out = await runDriven(
      Effect.gen(function* () {
        const db = yield* seed(builtAt);
        const day = yield* today;
        const result = yield* catchUp("me");
        return { day, result, hit: yield* db.byBwbId("BWBR0000009", day) };
      }),
      { route: mass },
    );
    expect(out.result).toBe("built");
    expect(sruCalls().map(query)).toEqual([`dcterms.modified>=${dayAt(builtAt)}`, `overheidbwb.geldigheidsdatum=${out.day}`]);
    // the catch-up page was not written: the full build is the source of truth
    expect(out.hit).toBeUndefined();
  });

  test("the full build instead respects the 1 h guard after a failed build; the hand command does not", async () => {
    const builtAt = Date.now() - 25 * HOUR;
    const out = await runDriven(
      Effect.gen(function* () {
        const db = yield* seed(builtAt);
        // a build that died after beginning its generation, just now
        yield* db.beginGeneration();
        const auto = yield* catchUp("me");
        const autoQueries = sruCalls().map(query);
        const hand = yield* catchUp("me", { force: true });
        return { auto, autoQueries, hand };
      }),
      { route: mass },
    );
    expect(out.auto).toBe("failed");
    expect(out.autoQueries).toEqual([`dcterms.modified>=${dayAt(builtAt)}`]);
    expect(out.hand).toBe("built");
  });
});
