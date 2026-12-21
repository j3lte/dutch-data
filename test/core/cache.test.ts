import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, Effect, Exit, Fiber, Ref } from "effect";
import { TestClock } from "effect/testing";
import * as codec from "../../src/core/cache/codec.ts";
import { Cache, type CacheRoute } from "../../src/core/cache/cache.ts";
import { CacheStore } from "../../src/core/cache/store.ts";
import { StaleNotes, staleLimitSeconds, staleLine, type StaleNote } from "../../src/core/cache/stale.ts";
import { attemptBudget, withDeadline } from "../../src/core/deadline.ts";
import { UpstreamError } from "../../src/core/errors.ts";
import { loggerLayer } from "../../src/core/log.ts";
import { runTest, runTestExit } from "../support/effect.ts";

const START = Date.parse("2026-12-17T12:00:00Z");
const MIN = 60_000;

function upstream503(): UpstreamError {
  return new UpstreamError({ source: "tk", status: 503, message: "503 Service Unavailable", reason: "status" });
}

function route(o: Partial<CacheRoute<number>> = {}): CacheRoute<number> {
  return { source: "tk", key: "k", ttlSeconds: 600, ...o };
}

/** Runs `f` with a StaleNotes ref; returns its result and the notes. */
function withNotes<A, E, R>(f: Effect.Effect<A, E, R>): Effect.Effect<{ value: A; notes: StaleNote[] }, E, R> {
  return Effect.gen(function* () {
    const ref = yield* Ref.make<StaleNote[]>([]);
    const value = yield* f.pipe(Effect.provideService(StaleNotes, ref));
    return { value, notes: yield* Ref.get(ref) };
  });
}

function never(): Effect.Effect<number> {
  return Effect.die(new Error("fetch must not run"));
}

describe("staleLimitSeconds", () => {
  test("TTL classes", () => {
    expect(staleLimitSeconds(0)).toBe(3600);
    expect(staleLimitSeconds(600)).toBe(3600);
    expect(staleLimitSeconds(601)).toBe(86400);
    expect(staleLimitSeconds(3600)).toBe(86400);
    expect(staleLimitSeconds(3601)).toBe(2592000);
  });
});

describe("staleLine", () => {
  test("hours", () => {
    expect(
      staleLine(
        { source: "tk", fetchedAt: Date.parse("2026-12-17T14:02:00Z"), reason: "HTTP 503: 503 Service Unavailable" },
        Date.parse("2026-12-17T20:02:00Z"),
      ),
    ).toBe("stale: tk data from 2026-12-17T14:02Z (6 h old); HTTP 503: 503 Service Unavailable");
  });

  test("minutes under an hour, days from 48 h", () => {
    const fetchedAt = Date.parse("2026-12-17T14:02:30Z");
    expect(staleLine({ source: "cbs", fetchedAt, reason: "r" }, fetchedAt + 59 * MIN)).toBe("stale: cbs data from 2026-12-17T14:02Z (59 min old); r");
    expect(staleLine({ source: "cbs", fetchedAt, reason: "r" }, fetchedAt + 47 * 60 * MIN)).toContain("(47 h old)");
    expect(staleLine({ source: "cbs", fetchedAt, reason: "r" }, fetchedAt + 48 * 60 * MIN)).toContain("(2 d old)");
  });
});

describe("Cache.peek", () => {
  test("a fresh hit answers; missing and expired give undefined; nothing is fetched or stored", () =>
    runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        const cache = yield* Cache;
        expect(yield* cache.peek(route())).toBeUndefined();
        yield* cache.cached(route(), Effect.succeed(1));
        expect(yield* cache.peek(route())).toBe(1);
        expect(yield* cache.peek(route({ fresh: true }))).toBeUndefined();
        yield* TestClock.adjust("11 minutes");
        expect(yield* cache.peek(route())).toBeUndefined();
        // the expired row was not touched: a failing fetch still falls back to it
        expect(yield* cache.cached(route(), Effect.fail(upstream503()))).toBe(1);
        expect(yield* cache.peek(route({ key: "other" }))).toBeUndefined();
        expect(yield* cache.cached(route({ key: "other" }), Effect.succeed(5))).toBe(5);
      }),
      { clock: "test" },
    ));

  test("a stored value failing valid gives undefined", () =>
    runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        const cache = yield* Cache;
        yield* cache.cached(route(), Effect.succeed(1));
        expect(yield* cache.peek(route({ valid: (v) => v !== 1 }))).toBeUndefined();
        expect(yield* cache.peek(route({ valid: (v) => v === 1 }))).toBe(1);
      }),
      { clock: "test" },
    ));
});

