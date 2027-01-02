/**
 * The files behind the links of a table (`files.ts` with the store of `downloads.ts`): where they are, who closes
 * them, and the limits. Every file is in a folder of the test, and every open and close is counted.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Context, Effect, Exit, Fiber, Layer, Logger, References, Scope, Stream } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { DOWNLOAD, downloadServer, type DownloadServer } from "../../src/app/http/downloads.ts";
import { FILES, fileSettings, heldFiles, type FileLimits, type HeldFiles } from "../../src/app/http/files.ts";
import { withDeadline } from "../../src/core/deadline.ts";
import { ExportsTable, type Downloadable, type FileWriter } from "../../src/core/downloads.ts";
import { ToolInputError } from "../../src/core/errors.ts";
import type { Upstream } from "../../src/core/http/upstream.ts";
import { passedOn } from "../support/passed-on.ts";
import { ROOMY, testFolder, type Hooks, type TestFolder } from "../support/held-files.ts";

const BASE = "https://mcp.example.org";
const FILE = { source: "fake", filename: "table.csv", licence: "Bron: Fake, CC BY 4.0" };
const KB = 1024;
const MB = 1024 * 1024;
const BUSY = "The server is busy making other files.";
const DISK = "This server cannot keep a file now.";

interface World {
  folder: TestFolder;
  files: HeldFiles;
  server: DownloadServer;
  lines: string[];
}

interface Options {
  limits?: Partial<FileLimits>;
  hooks?: Hooks;
  /** Files whose timers never run. */
  noTimers?: boolean;
}

/** Who asks: what `serve` takes from the request. */
const Client = Context.Reference<string>("test/Client", { defaultValue: () => "one" });

/** A source whose one document is "doc"; a file never asks it. */
const UPSTREAM = {
  open: () => Effect.succeed({ contentType: "application/json", length: undefined, body: Stream.make(new TextEncoder().encode("doc")) }),
} as unknown as Context.Service.Shape<typeof Upstream>;

/** The store on a folder of the test, on the TestClock; the scope ends with the run, and then every file is closed. */
async function run<A>(body: (world: World) => Effect.Effect<A, unknown, Scope.Scope>, o: Options = {}): Promise<A> {
  const folder = testFolder(o.hooks);
  const lines: string[] = [];
  const log = Logger.make(({ logLevel, message, fiber }) => {
    lines.push(`${logLevel} ${String(message)} ${JSON.stringify(fiber.getRef(References.CurrentLogAnnotations))}`);
  });
  const program = Effect.gen(function* () {
    const files = yield* heldFiles({ dir: folder.dir, limits: o.limits ?? {}, fs: folder.fs });
    const used: HeldFiles = o.noTimers ? { ...files, later: () => Effect.succeed(() => {}) } : files;
    return yield* body({ folder, files, server: downloadServer(BASE, UPSTREAM, used, Effect.service(Client)), lines });
  });
  try {
    const result = await Effect.runPromise(Effect.scoped(program).pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), Logger.layer([log])))));
    // the end of the scope closed what was left
    expect(folder.log.closes).toBe(folder.log.opens);
    expect(folder.allClosed()).toBe(true);
    return result;
  } finally {
    folder.remove();
  }
}

/** A promise that the test resolves. */
function gate(): { open(): void; opened: Promise<void> } {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

/** Real event-loop turns until `done`: a close or a timer is on its way. */
function settled(done: () => boolean): Effect.Effect<void> {
  return Effect.promise(async () => {
    for (let i = 0; i < 2_000 && !done(); i++) await new Promise((r) => setTimeout(r, 0));
    if (!done()) throw new Error("settled: never happened");
  });
}

const turns = (n: number) =>
  Effect.promise(async () => {
    for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
  });

function writing(...parts: string[]): FileWriter<never, never> {
  return (add) => Effect.forEach(parts, add, { discard: true }) as Effect.Effect<void>;
}

function offer<E = never>(server: DownloadServer, write: FileWriter<E, never>) {
  return server.downloads.offerFile(FILE, write).pipe(Effect.provideService(ExportsTable, true));
}

const linkTo = <E = never>(server: DownloadServer, write: FileWriter<E, never>) => Effect.map(offer(server, write), (o) => o.url.slice(BASE.length));

/** A file of `bytes` bytes. */
const sized = (server: DownloadServer, bytes: number) => linkTo(server, writing("x".repeat(bytes)));

/** A link of #166, to a source that is never asked here. */
function documentLink(server: DownloadServer) {
  const d: Downloadable = { request: { source: "fake", url: "https://api.example.org/doc", throttle: { key: "fake", perSecond: 1 } }, filename: "doc.json", licence: "Bron: Fake, CC0" };
  return Effect.map(server.downloads.offer(d), (o) => (o._tag === "link" ? o.url.slice(BASE.length) : ""));
}

function serve(server: DownloadServer, path: string, method = "GET", client = "client") {
  const req = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, { method }));
  // the body runs with the test's clock, as it does in the app
  return Effect.flatMap(Effect.context<never>(), (context) => Effect.map(server.serve(req, path, client), (r) => HttpServerResponse.toWeb(r, { context })));
}

const read = (res: Response) => Effect.promise(() => res.text().then((body) => body, () => "<cut>"));

/** One download in a scope of its own: closing it lets go of the file. */
const download = (server: DownloadServer, path: string, client = "client") =>
  Effect.scoped(Effect.flatMap(serve(server, path, "GET", client), (res) => Effect.map(read(res), (body) => ({ status: res.status, body }))));

const status = (server: DownloadServer, path: string) => Effect.scoped(Effect.map(serve(server, path, "HEAD"), (r) => r.status));

/** The status of each link, without using it. */
const held = (server: DownloadServer, paths: string[]) => Effect.forEach(paths, (path) => status(server, path));

/** What the tool call would answer. */
function refusal<A>(effect: Effect.Effect<A, unknown>) {
  return Effect.map(Effect.exit(effect), (exit) => {
    if (!Exit.isFailure(exit)) throw new Error("expected a failure");
    const error = Cause.squash(exit.cause);
    if (!(error instanceof ToolInputError)) throw new Error(Cause.pretty(exit.cause));
    return [error.message, error.hint];
  });
}

