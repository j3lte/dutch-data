/**
 * Read one entry of a ZIP archive held in memory: central directory, stored or deflate, sizes and CRC-32 checked.
 * The input is untrusted: every offset is bounds-checked, inflation is capped, and every failure is a ZipError.
 * An entry can be taken whole (readZipEntry) or in chunks (streamZipEntry), so a large one is never held unpacked.
 * No ZIP64, encryption or multi-disk archives.
 */
import { Buffer } from "node:buffer";
import { createInflateRaw } from "node:zlib";
import { Data, Effect } from "effect";

const END_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const END_SIZE = 22;
const MAX_COMMENT = 0xffff;
const CENTRAL_SIZE = 46;
const LOCAL_SIZE = 30;
const STORED = 0;
const DEFLATE = 8;
const ENCRYPTED_FLAG = 1;
const ZIP64_16 = 0xffff;
const ZIP64_32 = 0xffffffff;
const CHUNK = 64 * 1024;

/** `not-found`: the archive is fine but no entry matched. */
export class ZipError extends Data.TaggedError("ZipError")<{ message: string; reason: "not-found" | "invalid" }> {}

export interface ZipEntry {
  name: string;
  bytes: Uint8Array;
}

interface Found {
  name: string;
  method: number;
  crc: number;
  size: number;
  data: Uint8Array;
}

interface Directory {
  start: number;
  end: number;
  count: number;
}

function invalid(message: string): ZipError {
  return new ZipError({ message, reason: "invalid" });
}

function badData(what: string): ZipError {
  return invalid(`corrupt zip entry data (${what})`);
}

function megabytes(bytes: number): string {
  return `${Math.round(bytes / 1048576)} MB`;
}

/**
 * The end record, searched from the back. `exact`: its comment length closes the file, so a signature inside a comment
 * is passed over. Without it, bytes after the archive are tolerated.
 */
function findEnd(view: DataView, exact: boolean): number | undefined {
  const last = view.byteLength - END_SIZE;
  const first = Math.max(0, last - MAX_COMMENT);
  for (let at = last; at >= first; at--) {
    if (view.getUint32(at, true) !== END_SIG) continue;
    const spare = last - at - view.getUint16(at + 20, true);
    if (spare === 0 || (!exact && spare > 0)) return at;
  }
  return undefined;
}

function findDirectory(view: DataView): Directory {
  const at = findEnd(view, true) ?? findEnd(view, false);
  if (at === undefined) throw invalid("not a zip file (no end of central directory)");
  const count = view.getUint16(at + 10, true);
  const size = view.getUint32(at + 12, true);
  const start = view.getUint32(at + 16, true);
  if (count === ZIP64_16 || size === ZIP64_32 || start === ZIP64_32) throw invalid("ZIP64 archives are not supported");
  if (start + size > at) throw invalid("corrupt central directory");
  return { start, end: start + size, count };
}

/** The compressed bytes of the entry at central record `at`; the data lies before the central directory. */
function entryData(bytes: Uint8Array, view: DataView, at: number, limit: number): Uint8Array {
  const compSize = view.getUint32(at + 20, true);
  const local = view.getUint32(at + 42, true);
  if (local + LOCAL_SIZE > limit || view.getUint32(local, true) !== LOCAL_SIG) throw invalid("corrupt local header");
  const start = local + LOCAL_SIZE + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
  if (start + compSize > limit) throw invalid("corrupt zip entry (data runs past the end of the file)");
  return bytes.subarray(start, start + compSize);
}

function checkEntry(view: DataView, at: number, name: string, maxBytes: number): void {
  if (view.getUint16(at + 8, true) & ENCRYPTED_FLAG) throw invalid(`zip entry ${name} is encrypted`);
  const sizes = [view.getUint32(at + 20, true), view.getUint32(at + 24, true), view.getUint32(at + 42, true)];
  if (sizes.includes(ZIP64_32)) throw invalid(`zip entry ${name} needs ZIP64, which is not supported`);
  const method = view.getUint16(at + 10, true);
  if (method !== STORED && method !== DEFLATE) throw invalid(`unsupported zip compression method ${method}`);
  const size = view.getUint32(at + 24, true);
  if (size > maxBytes) throw invalid(`zip entry ${name} is too large (${megabytes(size)})`);
}