describe("Cache.cached", () => {
  test("a fresh hit makes no fetch; an expired row refetches and stores", () =>
    runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        const cache = yield* Cache;
        expect(yield* cache.cached(route(), Effect.succeed(1))).toBe(1);
        expect(yield* cache.cached(route(), never())).toBe(1);
        yield* TestClock.adjust("11 minutes");
        expect(yield* cache.cached(route(), Effect.succeed(2))).toBe(2);
        expect(yield* cache.cached(route(), never())).toBe(2);
      }),
      { clock: "test" },
    ));

  test("each caller gets its own copy of an object value", () =>
    runTest(
      Effect.gen(function* () {
        const cache = yield* Cache;
        const r = { source: "tk", key: "o", ttlSeconds: 600 };
        const a = yield* cache.cached(r, Effect.succeed({ n: 1 }));
        a.n = 99;
        expect((yield* cache.cached(r, Effect.succeed({ n: 2 }))).n).toBe(1);
      }),
    ));

  test("fresh: true refetches; valid false refetches", () =>
    runTest(
      Effect.gen(function* () {
        const cache = yield* Cache;
        yield* cache.cached(route(), Effect.succeed(1));
        expect(yield* cache.cached(route({ fresh: true }), Effect.succeed(2))).toBe(2);
        expect(yield* cache.cached(route({ valid: (v) => v !== 2 }), Effect.succeed(3))).toBe(3);
      }),
    ));

  test("a fresh value that fails valid is returned but not stored", () =>
    runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        const cache = yield* Cache;
        const r = route({ valid: (v) => v !== 2 });
        yield* cache.cached(r, Effect.succeed(1));
        yield* TestClock.adjust("11 minutes");
        expect(yield* cache.cached(r, Effect.succeed(2))).toBe(2);
        // the bad value did not overwrite the row: the old one still stands in for a failed fetch
        const { value, notes } = yield* withNotes(cache.cached(r, Effect.fail(upstream503())));
        expect(value).toBe(1);
        expect(notes).toEqual([{ source: "tk", fetchedAt: START, reason: "HTTP 503: 503 Service Unavailable" }]);
      }),
      { clock: "test" },
    ));

  test("an expired row is not decoded when the fetch succeeds; it is when the fetch fails", () =>
    runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        const cache = yield* Cache;
        const store = yield* CacheStore;
        const put = (key: string, body: string) =>
          store.put("tk", { key, body, fetchedAt: START - 2 * MIN, freshUntil: START - MIN, staleUntil: START + 60 * MIN });
        // count real decodes: the spy wraps codec.decodeBody, which Row.read calls on first use only
        const spy = spyOn(codec, "decodeBody");
        try {
          yield* put("a", "5");
          expect(yield* cache.cached(route({ key: "a", valid: () => true }), Effect.succeed(7))).toBe(7);
          expect(spy).toHaveBeenCalledTimes(0);
          // a body that is not JSON costs nothing either
          yield* put("b", "not json");
          expect(yield* cache.cached(route({ key: "b" }), Effect.succeed(8))).toBe(8);
          expect(spy).toHaveBeenCalledTimes(0);
          yield* put("c", "6");
          expect(yield* cache.cached(route({ key: "c", valid: () => true }), Effect.fail(upstream503()))).toBe(6);
          expect(spy).toHaveBeenCalledTimes(1);
        } finally {
          spy.mockRestore();
        }
        // a row failing valid is no fallback
        const err = yield* Effect.flip(cache.cached(route({ key: "c", valid: () => false }), Effect.fail(upstream503())));
        expect(err).toBeInstanceOf(UpstreamError);
      }),
      { clock: "test" },
    ));

  test("expired row within the stale limit + counted failure: old value and one note", () =>
    runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        const cache = yield* Cache;
        yield* cache.cached(route(), Effect.succeed(1));
        yield* TestClock.adjust("30 minutes");
        const { value, notes } = yield* withNotes(cache.cached(route(), Effect.fail(upstream503())));
        expect(value).toBe(1);
        expect(notes).toEqual([{ source: "tk", fetchedAt: START, reason: "HTTP 503: 503 Service Unavailable" }]);
      }),
      { clock: "test" },
    ));

  test("fallback without StaleNotes in context still answers", () =>
    runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        const cache = yield* Cache;
        yield* cache.cached(route(), Effect.succeed(1));
        yield* TestClock.adjust("30 minutes");
        expect(yield* cache.cached(route(), Effect.fail(upstream503()))).toBe(1);
      }),
      { clock: "test" },
    ));

  test("past the stale limit: the error", async () => {
    const exit = await runTestExit(
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        const cache = yield* Cache;
        yield* cache.cached(route(), Effect.succeed(1));
        yield* TestClock.adjust("61 minutes");
        return yield* cache.cached(route(), Effect.fail(upstream503()));
      }),
      { clock: "test" },
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(JSON.stringify(exit)).toContain("UpstreamError");
  });

  test("a 404 never falls back and records no note", () =>
    runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        const cache = yield* Cache;
        yield* cache.cached(route(), Effect.succeed(1));
        yield* TestClock.adjust("11 minutes");
        const gone = new UpstreamError({ source: "tk", status: 404, message: "404 Not Found", reason: "status" });
        const { value, notes } = yield* withNotes(Effect.flip(cache.cached(route(), Effect.fail(gone))));
        expect(value).toBe(gone);
        expect(notes).toEqual([]);
      }),
      { clock: "test" },
    ));

  test("staleSeconds overrides the TTL class: 59 min falls back, 61 min fails", () =>
    runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        const cache = yield* Cache;
        const day = route({ ttlSeconds: 86400, staleSeconds: 3600 });
        yield* cache.cached(day, Effect.succeed(1));
        yield* TestClock.adjust("59 minutes");
        // fresh: true forces the fetch while the row is still fresh
        expect(yield* cache.cached({ ...day, fresh: true }, Effect.fail(upstream503()))).toBe(1);
        yield* TestClock.adjust("2 minutes");
        const err = yield* Effect.flip(cache.cached({ ...day, fresh: true }, Effect.fail(upstream503())));
        expect(err).toBeInstanceOf(UpstreamError);
      }),
      { clock: "test" },
    ));

  test("CACHE_DISABLED: always fetches, no fallback", () =>
    runTest(
      Effect.gen(function* () {
        const cache = yield* Cache;
        expect(yield* cache.cached(route(), Effect.succeed(1))).toBe(1);
        expect(yield* cache.cached(route(), Effect.succeed(2))).toBe(2);
        const err = yield* Effect.flip(cache.cached(route(), Effect.fail(upstream503())));
        expect(err).toBeInstanceOf(UpstreamError);
      }),
      { env: { CACHE_DISABLED: "true" } },
    ));
});