const warnings = (lines: string[]) => lines.filter((l) => l.startsWith("Warn"));

describe("the limits", () => {
  test("are those of the plan", () => {
    expect(FILES).toEqual({ maxBytes: 12 * MB, totalBytes: 128 * MB, maxFiles: 32, waiting: 3, perClient: 2, keepFree: 256 * MB, totalInMemory: 32 * MB });
  });
});

describe("a file without a name", () => {
  test("the folder is empty after the making, and the link still gives the bytes", () =>
    run(({ folder, server }) =>
      Effect.gen(function* () {
        const text = `a;b\r\n${"é;1,5\r\n".repeat(30_000)}`;
        const made = yield* offer(server, writing(text.slice(0, 7), text.slice(7, 100_000), text.slice(100_000)));
        expect(made.bytes).toBe(Buffer.byteLength(text));
        expect(made.downloads).toBe(5);
        expect(folder.left()).toEqual([]);
        expect(folder.log.modes).toEqual([[0o600, 0o700]]);
        const res = yield* serve(server, made.url.slice(BASE.length));
        expect(res.headers.get("content-length")).toBe(String(made.bytes));
        expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
        expect(res.headers.get("content-disposition")).toBe('attachment; filename="table.csv"');
        expect(res.headers.get("x-attribution")).toBe(FILE.licence);
        expect(yield* read(res)).toBe(text);
      }),
    ));

  test("HEAD reads nothing", () =>
    run(({ folder, server }) =>
      Effect.gen(function* () {
        const path = yield* linkTo(server, writing("abc"));
        folder.hooks.read = () => Promise.reject(new Error("HEAD read the file"));
        const res = yield* Effect.scoped(serve(server, path, "HEAD"));
        expect([res.status, res.headers.get("content-length"), res.body]).toEqual([200, "3", null]);
      }),
    ));

  test("fewer bytes than the file has is a failure, never a shorter file", () =>
    run(({ folder, server }) =>
      Effect.gen(function* () {
        const path = yield* sized(server, 100 * KB);
        folder.hooks.read = (real, buffer, offset, length, position) => (position ? Promise.resolve({ bytesRead: 0, buffer }) : real(buffer, offset, length, position));
        expect((yield* passedOn(download(server, path))).body).toBe("<cut>");
      }),
    ));

  test("a read that gives less than asked goes on from there", () =>
    run(({ folder, server }) =>
      Effect.gen(function* () {
        const text = "0123456789".repeat(20_000);
        const path = yield* linkTo(server, writing(text));
        folder.hooks.read = (real, buffer, offset, length, position) => real(buffer, offset, Math.min(length, 7_000), position);
        expect((yield* download(server, path)).body).toBe(text);
      }),
    ));

  test.each([
    ["a file", (path: string, victim: string) => writeFileSync(path, readFileSync(victim))],
    ["a symlink", (path: string, victim: string) => symlinkSync(victim, path)],
  ])("%s at its path is refused and not touched", (_name, put) =>
    run(({ folder, server, lines }) =>
      Effect.gen(function* () {
        const victim = join(folder.dir, "victim");
        writeFileSync(victim, "keep me");
        let put_at = "";
        folder.hooks.beforeOpen = (path) => put((put_at = path), victim);
        expect((yield* refusal(offer(server, writing("overwritten"))))[0]).toBe(DISK);
        expect(readFileSync(put_at, "utf8")).toBe("keep me");
        expect(readFileSync(victim, "utf8")).toBe("keep me");
        expect(folder.log.opens).toBe(0);
        expect(warnings(lines)).toEqual(['Warn cannot keep a file {"error":"EEXIST"}']);
      }),
    ));
});

