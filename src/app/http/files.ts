/**
 * The files behind the links of a table that a tool writes itself: files without a name. A file is opened in a new
 * folder of `os.tmpdir()`, and its name and that folder are removed at once. What is left is the open file, which the
 * operating system frees when it is closed, also after a crash, a kill or a power cut: nothing to clean at a start,
 * no name to guess, no deletion outside the folder just made.
 *
 * Every file is held open by its `FileHandle`, never by a descriptor number: a number is given to another file at
 * once, while a late read on a closed handle is an error. It is closed by its last holder, exactly once, and at the
 * latest at the end of the app's scope. One file is made at a time.
 */
import { randomBytes } from "node:crypto";
import * as nodeFs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Clock, Effect, FiberSet, Semaphore, Stream, type Fiber, type Scope } from "effect";
import { FILE_BYTES, type FileWriter, type TooLargeHint } from "../../core/downloads.ts";
import { currentDeadline, MARGIN_MS } from "../../core/deadline.ts";
import { ToolInputError } from "../../core/errors.ts";

const MB = 1024 * 1024;

export interface FileLimits {
  /** One file. */
  maxBytes: number;
  /** All files that are open, the one being written as `maxBytes`. */
  totalBytes: number;
  maxFiles: number;
  /** Calls that wait while one file is made. */
  waiting: number;
  /** Of the file being made and the ones waiting, how many one client may have. */
  perClient: number;
  /** What must stay free on the disk after a file of `maxBytes`. */
  keepFree: number;
  /** In place of `totalBytes` where the temporary folder is in memory. */
  totalInMemory: number;
}

/**
 * A row of one measure with its codes and names is about 38 bytes (table 03759ned), so one file of `FILE_BYTES` holds
 * about 330,000 of them: this limit stops a file of one measure before the limit on its values does, and not a file of
 * two measures or more. In 128 MB the eight transfers at once and the file being written always fit. `keepFree` is twice
 * that, so that files alone never leave a machine without room for the cache, the logs or the system.
 */
export const FILES: FileLimits = { maxBytes: FILE_BYTES, totalBytes: 128 * MB, maxFiles: 32, waiting: 3, perClient: 2, keepFree: 256 * MB, totalInMemory: 32 * MB };

/** The longest that a call waits for its turn to make a file: writing it takes of the same time of the call. */
const WAIT_MS = 60_000;

/** What is written, and read back, in one call. */
const CHUNK = 64 * 1024;

// `statfs().type` of tmpfs and ramfs, as Linux gives it
const IN_MEMORY = new Set([0x01021994, 0x858458f6]);

/** What is used of a `FileHandle`, each call with its own position. */
export interface Handle {
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number; buffer: Uint8Array }>;
  write(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesWritten: number; buffer: Uint8Array }>;
  close(): Promise<void>;
}

/** The file functions, so that a test can count and break them. */
export interface FileOps {
  mkdtemp(prefix: string): Promise<string>;
  open(path: string, flags: string, mode: number): Promise<Handle>;
  unlink(path: string): Promise<void>;
  rmdir(path: string): Promise<void>;
  statfs(path: string): Promise<{ type: number; bsize: number; frsize?: number; blocks: number; bavail: number }>;
}

const NODE_FS: FileOps = { mkdtemp: (p) => nodeFs.mkdtemp(p), open: nodeFs.open, unlink: nodeFs.unlink, rmdir: nodeFs.rmdir, statfs: nodeFs.statfs };

export interface HeldFilesOptions {
  dir?: string;
  limits?: Partial<FileLimits>;
  fs?: FileOps;
}

export interface HeldFile {
  /** The size of the file; `maxBytes` while it is written. */
  readonly bytes: number;
}

interface OpenFile extends HeldFile {
  bytes: number;
  /** Who asked for it. */
  readonly client: string;
  readonly handle: Handle;
  holders: number;
  closed: boolean;
}

/** A link to a held file: `drop` ends the link, which lets go of the file. */
export interface FileLink {
  readonly file: HeldFile;
  drop(): void;
}

/** What the store of the links does for a file that is made. */
export interface Shelf<A> {
  /** Who asks: each client has its own share of the places and of the room. */
  client: string;
  /** As in `Downloads.offerFile`. */
  tooLargeHint?: TooLargeHint | undefined;
  /** The links to files, the oldest first, so that some can go when room is needed. */
  links(): readonly FileLink[];
  /**
   * Keep the finished file: whoever runs this takes over its one holder and calls `letGo`. Runs in the same
   * uninterruptible step as the last write, so that no finished file is ever without an entry.
   */
  register(file: HeldFile): Effect.Effect<A>;
}