describe("shared in-flight fetch", () => {
  interface Probe {
    runs: number;
    interrupts: number;
    fetch: Effect.Effect<number>;
  }

  function probe(): Probe {
    const p: Probe = {
      runs: 0,
      interrupts: 0,
      fetch: Effect.suspend(() => {
        p.runs++;
        return Effect.sleep("1 second").pipe(
          Effect.as(7),
          Effect.onInterrupt(() => Effect.sync(() => void p.interrupts++)),
        );
      }),
    };
    return p;
  }

  function settle(): Effect.Effect<void> {
    return Effect.gen(function* () {
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
    });
  }

  test("two concurrent callers share one fetch", () =>
    runTest(
      Effect.gen(function* () {
        const cache = yield* Cache;
        const p = probe();
        const a = yield* Effect.forkChild(cache.cached(route(), p.fetch));
        const b = yield* Effect.forkChild(cache.cached(route(), p.fetch));
        yield* settle();
        yield* TestClock.adjust("1 second");
        expect(yield* Fiber.join(a)).toBe(7);
        expect(yield* Fiber.join(b)).toBe(7);
        expect(p.runs).toBe(1);
      }),
      { clock: "test" },
    ));

  test("interrupting one caller leaves the other's result intact", () =>
    runTest(
      Effect.gen(function* () {
        const cache = yield* Cache;
        const p = probe();
        const a = yield* Effect.forkChild(cache.cached(route(), p.fetch));
        const b = yield* Effect.forkChild(cache.cached(route(), p.fetch));
        yield* settle();
        yield* Fiber.interrupt(a);
        yield* TestClock.adjust("1 second");
        expect(yield* Fiber.join(b)).toBe(7);
        expect(p.runs).toBe(1);
        expect(p.interrupts).toBe(0);
      }),
      { clock: "test" },
    ));

  test("interrupting both callers interrupts the fetch once; the next call fetches anew", () =>
    runTest(
      Effect.gen(function* () {
        const cache = yield* Cache;
        const p = probe();
        const a = yield* Effect.forkChild(cache.cached(route(), p.fetch));
        const b = yield* Effect.forkChild(cache.cached(route(), p.fetch));
        yield* settle();
        yield* Fiber.interrupt(a);
        yield* Fiber.interrupt(b);
        expect(p.interrupts).toBe(1);
        const c = yield* Effect.forkChild(cache.cached(route(), p.fetch));
        yield* settle();
        yield* TestClock.adjust("1 second");
        expect(yield* Fiber.join(c)).toBe(7);
        expect(p.runs).toBe(2);
      }),
      { clock: "test" },
    ));
});