describe("closed exactly once", () => {
  const closed = (folder: TestFolder) => settled(() => folder.log.closes === folder.log.opens);

  test("after the fifth download, and not before", () =>
    run(({ folder, server }) =>
      Effect.gen(function* () {
        const path = yield* linkTo(server, writing("abc"));
        for (let i = 0; i < 4; i++) expect((yield* download(server, path)).body).toBe("abc");
        yield* turns(5);
        expect(folder.log.closes).toBe(0);
        expect((yield* download(server, path)).body).toBe("abc");
        yield* closed(folder);
        expect(folder.allClosed()).toBe(true);
        expect((yield* download(server, path)).status).toBe(404);
      }),
    ));

  test("when the link expires, without a request", () =>
    run(({ folder, server }) =>
      Effect.gen(function* () {
        yield* linkTo(server, writing("abc"));
        yield* TestClock.adjust(DOWNLOAD.ttlMs - 1);
        yield* turns(5);
        expect(folder.log.closes).toBe(0);
        yield* TestClock.adjust(1);
        yield* closed(folder);
        expect(folder.allClosed()).toBe(true);
      }),
    ));

  test("after a maker that fails or dies", () =>
    run(({ folder, server }) =>
      Effect.gen(function* () {
        const failing = yield* Effect.exit(offer(server, (add) => Effect.andThen(add("x".repeat(200 * KB)), Effect.fail("the source failed" as const))));
        expect(Exit.isFailure(failing) && Cause.squash(failing.cause)).toBe("the source failed");
        const dying = yield* Effect.exit(offer(server, (add) => Effect.andThen(add("x"), Effect.die(new Error("bug")))));
        expect(Exit.isFailure(dying) && Cause.hasDies(dying.cause)).toBe(true);
        expect(folder.log.opens).toBe(2);
        expect(folder.allClosed()).toBe(true);
        expect(folder.left()).toEqual([]);
      }),
    ));

  test("after an interrupt while the maker waits for its source", () =>
    run(({ folder, server }) =>
      Effect.gen(function* () {
        const asked = gate();
        const fiber = yield* Effect.forkChild(offer(server, () => Effect.andThen(Effect.sync(asked.open), Effect.never)));
        yield* Effect.promise(() => asked.opened);
        yield* Fiber.interrupt(fiber);
        expect(folder.log.opens).toBe(1);
        expect(folder.allClosed()).toBe(true);
      }),
    ));

  test("after an interrupt during a write", () =>
    run(({ folder, server }) =>
      Effect.gen(function* () {
        const started = gate();
        const release = gate();
        folder.hooks.write = async (real, ...args) => {
          started.open();
          await release.opened;
          return real(...args);
        };
        const fiber = yield* Effect.forkChild(offer(server, writing("x".repeat(100 * KB), "y")));
        yield* Effect.promise(() => started.opened);
        const interrupted = yield* Effect.forkChild(Fiber.interrupt(fiber));
        yield* turns(5);
        // the write is one step: the file is not closed under it
        expect(folder.log.closes).toBe(0);
        release.open();
        yield* Fiber.join(interrupted);
        expect(folder.allClosed()).toBe(true);
        expect(folder.log.opens).toBe(1);
      }),
    ));

  test("an interrupt between the last write and the entry leaves an entry that the timer closes", () =>
    run(({ folder, server }) =>
      Effect.gen(function* () {
        const holder: { fiber?: Fiber.Fiber<unknown, unknown> } = {};
        folder.hooks.write = async (real, ...args) => {
          const written = await real(...args);
          holder.fiber?.interruptUnsafe();
          return written;
        };
        holder.fiber = yield* Effect.forkChild(offer(server, writing("abc")));
        const exit = yield* Fiber.await(holder.fiber);
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        expect(folder.log.closes).toBe(0);
        yield* TestClock.adjust(DOWNLOAD.ttlMs);
        yield* closed(folder);
        expect(folder.allClosed()).toBe(true);
      }),
    ));

  test("after an interrupt at every turn of the making", () =>
    run(({ folder, server }) =>
      Effect.gen(function* () {
        for (let after = 0; after < 40; after++) {
          const fiber = yield* Effect.forkChild(offer(server, writing("x".repeat(100 * KB), "y".repeat(100 * KB))));
          yield* turns(after);
          yield* Fiber.interrupt(fiber);
        }
        yield* TestClock.adjust(DOWNLOAD.ttlMs);
        yield* closed(folder);
        expect(folder.allClosed()).toBe(true);
        expect(folder.left()).toEqual([]);
      }),
    ));

  test("after the deadline of the tool", () =>
    run(({ folder, server }) =>
      Effect.gen(function* () {
        const asked = gate();
        const call = offer(server, () => Effect.andThen(Effect.sync(asked.open), Effect.never)).pipe(withDeadline("fake_table", 60));
        const fiber = yield* Effect.forkChild(Effect.exit(call));
        yield* Effect.promise(() => asked.opened);
        yield* TestClock.adjust("60 seconds");
        expect(Exit.isFailure(yield* Fiber.join(fiber))).toBe(true);
        yield* closed(folder);
        expect(folder.allClosed()).toBe(true);
      }),
    ));

  test("at the end of the app's scope, also while one is written", async () => {
    const asked = gate();
    const folders: TestFolder[] = [];
    await run(({ folder, server }) =>
      Effect.gen(function* () {
        folders.push(folder);
        yield* linkTo(server, writing("abc"));
        yield* linkTo(server, writing("def"));
        yield* Effect.forkDetach(Effect.exit(offer(server, () => Effect.andThen(Effect.sync(asked.open), Effect.never))));
        yield* Effect.promise(() => asked.opened);
        expect(folder.log.opens - folder.log.closes).toBe(3);
      }),
    );
    expect(folders[0]?.allClosed()).toBe(true);
  });

  test("a pull after the time limit gives an error, never bytes of another file", () =>
    run(({ folder, server }) =>
      Effect.gen(function* () {
        // more than one part: the platform may have read the first before the limit
        const paths = [yield* sized(server, 200 * KB), yield* sized(server, 200 * KB)];
        yield* Effect.scoped(
          Effect.gen(function* () {
            const res = yield* serve(server, paths[0] ?? "");
            yield* TestClock.adjust(DOWNLOAD.transferMs);
            // the file is still held by its link; another file is made meanwhile
            yield* linkTo(server, writing("other".repeat(100)));
            expect(yield* passedOn(read(res))).toBe("<cut>");
            // and one whose link is gone is closed: a late pull has no file to read
            const last = yield* serve(server, paths[1] ?? "");
            yield* TestClock.adjust(DOWNLOAD.ttlMs);
            expect(yield* passedOn(read(last))).toBe("<cut>");
          }),
        );
        yield* closed(folder);
      }),
    ));
});