export interface HeldFiles {
  make<A, E, R>(write: FileWriter<E, R>, shelf: Shelf<A>): Effect.Effect<A, E | ToolInputError, R>;
  hold(file: HeldFile): void;
  letGo(file: HeldFile): void;
  /** The file in parts; fails when it gives fewer bytes than it has. */
  read(file: HeldFile): Stream.Stream<Uint8Array, unknown>;
  /** Run `task` after `ms`, unless the app stops first; gives what ends the timer. */
  later(ms: number, task: () => void): Effect.Effect<() => void>;
  /** The clients that hold a place now, to make a file or to wait for their turn. */
  clientsWithPlaces(): number;
}

interface State {
  dir: string;
  limits: FileLimits;
  fs: FileOps;
  turn: Semaphore.Semaphore;
  /** Calls that make a file or wait for their turn. */
  calls: number;
  /** The same per client; a client with none is not in it. */
  places: Map<string, number>;
  /** The open files: finished, being written and being sent. */
  files: Set<OpenFile>;
  stopped: boolean;
  /**
   * Start a fiber in the files' scope. It has the app's services and nothing of the call that starts it, so that a
   * request is not kept for as long as the fiber lives.
   */
  run: (effect: Effect.Effect<void>) => Fiber.Fiber<void>;
}

function busy(): ToolInputError {
  return new ToolInputError({ message: "The server is busy making other files.", hint: "Try again in a minute, or ask for less." });
}

function tooLarge(maxBytes: number, hint = "Ask for less."): ToolInputError {
  return new ToolInputError({ message: `the file is larger than ${maxBytes / MB} MB`, hint });
}

/** One warning with the code of the error only: its text names a path. */
function diskFailed(code: string): Effect.Effect<never, ToolInputError> {
  const error = new ToolInputError({ message: "This server cannot keep a file now.", hint: "Ask for less, so that the answer fits without a file, or try again later." });
  return Effect.logWarning("cannot keep a file").pipe(Effect.annotateLogs({ error: code }), Effect.andThen(Effect.fail(error)));
}

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "unknown";
}

/** A call of the file system; every failure is the one answer about the disk. */
function disk<A>(call: () => Promise<A>): Effect.Effect<A, ToolInputError> {
  return Effect.tryPromise({ try: call, catch: codeOf }).pipe(Effect.catch(diskFailed));
}

function ignored(): void {}

/** A new open file that has no name any more. What was made is removed when a step fails. */
async function openNameless(ops: FileOps, parent: string): Promise<Handle> {
  const dir = await ops.mkdtemp(join(parent, "dutch-data-"));
  const path = join(dir, randomBytes(16).toString("hex"));
  let handle: Handle | undefined;
  let named = false;
  try {
    // `wx` refuses a path that exists, a symlink too
    handle = await ops.open(path, "wx+", 0o600);
    named = true;
    await ops.unlink(path);
    named = false;
    await ops.rmdir(dir);
    return handle;
  } catch (error) {
    await handle?.close().catch(ignored);
    if (named) await ops.unlink(path).catch(ignored);
    await ops.rmdir(dir).catch(ignored);
    throw error;
  }
}

/** Marks the file closed and gives its close, once; no-op for a file that is closed already. */
function shut(state: State, file: OpenFile): Effect.Effect<void> {
  if (file.closed) return Effect.void;
  file.closed = true;
  state.files.delete(file);
  return Effect.uninterruptible(Effect.promise(() => file.handle.close().catch(ignored)));
}

function hold(file: OpenFile): void {
  if (file.closed) throw new Error("hold on a closed file (a bug)");
  file.holders++;
}

/** Synchronous, as the callers in the store are: only the close itself runs in a fiber. */
function letGo(state: State, file: OpenFile): void {
  if (file.closed) return;
  if (--file.holders === 0) state.run(shut(state, file));
}

function heldBytes(state: State): number {
  let sum = 0;
  // at most `maxFiles` files
  for (const file of state.files) sum += file.bytes;
  return sum;
}

/** What each client holds, as the larger of its share of the number of files and of the bytes. */
function shares(state: State, total: number): Map<string, number> {
  const held = new Map<string, { count: number; bytes: number }>();
  for (const file of state.files) {
    const of = held.get(file.client) ?? { count: 0, bytes: 0 };
    held.set(file.client, { count: of.count + 1, bytes: of.bytes + file.bytes });
  }
  return new Map([...held].map(([client, h]) => [client, Math.max(h.count / state.limits.maxFiles, h.bytes / total)]));
}

/** The oldest of the links of the client with the largest share; `idle` is oldest first. */
function nextToGo(state: State, total: number, idle: readonly FileLink[]): number {
  const share = shares(state, total);
  const of = (link: FileLink | undefined) => share.get((link?.file as OpenFile).client) as number;
  let at = 0;
  for (let i = 1; i < idle.length; i++) {
    if (of(idle[i]) > of(idle[at])) at = i;
  }
  return at;
}

