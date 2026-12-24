/**
 * Effect test support. `runTest(effect, { route, env, clock, processMode })` runs an effect with every service the code under test
 * needs, backed by fakes: a fake fetch over a route table (unmatched URL -> 404 `no mock route for <url>`), the stderr logger (level `error`, or env LOG_LEVEL) and a temp
 * CACHE_DIR (also in AppConfig; `env` overrides it) and, with `clock: "test"`, a TestClock. `processMode` sets
 * AppConfig.processMode (default "cli": `Background.fork` then starts nothing); the real `Background` records every
 * fork call in `world().forks` (`{ key, started }`). Wrap a call in `drive(...)` (with `clock: "test"`) so throttle waits,
 * retry backoff and route timeouts advance virtually instead of in real time. Later tasks add their services (AppConfig, cache, ...) to
 * `TestServices` and to `testLayer`.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Clock, Context, Effect, Exit, Fiber, Layer, ManagedRuntime } from "effect";
import type { Scope } from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { Background, backgroundLayer } from "../../src/core/background.ts";
import { Breaker, breakerLayer } from "../../src/core/breaker.ts";
import { Cache, cacheLayer } from "../../src/core/cache/cache.ts";
import { CacheStore, cacheStoreLayer } from "../../src/core/cache/store.ts";
import { AppConfig, configFromEnv, type ProcessMode } from "../../src/core/config.ts";
import { SqliteFiles, sqliteFilesLayer } from "../../src/core/db.ts";
import { Downloads, downloadsLayer } from "../../src/core/downloads.ts";
import { Upstream, upstreamLayer } from "../../src/core/http/upstream.ts";
import { isLogLevel, loggerLayer } from "../../src/core/log.ts";
import { Memo, memoLayer } from "../../src/core/memo.ts";
import type { PdfText } from "../../src/core/pdf-text.ts";
import { pdfTextLayer } from "../../src/sources/tk/files.ts";

export interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  /** The fetch's abort signal, for cancellation tests. */
  signal?: AbortSignal;
  /** The fetch's redirect mode. */
  redirect?: RequestInit["redirect"];
  /** Bun's `tls` fetch option (SNI and certificate check of a request pinned to an address). */
  tls?: unknown;
}

export type Route = (url: URL, call: FetchCall) => Response | undefined | Promise<Response | undefined>;

/** One `Background.fork` call: its key and whether the work started. */
export interface ForkCall {
  key: string;
  started: boolean;
}

export interface TestWorld {
  calls: FetchCall[];
  cacheDir: string;
  /** Every `Background.fork` call, in order. */
  forks: ForkCall[];
}

/** Services `runTest` provides. Grows as core tasks land. */
export type TestServices = AppConfig | HttpClient.HttpClient | SqliteFiles | CacheStore | Cache | Breaker | Upstream | Memo | PdfText | Background | Downloads | Scope.Scope;

/** Services `testLayer` must build; `Scope` comes from `Effect.scoped`. A service missing from the layer fails to compile. */
type LayerServices = Exclude<TestServices, Scope.Scope>;

export interface TestOptions {
  env?: Record<string, string>;
  route?: Route;
  clock?: "live" | "test";
  /** AppConfig.processMode (not an env var: the CLI sets it from the command). Default "cli". */
  processMode?: ProcessMode;
  /** AppConfig.fullOutput (the CLI's --full). Default false. */
  fullOutput?: boolean;
}

let current: TestWorld = { calls: [], cacheDir: "", forks: [] };

/** The current test's recorded fetch calls and cache dir. Stays readable after `runTest` returns. */
export function world(): TestWorld {
  return current;
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
}

export function text(body: string, status = 200, contentType = "text/plain"): Response {
  return new Response(body, { status, headers: { "content-type": contentType } });
}

function tlsOf(init: RequestInit | undefined): { tls?: unknown } {
  const tls = (init as { tls?: unknown } | undefined)?.tls;
  return tls === undefined ? {} : { tls };
}

function fakeFetch(w: TestWorld, route: Route): typeof globalThis.fetch {
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : undefined;
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers ?? req?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const raw = init?.body;
    const body = typeof raw === "string" ? raw : raw instanceof Uint8Array ? new TextDecoder().decode(raw) : undefined;
    const call: FetchCall = { url, method: init?.method ?? req?.method ?? "GET", headers, ...(body === undefined ? {} : { body }), ...(init?.signal ? { signal: init.signal } : {}), ...(init?.redirect ? { redirect: init.redirect } : {}), ...tlsOf(init) };
    w.calls.push(call);
    return (await route(new URL(url), call)) ?? text(`no mock route for ${url}`, 404);
  };
  return fake as typeof globalThis.fetch;
}

/** The real `backgroundLayer`, with each fork call recorded in the world. */
function recordingBackground(w: TestWorld): Layer.Layer<Background, never, AppConfig> {
  return Layer.effect(
    Background,
    Effect.gen(function* () {
      const real = Context.get(yield* Layer.build(backgroundLayer), Background);
      return Background.of({
        running: real.running,
        fork: (key, work) => real.fork(key, work).pipe(Effect.tap((started) => Effect.sync(() => void w.forks.push({ key, started })))),
      });
    }),
  );
}