describe("room", () => {
  test("maxBytes: a file of exactly that size is made, one byte more is refused", () =>
    run(
      ({ folder, server }) =>
        Effect.gen(function* () {
          expect((yield* offer(server, writing("x".repeat(MB)))).bytes).toBe(MB);
          expect(yield* refusal(offer(server, writing("x".repeat(MB), "y")))).toEqual(["the file is larger than 1 MB", "Ask for less."]);
          // bytes, not characters
          expect((yield* refusal(offer(server, writing("é".repeat(MB / 2 + 1)))))[0]).toBe("the file is larger than 1 MB");
          // a maker that swallows the refusal gets no link either
          const swallowing: FileWriter<never, never> = (add) => Effect.ignore(add("x".repeat(MB + 1)));
          expect((yield* refusal(offer(server, swallowing)))[0]).toBe("the file is larger than 1 MB");
          yield* settled(() => folder.log.closes === 3);
        }),
      { limits: { maxBytes: MB } },
    ));


  test.each([
    ["totalBytes", { maxBytes: 100, totalBytes: 300 }],
    ["maxFiles", { maxBytes: 100, maxFiles: 3 }],
  ])("%s pushes out the oldest file and never a link of #166", (_name, limits) =>
    run(
      ({ folder, server }) =>
        Effect.gen(function* () {
          const document = yield* documentLink(server);
          const paths = [yield* sized(server, 100), yield* sized(server, 100), yield* sized(server, 100)];
          expect(yield* held(server, paths)).toEqual([200, 200, 200]);
          const fourth = yield* sized(server, 100);
          expect(yield* held(server, [...paths, fourth, document])).toEqual([404, 200, 200, 200, 200]);
          yield* settled(() => folder.log.closes === 1);
        }),
      { limits },
    ));

  test("a thousand links of #166 push out a file, which is then closed", () =>
    run(({ folder, server }) =>
      Effect.gen(function* () {
        const path = yield* linkTo(server, writing("abc"));
        for (let i = 0; i < DOWNLOAD.maxCodes; i++) yield* documentLink(server);
        expect(yield* status(server, path)).toBe(404);
        yield* settled(() => folder.log.closes === 1);
      }),
    ));

  test("an expired file goes when it is asked for, also before its timer ran", () =>
    run(
      ({ folder, server }) =>
        Effect.gen(function* () {
          const path = yield* linkTo(server, writing("abc"));
          yield* TestClock.adjust(DOWNLOAD.ttlMs);
          expect(folder.log.closes).toBe(0);
          expect(yield* status(server, path)).toBe(404);
          yield* settled(() => folder.log.closes === 1);
          expect(folder.allClosed()).toBe(true);
        }),
      { noTimers: true },
    ));

  test("a file that is being sent is not closed and still counts", () =>
    run(
      ({ folder, server }) =>
        Effect.gen(function* () {
          const first = yield* linkTo(server, writing("a".repeat(100)));
          yield* Effect.scoped(
            Effect.gen(function* () {
              const sending = yield* serve(server, first);
              // the sent file keeps its link and still takes its 100 bytes: the next one goes
              const second = yield* sized(server, 100);
              const third = yield* sized(server, 100);
              expect(yield* held(server, [first, second, third])).toEqual([200, 404, 200]);
              yield* settled(() => folder.log.closes === 1);
              expect(folder.log.perHandle[0]).toBe(0);
              expect(yield* read(sending)).toBe("a".repeat(100));
            }),
          );
        }),
      { limits: { maxBytes: 100, totalBytes: 250 } },
    ));

  test("when what only links hold is not enough, it is the busy error and no link is dropped", () =>
    run(
      ({ folder, server }) =>
        Effect.gen(function* () {
          folder.hooks.statfs = () => Promise.resolve({ ...ROOMY, type: 0x01021994 });
          const small = yield* sized(server, 10);
          const a = yield* sized(server, 100);
          const b = yield* sized(server, 100);
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* serve(server, a);
              yield* serve(server, b, "GET", "other");
              expect((yield* refusal(offer(server, writing("x"))))[0]).toBe(BUSY);
              expect(yield* held(server, [small, a, b])).toEqual([200, 200, 200]);
            }),
          );
          expect((yield* offer(server, writing("x"))).bytes).toBe(1);
        }),
      { limits: { maxBytes: 100, totalInMemory: 250 } },
    ));

  test("the oldest of what only links hold goes, until there is room", () =>
    run(
      ({ server }) =>
        Effect.gen(function* () {
          const paths = [yield* sized(server, 50), yield* sized(server, 50), yield* sized(server, 50), yield* sized(server, 50)];
          yield* sized(server, 100);
          // two of the four had to go
          expect(yield* held(server, paths)).toEqual([404, 404, 200, 200]);
        }),
      { limits: { maxBytes: 100, totalBytes: 200 } },
    ));

  test("nothing left to drop is the busy error, not a loop", () =>
    run(
      ({ server }) =>
        Effect.gen(function* () {
          const path = yield* sized(server, 100);
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* serve(server, path);
              expect(yield* refusal(offer(server, writing("x")))).toEqual([BUSY, "Try again in a minute, or ask for less."]);
            }),
          );
          expect((yield* offer(server, writing("x"))).bytes).toBe(1);
        }),
      { limits: { maxBytes: 100, totalBytes: 150 } },
    ));
});

