import * as zlib from "node:zlib";

/** How a stored body is encoded. `none` = the text itself, `zstd` / `gzip` = compressed UTF-8 bytes. */
export type Codec = "none" | "zstd" | "gzip";

/** Bodies below this many UTF-8 bytes stay plain text: compressing 4-16 KB saves little and costs a copy on read. */
export const COMPRESS_FROM = 4096;

const LEVEL = 3;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** A runtime without zstd in `node:zlib` (such as Bun 1.2.0) exists; Node >= 24 and newer Bun have it. Detected by feature, never by runtime name. */
function zstdAvailable(): boolean {
  return typeof zlib.zstdCompressSync === "function" && typeof zlib.zstdDecompressSync === "function";
}

export function writeCodec(): Codec {
  return zstdAvailable() ? "zstd" : "gzip";
}

function compress(bytes: Uint8Array, codec: "zstd" | "gzip"): Uint8Array {
  if (codec === "gzip") return zlib.gzipSync(bytes, { level: LEVEL });
  // Frame checksum on: a flipped byte is an error, not wrong text.
  return zlib.zstdCompressSync(bytes, {
    params: { [zlib.constants.ZSTD_c_compressionLevel]: LEVEL, [zlib.constants.ZSTD_c_checksumFlag]: 1 },
  });
}

/**
 * `rawBytes` is the UTF-8 length of `text`; keep it next to the body so `decodeBody` can reject a cut-short result.
 * `codec` is for tests; callers leave it out and get `writeCodec()`.
 */
export function encodeBody(
  text: string,
  codec: Codec = writeCodec(),
): { data: Uint8Array | string; codec: Codec; rawBytes: number } {
  const bytes = encoder.encode(text);
  if (bytes.length < COMPRESS_FROM || codec === "none") return { data: text, codec: "none", rawBytes: bytes.length };
  return { data: compress(bytes, codec), codec, rawBytes: bytes.length };
}

/**
 * `rawBytes` bounds the output (`maxOutputLength`: Bun and Node both throw ERR_BUFFER_TOO_LARGE past it), so a
 * corrupt row cannot allocate without limit; `decodeBody` turns that throw into a miss.
 */
function inflate(
  data: Uint8Array | string,
  codec: Codec,
  hasZstd: boolean,
  rawBytes: number,
): Uint8Array | string | undefined {
  if (codec === "none") return typeof data === "string" ? data : undefined;
  if (typeof data === "string") return undefined;
  const maxOutputLength = Math.max(1, rawBytes);
  if (codec === "gzip") return zlib.gunzipSync(data, { maxOutputLength });
  if (codec === "zstd" && hasZstd) return zlib.zstdDecompressSync(data, { maxOutputLength });
  return undefined;
}

/**
 * The text, or undefined when this runtime cannot read it: unknown codec, decode error, bad UTF-8, or a length
 * other than `rawBytes` (Bun's zstd returns partial output for a truncated frame without an error). Never throws.
 * `hasZstd` is for tests.
 */
export function decodeBody(
  data: Uint8Array | string,
  codec: Codec,
  rawBytes: number,
  hasZstd: boolean = zstdAvailable(),
): string | undefined {
  try {
    const out = inflate(data, codec, hasZstd, rawBytes);
    if (out === undefined) return undefined;
    if (typeof out === "string") return Buffer.byteLength(out, "utf8") === rawBytes ? out : undefined;
    return out.length === rawBytes ? decoder.decode(out) : undefined;
  } catch {
    return undefined;
  }
}