function locate(bytes: Uint8Array, match: (name: string) => boolean, maxBytes: number): Found {
  if (bytes.byteLength < END_SIZE) throw invalid("not a zip file (too short)");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dir = findDirectory(view);
  // Names without the UTF-8 flag are read as UTF-8 too: macOS writes them so, and ASCII is the same either way.
  const decoder = new TextDecoder();
  let at = dir.start;
  for (let i = 0; i < dir.count; i++) {
    if (at + CENTRAL_SIZE > dir.end || view.getUint32(at, true) !== CENTRAL_SIG) throw invalid("corrupt central directory");
    const nameEnd = at + CENTRAL_SIZE + view.getUint16(at + 28, true);
    const next = nameEnd + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    if (next > dir.end) throw invalid("corrupt central directory");
    const name = decoder.decode(bytes.subarray(at + CENTRAL_SIZE, nameEnd));
    if (match(name)) {
      checkEntry(view, at, name, maxBytes);
      const data = entryData(bytes, view, at, dir.start);
      return { name, method: view.getUint16(at + 10, true), crc: view.getUint32(at + 16, true), size: view.getUint32(at + 24, true), data };
    }
    at = next;
  }
  throw new ZipError({ message: "no matching entry in the ZIP file", reason: "not-found" });
}

// A table rather than zlib.crc32: Bun 1.2 is supported and may not have it.
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

/** Feeds `chunk` into a running CRC-32 (start and final XOR with all ones). */
function crcUpdate(crc: number, chunk: Uint8Array): number {
  for (let i = 0; i < chunk.length; i++) crc = CRC_TABLE[(crc ^ (chunk[i] as number)) & 0xff]! ^ (crc >>> 8);
  return crc;
}

/** The unpacked bytes of an entry, chunk by chunk, off the main thread for deflate. */
async function* unpack(found: Found): AsyncGenerator<Uint8Array> {
  if (found.method === STORED) {
    yield found.data;
    return;
  }
  const inflate = createInflateRaw({ chunkSize: CHUNK });
  inflate.end(found.data);
  try {
    yield* inflate as AsyncIterable<Uint8Array>;
  } catch (error) {
    const e = error as NodeJS.ErrnoException;
    throw badData(e.code ?? e.message);
  } finally {
    inflate.destroy();
  }
}

/** Hands every chunk to `sink`, stopping at the cap whatever the header says; then checks size and CRC-32. */
async function pump(found: Found, maxBytes: number, sink: (chunk: Uint8Array) => void, signal: AbortSignal): Promise<void> {
  let size = 0;
  let crc = 0xffffffff;
  for await (const chunk of unpack(found)) {
    signal.throwIfAborted();
    size += chunk.length;
    if (size > maxBytes) throw invalid(`zip entry inflates to more than ${megabytes(maxBytes)}`);
    crc = crcUpdate(crc, chunk);
    sink(chunk);
  }
  if (size !== found.size) throw badData(`${size} bytes, not the declared size ${found.size}`);
  if ((crc ^ 0xffffffff) >>> 0 !== found.crc) throw badData("CRC-32 does not match");
}

function find(bytes: Uint8Array, match: (name: string) => boolean, maxBytes: number): Effect.Effect<Found, ZipError> {
  return Effect.try({
    try: () => locate(bytes, match, maxBytes),
    catch: (e) => (e instanceof ZipError ? e : invalid(`unreadable zip file (${String(e)})`)),
  });
}

/**
 * The first entry whose name `match` accepts, unpacked into `sink` chunk by chunk, at most `maxBytes`; gives its name.
 * No match is a failure too. Size and CRC-32 are known only at the end: keep nothing from a failed run. What `sink`
 * throws goes through `sinkError`.
 */
export const streamZipEntry = Effect.fn("core.zip.streamZipEntry")(function* <E>(
  bytes: Uint8Array,
  match: (name: string) => boolean,
  opts: { maxBytes: number; sink: (chunk: Uint8Array) => void; sinkError: (thrown: unknown) => E },
): Effect.fn.Return<string, ZipError | E> {
  const found = yield* find(bytes, match, opts.maxBytes);
  yield* Effect.tryPromise({
    try: (signal) => pump(found, opts.maxBytes, opts.sink, signal),
    catch: (e) => (e instanceof ZipError ? e : opts.sinkError(e)),
  });
  return found.name;
});

/** As streamZipEntry, but the whole entry at once. */
export const readZipEntry = Effect.fn("core.zip.readZipEntry")(function* (
  bytes: Uint8Array,
  match: (name: string) => boolean,
  opts: { maxBytes: number },
): Effect.fn.Return<ZipEntry, ZipError> {
  const chunks: Uint8Array[] = [];
  const name = yield* streamZipEntry(bytes, match, {
    maxBytes: opts.maxBytes,
    sink: (chunk) => void chunks.push(chunk),
    sinkError: (e) => invalid(`unreadable zip entry (${String(e)})`),
  });
  return { name, bytes: Buffer.concat(chunks) };
});