describe("the disk", () => {
  function failure(code: string): Promise<never> {
    return Promise.reject(Object.assign(new Error(`${code}: /secret/path`), { code }));
  }

  /** Fails once, then as the real one: what was made is removed. */
  function once<A extends unknown[], R>(code: string, then: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
    let failed = false;
    return (...args) => {
      if (failed) return then(...args);
      failed = true;
      return failure(code);
    };
  }

  const broken: [string, string, (folder: TestFolder) => void][] = [
    ["mkdtemp", "EROFS", (f) => (f.hooks.mkdtemp = () => failure("EROFS"))],
    ["open", "EACCES", (f) => {
      f.hooks.beforeOpen = () => {
        throw Object.assign(new Error("EACCES: /secret/path"), { code: "EACCES" });
      };
    }],
    ["unlink", "EPERM", (f) => (f.hooks.unlink = once("EPERM", (p: string) => fsp.unlink(p)))],
    ["rmdir", "EBUSY", (f) => (f.hooks.rmdir = once("EBUSY", (p: string) => fsp.rmdir(p)))],
    ["statfs", "EIO", (f) => (f.hooks.statfs = () => failure("EIO"))],
    ["a write half-way", "ENOSPC", (f) => {
      let writes = 0;
      f.hooks.write = (real, ...args) => (writes++ === 0 ? real(...args) : failure("ENOSPC"));
    }],
    ["a write that takes nothing", "ENOSPC", (f) => (f.hooks.write = (_real, buffer) => Promise.resolve({ bytesWritten: 0, buffer }))],
  ];

  test.each(broken)("%s fails: one clear error, one warning without a path, nothing left", (_name, code, breakIt) =>
    run(({ folder, server, lines }) =>
      Effect.gen(function* () {
        const before = yield* linkTo(server, writing("abc"));
        const document = yield* documentLink(server);
        breakIt(folder);
        const answer = yield* refusal(offer(server, writing("x".repeat(100 * KB), "y".repeat(100 * KB))));
        expect(answer).toEqual([DISK, "Ask for less, so that the answer fits without a file, or try again later."]);
        expect(warnings(lines)).toEqual([`Warn cannot keep a file {"error":"${code}"}`]);
        expect(folder.left()).toEqual([]);
        expect(folder.log.opens - folder.log.closes).toBe(1);
        // the file made before and the links go on
        expect((yield* download(server, before)).body).toBe("abc");
        expect(yield* status(server, document)).toBe(200);
      }),
    ));

  test("a write that takes fewer bytes than asked is repeated until all are written", () =>
    run(({ folder, server }) =>
      Effect.gen(function* () {
        folder.hooks.write = (real, buffer, offset, length, position) => real(buffer, offset, Math.min(length, 1_000), position);
        const text = "0123456789".repeat(15_000);
        const path = yield* linkTo(server, writing(text, "end"));
        expect((yield* download(server, path)).body).toBe(`${text}end`);
      }),
    ));

  /** A disk with `free` bytes left, of `type`. */
  const disk = (free: number, type = ROOMY.type) => () => Promise.resolve({ type, bsize: 1, blocks: 1_000_000_000, bavail: free });

  test("a maker that swallows a failed write gets no link, and later adds fail with the same error", () =>
    run(({ folder, server, lines }) =>
      Effect.gen(function* () {
        let writes = 0;
        folder.hooks.write = (real, ...args) => (writes++ === 0 ? failure("ENOSPC") : real(...args));
        const errors: ToolInputError[] = [];
        const swallowing: FileWriter<never, never> = (add) =>
          Effect.forEach(["x".repeat(100 * KB), "tail", "y".repeat(100 * KB)], (part) => add(part).pipe(Effect.catch((error) => Effect.sync(() => void errors.push(error)))), { discard: true });
        expect((yield* refusal(offer(server, swallowing)))[0]).toBe(DISK);
        expect(errors.map((e) => e.message)).toEqual([DISK, DISK, DISK]);
        expect(writes).toBe(1);
        expect(warnings(lines).length).toBe(1);
        yield* settled(() => folder.log.closes === 1);
        expect(folder.allClosed()).toBe(true);
      }),
    ));

  test("free room is counted in fragments where the platform gives their size", () =>
    run(
      ({ folder, server }) =>
        Effect.gen(function* () {
          const stat = { ...ROOMY, bsize: 4096, frsize: 1, bavail: 1_099 };
          folder.hooks.statfs = () => Promise.resolve(stat);
          expect((yield* refusal(offer(server, writing("a"))))[0]).toBe(DISK);
          folder.hooks.statfs = () => Promise.resolve({ ...stat, bavail: 1_100 });
          expect((yield* offer(server, writing("a"))).bytes).toBe(1);
        }),
      { limits: { maxBytes: 100, keepFree: 1_000 } },
    ));

  test("less than keepFree left after a file of maxBytes is a full disk, asked before every file", () =>
    run(
      ({ folder, server, lines }) =>
        Effect.gen(function* () {
          folder.hooks.statfs = disk(1_100);
          expect((yield* offer(server, writing("a"))).bytes).toBe(1);
          folder.hooks.statfs = disk(1_099);
          expect((yield* refusal(offer(server, writing("a"))))[0]).toBe(DISK);
          expect(warnings(lines)).toEqual(['Warn cannot keep a file {"error":"ENOSPC"}']);
          expect(folder.log.opens).toBe(1);
        }),
      { limits: { maxBytes: 100, keepFree: 1_000 } },
    ));

  test("a file system that reports no blocks is unknown and passes", () =>
    run(({ folder, server }) =>
      Effect.gen(function* () {
        folder.hooks.statfs = () => Promise.resolve({ type: 0, bsize: 0, blocks: 0, bavail: 0 });
        expect((yield* offer(server, writing("a"))).bytes).toBe(1);
      }),
    ));

  test.each([
    ["tmpfs", 0x01021994],
    ["ramfs", 0x858458f6],
    ["ramfs as a signed number", 0x858458f6 | 0],
  ])("%s holds less: totalInMemory in place of totalBytes", (_name, type) =>
    run(
      ({ folder, server }) =>
        Effect.gen(function* () {
          folder.hooks.statfs = disk(1_000_000, type);
          const first = yield* sized(server, 100);
          const second = yield* sized(server, 100);
          expect([yield* status(server, first), yield* status(server, second)]).toEqual([200, 200]);
          const third = yield* sized(server, 100);
          expect([yield* status(server, first), yield* status(server, third)]).toEqual([404, 200]);
          // transfers that hold all of it leave nothing to drop
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* serve(server, second);
              yield* serve(server, third);
              expect((yield* refusal(offer(server, writing("x"))))[0]).toBe(BUSY);
            }),
          );
        }),
      { limits: { maxBytes: 100, keepFree: 0, totalInMemory: 250 } },
    ));
});

describe("one at a time", () => {
  test("three wait and the fourth is refused; an interrupted waiter or maker gives back its place", () =>
    run(
      ({ folder, server }) =>
      Effect.gen(function* () {
        const gates = Array.from({ length: 8 }, () => ({ asked: gate(), release: gate() }));
        const call = (i: number) =>
          Effect.forkChild(
            offer(server, (add) =>
              Effect.gen(function* () {
                gates[i]?.asked.open();
                yield* Effect.promise(() => gates[i]?.release.opened ?? Promise.resolve());
                yield* add(String(i));
              }),
            ),
            { startImmediately: true },
          );
        const making = yield* call(0);
        const waiting = [yield* call(1), yield* call(2), yield* call(3)];
        yield* Effect.promise(() => gates[0]?.asked.opened ?? Promise.resolve());
        yield* turns(5);
        expect(folder.log.opens).toBe(1);
        expect(yield* refusal(offer(server, writing("x")))).toEqual([BUSY, "Try again in a minute, or ask for less."]);
        // a waiter leaves: its place is free for another
        yield* Fiber.interrupt(waiting[0] as Fiber.Fiber<unknown, unknown>);
        const late = yield* call(4);
        expect((yield* refusal(offer(server, writing("x"))))[0]).toBe(BUSY);
        // the maker leaves: the next one has its turn
        yield* Fiber.interrupt(making);
        yield* Effect.promise(() => gates[2]?.asked.opened ?? Promise.resolve());
        for (const gate of gates) gate.release.open();
        for (const fiber of [waiting[1], waiting[2], late]) yield* Fiber.join(fiber as Fiber.Fiber<unknown, unknown>);
        expect(folder.log.opens).toBe(4);
        for (let i = 0; i < 4; i++) yield* offer(server, writing("x"));
      }),
      // one client for all of them here; its own share of the places is tested below
      { limits: { perClient: 4 } },
    ));
});