describe("shared in-flight fetch under per-caller deadlines", () => {
  function deadlineError(): UpstreamError {
    return new UpstreamError({ source: "tk", status: 0, message: "no time left", reason: "deadline" });
  }

  /** A fetch that needs 10 s and, like Upstream, gives up with `deadline` when its attempt budget runs out. */
  function slowFetch(counter: { runs: number }): Effect.Effect<number, UpstreamError> {
    return Effect.gen(function* () {
      counter.runs++;
      const budget = yield* attemptBudget(30_000);
      if (budget === undefined) return yield* Effect.fail(deadlineError());
      return yield* Effect.sleep("10 seconds").pipe(
        Effect.as(9),
        Effect.timeoutOrElse({ duration: budget, orElse: () => Effect.fail(deadlineError()) }),
      );
    });
  }

  function settle(): Effect.Effect<void> {
    return Effect.gen(function* () {
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
    });
  }

  test("A (6 s left) falls back cleanly; B (60 s left) joining A's flight gets the fresh value", () =>
    runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        const cache = yield* Cache;
        yield* cache.cached(route(), Effect.succeed(1));
        yield* TestClock.adjust("11 minutes");
        const counter = { runs: 0 };
        const a = yield* Effect.forkChild(withDeadline("a", 6)(withNotes(cache.cached(route(), slowFetch(counter)))));
        yield* settle();
        const b = yield* Effect.forkChild(withDeadline("b", 60)(withNotes(cache.cached(route(), slowFetch(counter)))));
        yield* settle();
        yield* TestClock.adjust("2 seconds");
        const resA = yield* Fiber.join(a);
        expect(resA.value).toBe(1);
        expect(resA.notes).toHaveLength(1);
        yield* TestClock.adjust("10 seconds");
        const resB = yield* Fiber.join(b);
        expect(resB).toEqual({ value: 9, notes: [] });
        // A's deadline cut the first attempt (its budget was taken before B joined); B's longer deadline reran it
        expect(counter.runs).toBe(2);
      }),
      { clock: "test" },
    ));

  test("a stale note from inside the flight reaches every caller", () =>
    runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        const cache = yield* Cache;
        const inner = route({ key: "inner" });
        yield* cache.cached(inner, Effect.succeed(1));
        yield* TestClock.adjust("11 minutes");
        const outer = Effect.sleep("1 second").pipe(
          Effect.andThen(cache.cached(inner, Effect.fail(upstream503()))),
          Effect.map((n) => n + 100),
        );
        const a = yield* Effect.forkChild(withDeadline("a", 60)(withNotes(cache.cached(route({ key: "outer" }), outer))));
        yield* settle();
        const b = yield* Effect.forkChild(withDeadline("b", 60)(withNotes(cache.cached(route({ key: "outer" }), outer))));
        yield* settle();
        yield* TestClock.adjust("1 second");
        const note = { source: "tk", fetchedAt: START, reason: "HTTP 503: 503 Service Unavailable" };
        expect(yield* Fiber.join(a)).toEqual({ value: 101, notes: [note] });
        expect(yield* Fiber.join(b)).toEqual({ value: 101, notes: [note] });
      }),
      { clock: "test" },
    ));
});