function testLayer(w: TestWorld, o: TestOptions): Layer.Layer<LayerServices> {
  const http = FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fakeFetch(w, o.route ?? (() => undefined)))));
  // A bad `env` is a test bug: die instead of widening every test's error type with ConfigError
  const config = Layer.orDie(configFromEnv({ CACHE_DIR: w.cacheDir, ...o.env }, { ...(o.processMode ? { processMode: o.processMode } : {}), ...(o.fullOutput ? { fullOutput: true } : {}) }));
  const logLevel = process.env.LOG_LEVEL;
  const logger = loggerLayer(logLevel !== undefined && isLogLevel(logLevel) ? logLevel : "error");
  const store = cacheStoreLayer.pipe(Layer.provide(Layer.merge(config, sqliteFilesLayer)));
  const cache = cacheLayer.pipe(Layer.provideMerge(store));
  const upstream = upstreamLayer.pipe(Layer.provideMerge(Layer.mergeAll(http, cache, breakerLayer)));
  // on top, as in servicesLayer: background fibers stop before the services below close
  const base = recordingBackground(w).pipe(Layer.provideMerge(Layer.mergeAll(upstream, config, logger, sqliteFilesLayer, memoLayer, downloadsLayer, pdfTextLayer)));
  return o.clock === "test" ? Layer.merge(base, TestClock.layer()) : base;
}

function begin(): TestWorld {
  current = { calls: [], cacheDir: mkdtempSync(join(tmpdir(), "dutch-data-test-")), forks: [] };
  return current;
}

function run<A, E, X>(effect: Effect.Effect<A, E, TestServices>, o: TestOptions, exec: (e: Effect.Effect<A, E>) => Promise<X>): Promise<X> {
  const w = begin();
  const provided = effect.pipe(Effect.scoped, Effect.provide(testLayer(w, o)));
  return exec(provided).finally(() => rmSync(w.cacheDir, { recursive: true, force: true }));
}

export function runTest<A, E>(effect: Effect.Effect<A, E, TestServices>, o: TestOptions = {}): Promise<A> {
  return run(effect, o, (e) => Effect.runPromise(e));
}

export function runTestExit<A, E>(effect: Effect.Effect<A, E, TestServices>, o: TestOptions = {}): Promise<Exit.Exit<A, E>> {
  return run(effect, o, (e) => Effect.runPromiseExit(e));
}

/**
 * One world kept across several awaited runs (a test that calls tools one after another and checks what the cache
 * saved): the services stay up until `dispose`. `world()` points at this session's world while it is the newest.
 */
export interface TestSession {
  world: TestWorld;
  run<A, E>(effect: Effect.Effect<A, E, TestServices>): Promise<A>;
  runExit<A, E>(effect: Effect.Effect<A, E, TestServices>): Promise<Exit.Exit<A, E>>;
  dispose(): Promise<void>;
}

export function testSession(o: TestOptions = {}): TestSession {
  const w = begin();
  const runtime = ManagedRuntime.make(testLayer(w, o));
  return {
    world: w,
    run: (effect) => runtime.runPromise(Effect.scoped(effect)),
    runExit: (effect) => runtime.runPromiseExit(Effect.scoped(effect)),
    async dispose() {
      await runtime.dispose();
      rmSync(w.cacheDir, { recursive: true, force: true });
    },
  };
}

/** Lets the fake fetch's promises and other real macrotasks settle. */
const flushMacrotasks = Effect.promise(() => new Promise<void>((r) => setTimeout(r, 0)));

/**
 * Run `effect` on the TestClock (the run needs `clock: "test"`): the clock starts at the real wall time (never moved
 * back) and moves `stepMs` after every event-loop turn (a `setTimeout(0)`, about 1.2 ms) in which the fiber is not
 * done. Throttle waits, retry backoff and route timeouts then take no real time.
 *
 * Virtual time runs ahead of real time even while real I/O is pending (about 85x: a real 20 ms wait is about 1700 ms
 * of virtual time), so a virtual timeout around real work fires early: a 15 s attempt timeout is about 180 ms real.
 * Give real work inside a virtual timeout a large limit (see `pdfJsTimeoutMs` in the tk tests).
 *
 * Two guards fail a stuck run with a message instead of waiting for bun's 5 s test timeout: `maxSteps` virtual steps
 * (enough for 600 s at 100 ms) and `budgetMs` of real time (default 4 s, which a fiber that waits on something that
 * never happens always reaches; raise it only for a test that does real work for that long).
 */
export function drive<A, E, R>(effect: Effect.Effect<A, E, R>, stepMs = 100, maxSteps = 10_000, budgetMs = 4_000): Effect.Effect<A, E, R> {
  return Effect.gen(function* () {
    const started = performance.now();
    // on a live clock `adjust` is missing: say what to do instead of "testClock.adjust is not a function"
    const step = TestClock.adjust(stepMs).pipe(Effect.catchDefect(() => Effect.die(new Error('drive: the run needs clock: "test"'))));
    const now = Date.now();
    if ((yield* Clock.currentTimeMillis) < now) yield* TestClock.setTime(now);
    const fiber = yield* Effect.forkChild(effect);
    for (let i = 0; i < maxSteps; i++) {
      yield* flushMacrotasks;
      if (fiber.pollUnsafe()) return yield* Fiber.join(fiber);
      if (performance.now() - started > budgetMs) {
        return yield* Effect.die(new Error(`drive: not done after ${budgetMs} ms real time, fiber still suspended`));
      }
      yield* step;
    }
    return yield* Effect.die(new Error(`drive: not done after ${maxSteps} steps of ${stepMs} ms`));
  });
}

/** `runTest` of `drive(effect)` on the TestClock: the usual way to test code that waits on throttles or backoff. */
export function runDriven<A, E>(effect: Effect.Effect<A, E, TestServices>, o: TestOptions = {}): Promise<A> {
  return runTest(drive(effect), { ...o, clock: "test" });
}

/** `runTestExit` of `drive(effect)` on the TestClock. */
export function runDrivenExit<A, E>(effect: Effect.Effect<A, E, TestServices>, o: TestOptions = {}): Promise<Exit.Exit<A, E>> {
  return runTestExit(drive(effect), { ...o, clock: "test" });
}