describe("a wait for the turn", () => {
  /** One call that makes until it is let go, and one that waits for its turn. */
  const started = (server: DownloadServer, seconds?: number) =>
    Effect.gen(function* () {
      const release = gate();
      const write: FileWriter<never, never> = (add) => Effect.andThen(Effect.promise(() => release.opened), add("x").pipe(Effect.orDie));
      const maker = yield* Effect.forkChild(offer(server, write), { startImmediately: true });
      const call = offer(server, writing("y"));
      const waiter = yield* Effect.forkChild(seconds === undefined ? call : call.pipe(withDeadline("fake_table", seconds)), { startImmediately: true });
      yield* turns(5);
      return { release: release.open, maker, waiter };
    });

  /** Every place is free: a client gets its two again, and no third. */
  const placesAreFree = (files: HeldFiles, server: DownloadServer) =>
    Effect.gen(function* () {
      expect(files.clientsWithPlaces()).toBe(0);
      const { release, maker, waiter } = yield* started(server);
      expect((yield* refusal(offer(server, writing("z"))))[0]).toBe(BUSY);
      release();
      yield* Fiber.join(maker);
      yield* Fiber.join(waiter);
    });

  test("of 59.9 s ends in the file", () =>
    run(({ files, server }) =>
      Effect.gen(function* () {
        const { release, maker, waiter } = yield* started(server);
        yield* TestClock.adjust(59_900);
        yield* turns(5);
        expect(waiter.pollUnsafe()).toBeUndefined();
        release();
        yield* Fiber.join(maker);
        expect((yield* Fiber.join(waiter)).bytes).toBe(1);
        yield* placesAreFree(files, server);
      }),
    ));

  test.each([
    ["at 60 s", undefined, 60_000],
    ["5 s before the deadline of its call", 30, 25_000],
  ])("is refused as busy %s, and the place is given back", (_name, seconds, ends) =>
    run(({ folder, files, server }) =>
      Effect.gen(function* () {
        const { release, maker, waiter } = yield* started(server, seconds);
        yield* TestClock.adjust(ends - 100);
        yield* turns(5);
        expect(waiter.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(100);
        yield* settled(() => waiter.pollUnsafe() !== undefined);
        expect(yield* refusal(Fiber.join(waiter))).toEqual([BUSY, "Try again in a minute, or ask for less."]);
        expect(folder.log.opens).toBe(1);
        release();
        yield* Fiber.join(maker);
        yield* placesAreFree(files, server);
      }),
    ));

  test("that is interrupted gives back the place, and takes no turn", () =>
    run(({ folder, files, server }) =>
      Effect.gen(function* () {
        const { release, maker, waiter } = yield* started(server);
        yield* TestClock.adjust(30_000);
        yield* Fiber.interrupt(waiter);
        expect(files.clientsWithPlaces()).toBe(1);
        release();
        yield* Fiber.join(maker);
        expect(folder.log.opens).toBe(1);
        yield* placesAreFree(files, server);
      }),
    ));
});

describe("a link", () => {
  test("keeps nothing of its maker", () =>
    run(({ server }) =>
      Effect.gen(function* () {
        const owned: WeakRef<object>[] = [];
        /** A file whose hint and writer close over an object of their own. */
        const made = (i: number) => {
          const own = { i };
          owned.push(new WeakRef(own));
          const hint = () => String(own.i);
          const write: FileWriter<never, never> = (add) => add(hint()).pipe(Effect.orDie);
          // the hint also hangs on the description: a server that keeps that object keeps the maker
          const file = { ...FILE, tooLargeHint: hint };
          return server.downloads.offerFile(file, write, hint).pipe(Effect.provideService(ExportsTable, true));
        };
        const paths: string[] = [];
        for (let i = 0; i < 20; i++) paths.push((yield* made(i)).url.slice(BASE.length));
        yield* turns(5);
        Bun.gc(true);
        // the collector may keep a few that something on the stack still looks like
        expect(owned.filter((ref) => ref.deref() === undefined).length).toBeGreaterThanOrEqual(15);
        expect(yield* held(server, paths)).toEqual(paths.map(() => 200));
      }),
    ));
});

describe("a timer", () => {
  const Caller = Context.Reference<string>("test/Caller", { defaultValue: () => "nobody" });

  test("has nothing of the call that started it", () =>
    run(({ files }) =>
      Effect.gen(function* () {
        const seen: string[] = [];
        const task = () => void seen.push(Fiber.getCurrent()?.getRef(Caller) ?? "no fiber");
        yield* files.later(1_000, task).pipe(Effect.provideService(Caller, "the request"));
        yield* TestClock.adjust(1_000);
        yield* settled(() => seen.length === 1);
        expect(seen).toEqual(["nobody"]);
      }),
    ));

  /** The files, with a count of the timers' tasks that ran. */
  const counting = (files: HeldFiles) => {
    const ran = { count: 0 };
    const later: HeldFiles["later"] = (ms, task) => files.later(ms, () => (ran.count++, task()));
    return { ran, server: downloadServer(BASE, UPSTREAM, { ...files, later }) };
  };

  test("is gone when its link is used up, or goes to make room", () =>
    run(
      ({ files }) =>
        Effect.gen(function* () {
          const { ran, server } = counting(files);
          const used = yield* linkTo(server, writing("abc"));
          for (let i = 0; i < DOWNLOAD.perCode; i++) expect((yield* download(server, used)).status).toBe(200);
          yield* linkTo(server, writing("abc"));
          // takes the place of the one before
          const last = yield* linkTo(server, writing("abc"));
          yield* TestClock.adjust(DOWNLOAD.ttlMs);
          yield* settled(() => ran.count === 1);
          yield* turns(5);
          expect(ran.count).toBe(1);
          expect(yield* status(server, last)).toBe(404);
        }),
      { limits: { maxFiles: 1 } },
    ));

  test("ends with the files, and the stop does not wait for it", () =>
    run(({ folder }) =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const files = yield* heldFiles({ dir: folder.dir, fs: folder.fs }).pipe(Scope.provide(scope));
        const { ran, server } = counting(files);
        yield* linkTo(server, writing("abc"));
        yield* Scope.close(scope, Exit.void);
        yield* TestClock.adjust(DOWNLOAD.ttlMs);
        yield* turns(5);
        expect(ran.count).toBe(0);
      }),
    ));
});