/** One entries row as the file holds it. */
interface Stored {
  kind: string;
  codec: string;
  rawBytes: number;
  bytes: number;
  len: number;
  type: string;
}

const STORED_SQL = "SELECT kind, codec, raw_bytes AS rawBytes, bytes, length(body) AS len, typeof(body) AS type FROM entries WHERE key = 'k'";

/** A row as another version or a damaged file could leave it; `body` is an SQL literal. */
function writeRow(store: Context.Service.Shape<typeof CacheStore>, body: string, kind: string, codec: string, rawBytes: number) {
  const until = Date.now() + 3_600_000;
  return store
    .query("tk", `INSERT OR REPLACE INTO entries VALUES ('k', ${body}, '${kind}', '${codec}', ${rawBytes}, ${Date.now()}, ${until}, ${until}, 5)`)
    .pipe(Effect.orDie);
}

function storedRow(): Effect.Effect<Stored | undefined, never, CacheStore> {
  return Effect.gen(function* () {
    const store = yield* CacheStore;
    return ((yield* store.query("tk", STORED_SQL).pipe(Effect.orDie)) as Stored[])[0];
  });
}

describe("schema 3: compressed bodies, raw text values", () => {
  test("a 1 MB JSON value is stored smaller than its text and reads back equal", () =>
    runTest(
      Effect.gen(function* () {
        const cache = yield* Cache;
        const store = yield* CacheStore;
        const value = { rows: Array.from({ length: 30_000 }, (_, i) => ({ id: i, naam: `Gemeente ${i % 97}`, waarde: (i * 31) % 1000 })) };
        const text = JSON.stringify(value);
        expect(text.length).toBeGreaterThan(1_000_000);
        const r = { source: "tk", key: "k", ttlSeconds: 600 };
        yield* cache.cached(r, Effect.succeed(value));
        expect(yield* cache.cached(r, never() as unknown as Effect.Effect<typeof value>)).toEqual(value);
        const row = yield* storedRow();
        expect(row?.kind).toBe("json");
        expect(row?.codec).not.toBe("none");
        expect(row?.type).toBe("blob");
        expect(row?.rawBytes).toBe(Buffer.byteLength(text));
        // bytes is the stored size, which is what counts against maxMb
        expect(row?.bytes).toBe(row?.len);
        expect(row?.bytes).toBeLessThan(text.length / 2);
        const [s] = yield* store.stats("tk");
        expect(s?.bodyBytes).toBe(row?.bytes);
      }),
    ));

  test("a string value is stored without JSON quoting", () =>
    runTest(
      Effect.gen(function* () {
        const cache = yield* Cache;
        const store = yield* CacheStore;
        const value = '{"a":"b"}';
        const r = { source: "tk", key: "k", ttlSeconds: 600 };
        expect(yield* cache.cached(r, Effect.succeed(value))).toBe(value);
        expect(yield* cache.cached(r, Effect.succeed("other"))).toBe(value);
        const row = yield* storedRow();
        expect(row?.kind).toBe("text");
        expect(row?.codec).toBe("none");
        expect(yield* store.query("tk", "SELECT body FROM entries WHERE key = 'k'")).toEqual([{ body: value }]);
      }),
    ));

  test("a long string value is compressed and reads back byte for byte", () =>
    runTest(
      Effect.gen(function* () {
        const cache = yield* Cache;
        const value = `\ufeff${"<rij>é€😀</rij>\n".repeat(2000)}`;
        const r = { source: "tk", key: "k", ttlSeconds: 600 };
        yield* cache.cached(r, Effect.succeed(value));
        expect(yield* cache.cached(r, Effect.succeed("other"))).toBe(value);
        const row = yield* storedRow();
        expect(row?.kind).toBe("text");
        expect(row?.codec).not.toBe("none");
      }),
    ));

  test("a string with a lone surrogate round-trips (it goes through JSON)", () =>
    runTest(
      Effect.gen(function* () {
        const cache = yield* Cache;
        const r = { source: "tk", key: "k", ttlSeconds: 600 };
        for (const value of ["\ud800x", "x\udc00", "a\u0000b"]) {
          yield* cache.cached({ ...r, fresh: true }, Effect.succeed(value));
          expect(yield* cache.cached(r, Effect.succeed("other"))).toBe(value);
          expect((yield* storedRow())?.kind).toBe("json");
        }
      }),
    ));

  test("an unreadable row is a miss and is refetched and overwritten", () =>
    runTest(
      Effect.gen(function* () {
        const cache = yield* Cache;
        const store = yield* CacheStore;
        yield* writeRow(store, "X'0102030405'", "json", "zstd", 100);
        const r = { source: "tk", key: "k", ttlSeconds: 600 };
        expect(yield* cache.cached(r, Effect.succeed({ n: 1 }))).toEqual({ n: 1 });
        expect(yield* cache.cached(r, never() as unknown as Effect.Effect<{ n: number }>)).toEqual({ n: 1 });
        expect((yield* storedRow())?.codec).toBe("none");
      }),
    ));

  test("an unknown codec or kind is a miss, never an error", () =>
    runTest(
      Effect.gen(function* () {
        const cache = yield* Cache;
        const store = yield* CacheStore;
        const r = { source: "tk", key: "k", ttlSeconds: 600 };
        yield* writeRow(store, "'1'", "json", "brotli", 1);
        expect(yield* cache.cached(r, Effect.succeed(2))).toBe(2);
        yield* writeRow(store, "'1'", "xml", "none", 1);
        expect(yield* cache.cached(r, Effect.succeed(3))).toBe(3);
      }),
    ));

  test("a compressed text body cut short on disk is a miss, never a cut-short value", () =>
    runTest(
      Effect.gen(function* () {
        const cache = yield* Cache;
        const store = yield* CacheStore;
        const value = "<rij>Gemeente Utrecht, waarde 42</rij>\n".repeat(5000);
        const r = { source: "tk", key: "k", ttlSeconds: 600 };
        yield* cache.cached(r, Effect.succeed(value));
        expect((yield* storedRow())?.codec).not.toBe("none");
        yield* store.query("tk", "UPDATE entries SET body = substr(body, 1, length(body) - 9) WHERE key = 'k'");
        const refetched = value.replace("42", "43");
        expect(yield* cache.cached(r, Effect.succeed(refetched))).toBe(refetched);
        expect(yield* cache.cached(r, Effect.succeed("again"))).toBe(refetched);
      }),
    ));

  test("a cut-short body is no fallback either", () =>
    runTest(
      Effect.gen(function* () {
        const cache = yield* Cache;
        const store = yield* CacheStore;
        const value = "<rij>Gemeente Utrecht, waarde 42</rij>\n".repeat(5000);
        const r = { source: "tk", key: "k", ttlSeconds: 600 };
        yield* cache.cached(r, Effect.succeed(value));
        yield* store.query("tk", "UPDATE entries SET body = substr(body, 1, length(body) - 9) WHERE key = 'k'");
        const err = yield* Effect.flip(cache.cached({ ...r, fresh: true }, Effect.fail(upstream503()) as Effect.Effect<string, UpstreamError>));
        expect(err).toBeInstanceOf(UpstreamError);
      }),
    ));
});

