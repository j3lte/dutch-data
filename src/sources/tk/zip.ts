/**
 * Minimal ZIP reader: find one entry through the central directory and inflate it (stored or deflate), in memory.
 * Enough for word/document.xml in a DOCX; no ZIP64, encryption or multi-disk archives (Kamer DOCX files are small).
 * The input is untrusted: every offset is bounds-checked and inflation is capped (a zip bomb stops at MAX_ENTRY_BYTES
 * whatever its header claims). Every failure is a ZipError.
 */
import { inflateRawSync } from "node:zlib";

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;
/** EOCD is 22 bytes plus a comment of at most 65 535 bytes. */
const EOCD_MAX_SCAN = 22 + 0xffff;
/** word/document.xml of a long Kamer report is a few MB; anything this large is not a document to read here. */
export const MAX_ENTRY_BYTES = 32 * 1024 * 1024;

export class ZipError extends Error {
  override name = "ZipError";
}

function findEocd(view: DataView): number {
  const min = Math.max(0, view.byteLength - EOCD_MAX_SCAN);
  for (let i = view.byteLength - 22; i >= min; i--) if (view.getUint32(i, true) === EOCD_SIG) return i;
  throw new ZipError("not a zip file (no end of central directory)");
}

function inflate(data: Uint8Array): Uint8Array {
  try {
    return new Uint8Array(inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES }));
  } catch (err) {
    // RangeError (ERR_BUFFER_TOO_LARGE) past the cap, zlib errors on corrupt data
    const code = (err as NodeJS.ErrnoException).code;
    if (err instanceof RangeError || code === "ERR_BUFFER_TOO_LARGE") throw new ZipError(`zip entry inflates to more than ${MAX_ENTRY_BYTES / 1048576} MB`);
    throw new ZipError(`corrupt zip entry data (${code ?? (err as Error).message})`);
  }
}

/** The uncompressed bytes of entry `name`, or undefined when the archive has no such entry. */
export function readZipEntry(buf: Uint8Array, name: string): Uint8Array | undefined {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (view.byteLength < 22) throw new ZipError("not a zip file (too short)");
  const eocd = findEocd(view);
  const entries = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  for (let i = 0; i < entries; i++) {
    if (p + 46 > view.byteLength || view.getUint32(p, true) !== CEN_SIG) throw new ZipError("corrupt central directory");
    const method = view.getUint16(p + 10, true);
    // sizes from the central directory: the local header may defer them to a data descriptor (bit 3)
    const compSize = view.getUint32(p + 20, true);
    const size = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localOffset = view.getUint32(p + 42, true);
    if (p + 46 + nameLen > view.byteLength) throw new ZipError("corrupt central directory");
    const entryName = decoder.decode(buf.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (entryName !== name) continue;
    if (size > MAX_ENTRY_BYTES) throw new ZipError(`zip entry ${name} is too large (${Math.round(size / 1048576)} MB)`);
    if (localOffset + 30 > view.byteLength || view.getUint32(localOffset, true) !== LOC_SIG) throw new ZipError("corrupt local header");
    const start = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
    if (start + compSize > view.byteLength) throw new ZipError("corrupt zip entry (data runs past the end of the file)");
    const data = buf.subarray(start, start + compSize);
    if (method === 0) return data;
    if (method === 8) return inflate(data);
    throw new ZipError(`unsupported zip compression method ${method}`);
  }
  return undefined;
}