describe("two clients", () => {
  /** What `client` asks for. */
  const as =
    (client: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.provideService(effect, Client, client);

  const sizedFor = (server: DownloadServer, client: string, bytes: number) => sized(server, bytes).pipe(as(client));

  test("the client with the most files loses its oldest, never the one file of another", () =>
    run(
      ({ server }) =>
        Effect.gen(function* () {
          const b = yield* sizedFor(server, "b", 10);
          const a = [yield* sizedFor(server, "a", 10), yield* sizedFor(server, "a", 10)];
          a.push(yield* sizedFor(server, "a", 10), yield* sizedFor(server, "a", 10));
          expect(yield* held(server, [b, ...a])).toEqual([200, 404, 404, 200, 200]);
        }),
      { limits: { maxFiles: 3 } },
    ));

  test("the share in files counts too: many small files against one large one", () =>
    run(
      ({ server }) =>
        Effect.gen(function* () {
          const large = yield* sizedFor(server, "b", 150);
          const a = [yield* sizedFor(server, "a", 10), yield* sizedFor(server, "a", 10), yield* sizedFor(server, "a", 10)];
          yield* sizedFor(server, "c", 10);
          expect(yield* held(server, [large, ...a])).toEqual([200, 404, 200, 200]);
        }),
      { limits: { maxFiles: 4, maxBytes: 150, totalBytes: 1_000 } },
    ));

  test("a client without places is not kept", () =>
    run(({ files, server }) =>
      Effect.gen(function* () {
        const { call, release } = calls(server);
        const fibers = [yield* call("a"), yield* call("a"), yield* call("b")];
        expect(files.clientsWithPlaces()).toBe(2);
        release();
        for (const fiber of fibers) yield* Fiber.join(fiber);
        expect(files.clientsWithPlaces()).toBe(0);
      }),
    ));

  test("the share in bytes counts too", () =>
    run(
      ({ server }) =>
        Effect.gen(function* () {
          const small = [yield* sizedFor(server, "a", 10), yield* sizedFor(server, "a", 10)];
          const large = yield* sizedFor(server, "b", 150);
          yield* sizedFor(server, "c", 100);
          // "b" holds more bytes than "a" has files to show for
          expect(yield* held(server, [...small, large])).toEqual([200, 200, 404]);
        }),
      { limits: { maxBytes: 150, totalBytes: 300 } },
    ));

  test("a file that is being sent counts for its client, but only the others go", () =>
    run(
      ({ server }) =>
        Effect.gen(function* () {
          const other = yield* sizedFor(server, "b", 100);
          const sent = yield* sizedFor(server, "a", 90);
          const idle = yield* sizedFor(server, "a", 20);
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* serve(server, sent);
              yield* sizedFor(server, "c", 100);
              // "a" holds 110 bytes with the sent one, "b" 100
              expect(yield* held(server, [other, sent, idle])).toEqual([200, 200, 404]);
            }),
          );
        }),
      { limits: { maxBytes: 100, totalBytes: 300 } },
    ));

  /** Calls whose makers wait until the test lets them go. */
  function calls(server: DownloadServer) {
    const release = gate();
    const write: FileWriter<never, never> = (add) => Effect.andThen(Effect.promise(() => release.opened), add("x").pipe(Effect.orDie));
    const call = (client: string) => Effect.forkChild(offer(server, write).pipe(as(client)), { startImmediately: true });
    return { call, release: release.open, write };
  }

  test("one client has two places, also when it is interrupted, and another still gets one", () =>
    run(({ server }) =>
      Effect.gen(function* () {
        const { call, release, write } = calls(server);
        const refused = (client: string) => refusal(offer(server, write).pipe(as(client)));
        const making = yield* call("a");
        const waiting = yield* call("a");
        expect((yield* refused("a"))[0]).toBe(BUSY);
        const other = yield* call("b");
        // one that waits leaves, then the one that makes: each place is free again
        yield* Fiber.interrupt(waiting);
        const again = yield* call("a");
        expect((yield* refused("a"))[0]).toBe(BUSY);
        yield* Fiber.interrupt(making);
        const third = yield* call("a");
        expect((yield* refused("a"))[0]).toBe(BUSY);
        release();
        for (const fiber of [other, again, third]) yield* Fiber.join(fiber);
        const after = [yield* call("a"), yield* call("a")];
        for (const fiber of after) yield* Fiber.join(fiber);
      }),
    ));

  test("all places are four, whoever has them", () =>
    run(({ server }) =>
      Effect.gen(function* () {
        const { call, release, write } = calls(server);
        const fibers = [yield* call("a"), yield* call("a"), yield* call("b"), yield* call("b")];
        expect((yield* refusal(offer(server, write).pipe(as("c"))))[0]).toBe(BUSY);
        release();
        for (const fiber of fibers) yield* Fiber.join(fiber);
      }),
    ));
});

describe("a file that is cut", () => {
  test("is cut 50 ms after it failed, and does not hold its file, its place or its log line for that", () =>
    run(({ folder, server, lines }) =>
      Effect.gen(function* () {
        const path = yield* linkTo(server, writing("abc"));
        for (let i = 1; i < DOWNLOAD.perCode; i++) expect((yield* download(server, path)).body).toBe("abc");
        folder.hooks.read = (_real, buffer) => Promise.resolve({ bytesRead: 0, buffer });
        yield* Effect.scoped(
          Effect.gen(function* () {
            let ended = false;
            const res = yield* serve(server, path);
            const body = yield* Effect.forkChild(Effect.tap(read(res), () => Effect.sync(() => void (ended = true))));
            // the last use: the failed transfer held the file alone
            yield* settled(() => folder.log.closes === 1 && lines.some((line) => line.includes('"result":"error"')));
            yield* TestClock.adjust(49);
            yield* turns(20);
            expect(ended).toBe(false);
            yield* TestClock.adjust(1);
            expect(yield* Fiber.join(body)).toBe("<cut>");
          }),
        );
      }),
    ));
});