/**
 * Room for one more file of `maxBytes` under `total`. Only a file that its link alone holds is freed when the link
 * goes; a file that is being sent keeps its link. None goes when all of those are not enough. Else the client with the
 * largest share loses its oldest, until there is room: who makes many files loses its own.
 */
function makeRoom(state: State, total: number, links: () => readonly FileLink[]): boolean {
  const { maxBytes, maxFiles } = state.limits;
  const fits = (bytes: number, count: number) => bytes + maxBytes <= total && count < maxFiles;
  if (fits(heldBytes(state), state.files.size)) return true;
  const idle = links().filter((link) => (link.file as OpenFile).holders === 1);
  const freed = idle.reduce((sum, link) => sum + link.file.bytes, 0);
  if (!fits(heldBytes(state) - freed, state.files.size - idle.length)) return false;
  // at most `maxFiles` (32) files and links: adding them all up again for each one that goes stays small
  while (idle.length > 0 && !fits(heldBytes(state), state.files.size)) {
    for (const link of idle.splice(nextToGo(state, total, idle), 1)) link.drop();
  }
  return true;
}

/** Refuse a full disk, then make room among the held files. */
const room = Effect.fn("app.files.room")(function* (state: State, links: () => readonly FileLink[]): Effect.fn.Return<void, ToolInputError> {
  const { limits } = state;
  const stat = yield* disk(() => state.fs.statfs(state.dir));
  // a file system that reports no blocks is unknown and passes
  // `bavail` counts fragments, where the platform gives their size
  if (stat.blocks > 0 && stat.bavail * (stat.frsize || stat.bsize) - limits.maxBytes < limits.keepFree) return yield* diskFailed("ENOSPC");
  const total = IN_MEMORY.has(stat.type >>> 0) ? limits.totalInMemory : limits.totalBytes;
  if (!makeRoom(state, total, links)) return yield* Effect.fail(busy());
});

const open = Effect.fn("app.files.open")(function* (state: State, client: string): Effect.fn.Return<OpenFile, ToolInputError> {
  const handle = yield* disk(() => openNameless(state.fs, state.dir));
  const file: OpenFile = { handle, client, bytes: state.limits.maxBytes, holders: 1, closed: false };
  // the app stopped while this file was opened, so nothing else will close it
  if (state.stopped) return yield* Effect.andThen(shut(state, file), Effect.interrupt);
  state.files.add(file);
  return file;
});

async function writeAll(handle: Handle, data: Uint8Array, at: number): Promise<void> {
  let done = 0;
  while (done < data.length) {
    const { bytesWritten } = await handle.write(data, done, data.length - done, at + done);
    // a write that takes nothing would be repeated for ever
    if (bytesWritten === 0) throw Object.assign(new Error("nothing written"), { code: "ENOSPC" });
    done += bytesWritten;
  }
}

/** Collects what is added to parts of `CHUNK` and writes them; after a failure nothing more is taken. */
function writer(handle: Handle, maxBytes: number, hint: Shelf<unknown>["tooLargeHint"]) {
  let pending: Uint8Array[] = [];
  let waiting = 0;
  let total = 0;
  let written = 0;
  let failure: ToolInputError | undefined;

  const flush: Effect.Effect<void, ToolInputError> = Effect.suspend(() => {
    if (waiting === 0) return Effect.void;
    const data = Buffer.concat(pending, waiting);
    const at = written;
    written += waiting;
    pending = [];
    waiting = 0;
    return Effect.uninterruptible(disk(() => writeAll(handle, data, at))).pipe(Effect.tapError((error) => Effect.sync(() => void (failure = error))));
  });

  function add(text: string): Effect.Effect<void, ToolInputError> {
    return Effect.suspend(() => {
      if (failure) return Effect.fail(failure);
      const part = Buffer.from(text);
      total += part.length;
      if (total > maxBytes) return Effect.fail((failure = tooLarge(maxBytes, hint?.(total))));
      pending.push(part);
      waiting += part.length;
      return waiting >= CHUNK ? flush : Effect.void;
    });
  }

  /** The last write; fails too when the maker swallowed an earlier failure: such a file is not whole. */
  const finish: Effect.Effect<number, ToolInputError> = Effect.suspend(() => (failure ? Effect.fail(failure) : Effect.as(flush, total)));

  return { add, finish };
}

