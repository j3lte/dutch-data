/**
 * Read one entry of a ZIP archive held in memory: central directory, stored or deflate, sizes and CRC-32 checked.
 * The input is untrusted: every offset is bounds-checked, inflation is capped, and every failure is a ZipError.
 * No ZIP64, encryption or multi-disk archives.
 */
import { inflateRaw } from "node:zlib";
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

export class ZipError extends Data.TaggedError("ZipError")<{ message: string }> {}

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

function damaged(what: string): ZipError {
  return new ZipError({ message: `damaged ZIP file: ${what}` });
}

/** The end record closes the file, followed only by its comment: searched from the back. */
function findDirectory(view: DataView): Directory {
  const last = view.byteLength - END_SIZE;
  const first = Math.max(0, last - MAX_COMMENT);
  for (let at = last; at >= first; at--) {
    if (view.getUint32(at, true) !== END_SIG || view.getUint16(at + 20, true) !== last - at) continue;
    const count = view.getUint16(at + 10, true);
    const size = view.getUint32(at + 12, true);
    const start = view.getUint32(at + 16, true);
    if (count === ZIP64_16 || size === ZIP64_32 || start === ZIP64_32) throw new ZipError({ message: "ZIP64 archives are not supported" });
    if (start + size > at) throw damaged("the central directory runs past its end record");
    return { start, end: start + size, count };
  }
  throw new ZipError({ message: "not a ZIP file, or cut off: no end of central directory" });
}

/** The compressed bytes of the entry at central record `at`; the data lies before the central directory. */
function entryData(bytes: Uint8Array, view: DataView, at: number, limit: number): Uint8Array {
  const compSize = view.getUint32(at + 20, true);
  const local = view.getUint32(at + 42, true);
  if (local + LOCAL_SIZE > limit || view.getUint32(local, true) !== LOCAL_SIG) throw damaged("no local header where the directory points");
  const start = local + LOCAL_SIZE + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
  if (start + compSize > limit) throw damaged("entry data runs past the end");
  return bytes.subarray(start, start + compSize);
}

function checkEntry(view: DataView, at: number, name: string, maxBytes: number): void {
  if (view.getUint16(at + 8, true) & ENCRYPTED_FLAG) throw new ZipError({ message: `entry ${name} is encrypted` });
  const sizes = [view.getUint32(at + 20, true), view.getUint32(at + 24, true), view.getUint32(at + 42, true)];
  if (sizes.includes(ZIP64_32)) throw new ZipError({ message: `entry ${name} needs ZIP64, which is not supported` });
  const method = view.getUint16(at + 10, true);
  if (method !== STORED && method !== DEFLATE) throw new ZipError({ message: `entry ${name} uses unsupported compression method ${method}` });
  if (view.getUint32(at + 24, true) > maxBytes) throw new ZipError({ message: `entry ${name} is larger than ${maxBytes} bytes` });
}

function locate(bytes: Uint8Array, match: (name: string) => boolean, maxBytes: number): Found {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dir = findDirectory(view);
  // Names without the UTF-8 flag are read as UTF-8 too: macOS writes them so, and ASCII is the same either way.
  const decoder = new TextDecoder();
  let at = dir.start;
  for (let i = 0; i < dir.count; i++) {
    if (at + CENTRAL_SIZE > dir.end || view.getUint32(at, true) !== CENTRAL_SIG) throw damaged("bad central directory record");
    const nameEnd = at + CENTRAL_SIZE + view.getUint16(at + 28, true);
    const next = nameEnd + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    if (next > dir.end) throw damaged("bad central directory record");
    const name = decoder.decode(bytes.subarray(at + CENTRAL_SIZE, nameEnd));
    if (match(name)) {
      checkEntry(view, at, name, maxBytes);
      const data = entryData(bytes, view, at, dir.start);
      return { name, method: view.getUint16(at + 10, true), crc: view.getUint32(at + 16, true), size: view.getUint32(at + 24, true), data };
    }
    at = next;
  }
  throw new ZipError({ message: "no matching entry in the ZIP file" });
}

function inflateError(found: Found, error: NodeJS.ErrnoException): ZipError {
  if (error.code === "ERR_BUFFER_TOO_LARGE") return damaged(`entry ${found.name} inflates beyond its declared size`);
  return damaged(`entry ${found.name} does not inflate (${error.code ?? error.message})`);
}

/** Off the main thread; the declared size (already within the caller's cap) is also the output limit. */
function inflate(found: Found): Effect.Effect<Uint8Array, ZipError> {
  return Effect.callback<Uint8Array, ZipError>((resume) => {
    inflateRaw(found.data, { maxOutputLength: Math.max(found.size, 1) }, (error, out) => {
      resume(error ? Effect.fail(inflateError(found, error)) : Effect.succeed(new Uint8Array(out.buffer, out.byteOffset, out.byteLength)));
    });
  });
}

// A table rather than zlib.crc32: Bun 1.2 is supported and may not have it.
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ (bytes[i] as number)) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function verify(found: Found, bytes: Uint8Array): Effect.Effect<ZipEntry, ZipError> {
  if (bytes.length !== found.size) return Effect.fail(damaged(`entry ${found.name} is ${bytes.length} bytes, not its declared size ${found.size}`));
  if (crc32(bytes) !== found.crc) return Effect.fail(damaged(`entry ${found.name} fails its CRC-32 check`));
  return Effect.succeed({ name: found.name, bytes });
}

/**
 * The first entry whose name `match` accepts, unpacked, at most `maxBytes`. No match is a failure too.
 * A stored entry is a view into `bytes`, not a copy.
 */
export const readZipEntry = Effect.fn("core.zip.readZipEntry")(function* (
  bytes: Uint8Array,
  match: (name: string) => boolean,
  opts: { maxBytes: number },
): Effect.fn.Return<ZipEntry, ZipError> {
  const found = yield* Effect.try({
    try: () => locate(bytes, match, opts.maxBytes),
    catch: (e) => (e instanceof ZipError ? e : damaged(String(e))),
  });
  const data = found.method === STORED ? found.data : yield* inflate(found);
  return yield* verify(found, data);
});