describe("files that have stopped", () => {
  /** Files with a scope of their own, so that the test can stop them while their callers go on. */
  const stoppable = (folder: TestFolder) =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const files = yield* heldFiles({ dir: folder.dir, fs: folder.fs }).pipe(Scope.provide(scope));
      return { files, server: downloadServer(BASE, UPSTREAM, files), stop: Scope.close(scope, Exit.void) };
    });

  const interrupted = (exit: Exit.Exit<unknown, unknown>) => Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);

  test("a file opened after everything was closed is closed at once, unwritten, and gives no link", () =>
    run(({ folder }) =>
      Effect.gen(function* () {
        const { server, stop } = yield* stoppable(folder);
        const asked = gate();
        const release = gate();
        folder.hooks.mkdtemp = async (prefix) => {
          asked.open();
          await release.opened;
          return fsp.mkdtemp(prefix);
        };
        let written = 0;
        const write: FileWriter<never, never> = () => Effect.sync(() => void written++);
        const making = yield* Effect.forkDetach(offer(server, write), { startImmediately: true });
        const waiting = yield* Effect.forkDetach(offer(server, write), { startImmediately: true });
        yield* Effect.promise(() => asked.opened);
        yield* stop;
        release.open();
        expect(interrupted(yield* Fiber.await(making))).toBe(true);
        expect(interrupted(yield* Fiber.await(waiting))).toBe(true);
        expect(written).toBe(0);
        expect(folder.allClosed()).toBe(true);
      }),
    ));

  test.each([
    ["finishes", Effect.void],
    ["fails", Effect.fail("the source failed" as const)],
  ])("while it is written and the maker then %s: no link, and one close", (_name, end) =>
    run(({ folder }) =>
      Effect.gen(function* () {
        const { server, stop } = yield* stoppable(folder);
        const asked = gate();
        const release = gate();
        const write: FileWriter<"the source failed", never> = () =>
          Effect.suspend(() => {
            asked.open();
            return Effect.andThen(
              Effect.promise(() => release.opened),
              end,
            );
          });
        const making = yield* Effect.forkDetach(offer(server, write));
        yield* Effect.promise(() => asked.opened);
        yield* stop;
        release.open();
        expect(Exit.isFailure(yield* Fiber.await(making))).toBe(true);
        expect(folder.log.perHandle).toEqual([1]);
      }),
    ));

  test("a file asked for after the stop is busy, and none is opened", () =>
    run(({ folder }) =>
      Effect.gen(function* () {
        const { server, stop } = yield* stoppable(folder);
        yield* stop;
        expect((yield* refusal(offer(server, writing("abc"))))[0]).toBe(BUSY);
        expect(folder.log.opens).toBe(0);
      }),
    ));

  test("a stop while the maker runs: what it added is not written, and it is no warning", () =>
    run(({ folder, lines }) =>
      Effect.gen(function* () {
        const { server, stop } = yield* stoppable(folder);
        let writes = 0;
        folder.hooks.write = (real, ...args) => (writes++, real(...args));
        const asked = gate();
        const release = gate();
        const write: FileWriter<never, never> = (add) =>
          add("abc").pipe(
            Effect.orDie,
            Effect.andThen(Effect.sync(asked.open)),
            Effect.andThen(Effect.promise(() => release.opened)),
          );
        const making = yield* Effect.forkDetach(offer(server, write));
        yield* Effect.promise(() => asked.opened);
        yield* stop;
        release.open();
        expect(interrupted(yield* Fiber.await(making))).toBe(true);
        expect(writes).toBe(0);
        expect(warnings(lines)).toEqual([]);
      }),
    ));

  test("a stop during the last write gives no link", () =>
    run(({ folder }) =>
      Effect.gen(function* () {
        const { server, stop } = yield* stoppable(folder);
        const written = gate();
        const release = gate();
        folder.hooks.write = async (real, ...args) => {
          const result = await real(...args);
          written.open();
          await release.opened;
          return result;
        };
        const making = yield* Effect.forkDetach(offer(server, writing("abc")));
        yield* Effect.promise(() => written.opened);
        yield* stop;
        release.open();
        expect(interrupted(yield* Fiber.await(making))).toBe(true);
        expect(folder.log.perHandle).toEqual([1]);
      }),
    ));

  test("a request for a link whose file is closed takes no slot", () =>
    run(({ folder }) =>
      Effect.gen(function* () {
        const { server, stop } = yield* stoppable(folder);
        const path = yield* linkTo(server, writing("abc"));
        const document = yield* documentLink(server);
        yield* stop;
        // more than one client may have at once: none of them keeps a slot
        for (let i = 0; i < 4; i++) expect((yield* download(server, path)).status).toBe(500);
        expect(yield* download(server, document)).toEqual({ status: 200, body: "doc" });
      }),
    ));

  test("hold on a closed file is a defect", () =>
    run(({ files }) =>
      Effect.gen(function* () {
        const file = yield* files.make(writing("abc"), { client: "one", links: () => [], register: (f) => Effect.succeed(f) });
        files.hold(file);
        files.letGo(file);
        files.letGo(file);
        expect(() => files.hold(file)).toThrow("hold on a closed file");
      }),
    ));
});

describe("the folder", () => {
  test("is the temporary folder of the system", () => {
    expect(fileSettings({}).dir).toBe(tmpdir());
    expect(fileSettings({ dir: "/elsewhere" }).dir).toBe("/elsewhere");
  });
});

describe("no server for files", () => {
  test("offerFile dies in a tool without exportsTable, and nothing is made", () =>
    run(({ folder, server }) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(server.downloads.offerFile(FILE, writing("abc")));
        expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain("offerFile in a tool without exportsTable");
        expect(folder.log.opens).toBe(0);
        expect(folder.left()).toEqual([]);
        expect(server.downloads.mode).toBe("link");
      }),
    ));
});