/** One file, from its opening to its entry in the store; anything that goes wrong closes it. */
const making = Effect.fn("app.files.making")(function* <A, E, R>(state: State, write: FileWriter<E, R>, shelf: Shelf<A>): Effect.fn.Return<A, E | ToolInputError, R> {
  yield* room(state, () => shelf.links());
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.flatMap(open(state, shelf.client), (file) => {
      const out = writer(file.handle, state.limits.maxBytes, shelf.tooLargeHint);
      // only the maker can be interrupted: what follows it is one step with the entry
      return restore(Effect.suspend(() => write(out.add))).pipe(
        // stopped meanwhile: the file is closed, and gets no last write and no entry
        Effect.andThen(Effect.suspend(() => (state.stopped ? Effect.interrupt : out.finish))),
        Effect.flatMap((bytes) => {
          if (state.stopped) return Effect.interrupt;
          file.bytes = bytes;
          return shelf.register(file);
        }),
        Effect.onError(() => shut(state, file)),
      );
    }),
  );
});

/** A place among the one that makes and the ones that wait; one client gets only its share of them. */
function enter(state: State, client: string): Effect.Effect<void, ToolInputError> {
  return Effect.suspend(() => {
    const own = state.places.get(client) ?? 0;
    if (state.stopped || state.calls > state.limits.waiting || own >= state.limits.perClient) return Effect.fail(busy());
    state.calls++;
    state.places.set(client, own + 1);
    return Effect.void;
  });
}

function leave(state: State, client: string): void {
  state.calls--;
  const left = (state.places.get(client) ?? 1) - 1;
  if (left > 0) state.places.set(client, left);
  else state.places.delete(client);
}

/** Takes the turn to make a file, given back when the current scope closes; waits at most WAIT_MS and not past the deadline. */
const takeFileTurn = Effect.fn("app.files.turn")(function* (state: State): Effect.fn.Return<void, ToolInputError, Scope.Scope> {
  const deadline = yield* currentDeadline();
  const left = deadline === undefined ? Infinity : deadline - MARGIN_MS - (yield* Clock.currentTimeMillis);
  yield* state.turn.takeScoped(1).pipe(Effect.timeoutOrElse({ duration: Math.max(0, Math.min(WAIT_MS, left)), orElse: () => Effect.fail(busy()) }));
});

const make = Effect.fn("app.files.make")(function* <A, E, R>(state: State, write: FileWriter<E, R>, shelf: Shelf<A>): Effect.fn.Return<A, E | ToolInputError, R> {
  return yield* Effect.acquireUseRelease(
    enter(state, shelf.client),
    () => Effect.scoped(Effect.andThen(takeFileTurn(state), making(state, write, shelf))),
    () => Effect.sync(() => leave(state, shelf.client)),
  );
});

async function readPart(handle: Handle, at: number, length: number): Promise<Uint8Array> {
  const { bytesRead, buffer } = await handle.read(Buffer.allocUnsafe(length), 0, length, at);
  if (bytesRead === 0) throw new Error("the file is shorter than it was written");
  return buffer.subarray(0, bytesRead);
}

/** Each read names its own position: the transfers of one file share its handle. */
function read(file: OpenFile): Stream.Stream<Uint8Array, unknown> {
  return Stream.unfold(0, (at) => {
    if (at >= file.bytes) return Effect.succeed(undefined);
    return Effect.map(
      Effect.tryPromise(() => readPart(file.handle, at, Math.min(CHUNK, file.bytes - at))),
      (part) => [part, at + part.length] as const,
    );
  });
}

const closeAll = Effect.fn("app.files.closeAll")(function* (state: State) {
  state.stopped = true;
  yield* Effect.forEach([...state.files], (file) => shut(state, file), { discard: true });
});

/** The folder, the limits and the file functions, each as given or as it is by default. */
export function fileSettings(o: HeldFilesOptions): { dir: string; limits: FileLimits; fs: FileOps } {
  return { dir: o.dir ?? tmpdir(), limits: { ...FILES, ...o.limits }, fs: o.fs ?? NODE_FS };
}

export const heldFiles = Effect.fn("app.files.held")(function* (o: HeldFilesOptions = {}): Effect.fn.Return<HeldFiles, never, Scope.Scope> {
  // before the finalizer below, which then runs first: what it does not close, a fiber of this set still does
  const run = yield* FiberSet.makeRuntime<never>();
  const state: State = {
    ...fileSettings(o),
    turn: Semaphore.makeUnsafe(1),
    calls: 0,
    places: new Map(),
    files: new Set(),
    stopped: false,
    run: (effect) => run(effect),
  };
  yield* Effect.addFinalizer(() => closeAll(state));
  return {
    make: (write, shelf) => make(state, write, shelf),
    // every `HeldFile` there is was made by `open`
    hold: (file) => hold(file as OpenFile),
    letGo: (file) => letGo(state, file as OpenFile),
    read: (file) => read(file as OpenFile),
    clientsWithPlaces: () => state.places.size,
    // a fiber of `run` can be interrupted: the end of the scope does not wait for the sleep
    later: (ms, task) =>
      Effect.sync(() => {
        const timer = state.run(Effect.sleep(ms).pipe(Effect.andThen(Effect.sync(task))));
        return () => timer.interruptUnsafe();
      }),
  };
});