describe("measurement log lines", () => {
  /** Debug lines carrying `message`, from running `f` with a capturing logger. */
  async function logged<A, E>(message: string, f: (cache: Context.Service.Shape<typeof Cache>) => Effect.Effect<A, E, CacheStore>): Promise<string[]> {
    const lines: string[] = [];
    await runTest(
      Effect.gen(function* () {
        yield* f(yield* Cache);
      }).pipe(Effect.provide(loggerLayer("debug", (l) => lines.push(l)))),
      { clock: "test" },
    );
    return lines.filter((l) => l.includes(` ${message}`));
  }

  test("cache miss names its reason: absent, expired, bypass, unreadable; never the key", async () => {
    const misses = await logged("cache miss", (cache) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        yield* cache.cached(route({ key: "secret-query" }), Effect.succeed(1)); // absent
        yield* cache.cached(route({ key: "secret-query" }), never()); // hit: no line
        yield* cache.cached(route({ key: "secret-query", fresh: true }), Effect.succeed(2)); // bypass
        yield* TestClock.adjust("11 minutes");
        yield* cache.cached(route({ key: "secret-query" }), Effect.succeed(3)); // expired
        const store = yield* CacheStore;
        yield* cache.cached(route({ key: "u" }), Effect.succeed("<rij>waarde 42</rij>\n".repeat(5000) as unknown as number));
        yield* store.query("tk", "UPDATE entries SET body = substr(body, 1, length(body) - 9) WHERE key = 'u'");
        yield* cache.cached(route({ key: "u" }), Effect.succeed(5)); // unreadable
      }),
    );
    expect(misses.map((l) => /reason=(\w+)/.exec(l)?.[1])).toEqual(["absent", "bypass", "expired", "absent", "unreadable"]);
    expect(misses.every((l) => l.includes("source=tk"))).toBe(true);
    expect(misses.join("\n")).not.toContain("secret-query");
  });

  test("a value failing valid() counts as an unreadable miss", async () => {
    const misses = await logged("cache miss", (cache) =>
      Effect.gen(function* () {
        yield* cache.cached(route(), Effect.succeed(1));
        yield* cache.cached(route({ valid: () => false }), Effect.succeed(2));
      }),
    );
    expect(misses.map((l) => /reason=(\w+)/.exec(l)?.[1])).toEqual(["absent", "unreadable"]);
  });

  test("cache value not stored names its reason: unencodable, invalid", async () => {
    const lines = await logged("cache value not stored", (cache) =>
      Effect.gen(function* () {
        yield* cache.cached(route({ key: "a" }), Effect.succeed(1n as unknown as number));
        yield* cache.cached(route({ key: "b", valid: (v) => v !== 2 }), Effect.succeed(2));
      }),
    );
    expect(lines.map((l) => /reason=(\w+)/.exec(l)?.[1])).toEqual(["unencodable", "invalid"]);
    expect(lines.every((l) => l.includes("source=tk"))).toBe(true);
  });
});

describe("Review Focus 3: read-only CACHE_DIR", () => {
  // root ignores permission bits: the directory would be writable
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

  async function readOnlyRun(cacheDir: (ro: string) => string): Promise<string[]> {
    const ro = mkdtempSync(join(tmpdir(), "dutch-data-ro-"));
    chmodSync(ro, 0o500);
    const lines: string[] = [];
    try {
      await runTest(
        Effect.gen(function* () {
          const cache = yield* Cache;
          expect(yield* cache.cached(route(), Effect.succeed(1))).toBe(1);
          expect(yield* cache.cached(route(), Effect.succeed(2))).toBe(2);
          expect(yield* cache.cached(route({ key: "other" }), Effect.succeed(3))).toBe(3);
          expect(yield* cache.cached(route({ source: "cbs" }), Effect.succeed(4))).toBe(4);
          const err = yield* Effect.flip(cache.cached(route(), Effect.fail(upstream503())));
          expect(err).toBeInstanceOf(UpstreamError);
        }).pipe(Effect.provide(loggerLayer("debug", (l) => lines.push(l)))),
        { env: { CACHE_DIR: cacheDir(ro) } },
      );
    } finally {
      chmodSync(ro, 0o700);
      rmSync(ro, { recursive: true, force: true });
    }
    return lines.filter((l) => l.includes(" WARN "));
  }

  function expectOneWarnPerSource(warns: string[]): void {
    expect(warns.filter((l) => l.includes("source=tk"))).toHaveLength(1);
    expect(warns.filter((l) => l.includes("source=cbs"))).toHaveLength(1);
    expect(warns).toHaveLength(2);
  }

  test.skipIf(isRoot)("read-only directory: fetched values, no fallback, no failure, one warning per source", async () => {
    expectOneWarnPerSource(await readOnlyRun((ro) => ro));
  });

  test.skipIf(isRoot)("directory that can't be created: same", async () => {
    expectOneWarnPerSource(await readOnlyRun((ro) => join(ro, "sub")));
  });
});
