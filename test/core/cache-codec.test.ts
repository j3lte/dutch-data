import { describe, expect, test } from "bun:test";
import * as zlib from "node:zlib";
import { COMPRESS_FROM, decodeBody, encodeBody, writeCodec } from "../../src/core/cache/codec.ts";

/** A runtime without zstd in node:zlib (such as Bun 1.2.0) skips the cases that force it. */
const HAS_ZSTD = typeof zlib.zstdCompressSync === "function" && typeof zlib.zstdDecompressSync === "function";
const zstdTest = test.skipIf(!HAS_ZSTD);

/** JSON-ish text of exactly `bytes` UTF-8 bytes (ASCII only). */
function text(bytes: number): string {
  let s = "";
  for (let i = 0; s.length < bytes; i++) s += `{"id":${i},"naam":"Gemeente ${i % 97}","waarde":${i * 31 % 1000}},`;
  return s.slice(0, bytes);
}

describe("cache codec", () => {
  test.each([0, 4095, 4096, 5_000_000])("round trips %d bytes", (n) => {
    const t = text(n);
    const enc = encodeBody(t);
    expect(enc.rawBytes).toBe(n);
    expect(decodeBody(enc.data, enc.codec, enc.rawBytes)).toBe(t);
  });

  test("below COMPRESS_FROM stays a plain string with codec none", () => {
    const enc = encodeBody(text(COMPRESS_FROM - 1));
    expect(enc.codec).toBe("none");
    expect(typeof enc.data).toBe("string");
  });

  test("at COMPRESS_FROM is compressed with the write codec", () => {
    const enc = encodeBody(text(COMPRESS_FROM));
    expect(enc.codec).toBe(writeCodec());
    expect(enc.data).toBeInstanceOf(Uint8Array);
  });

  test("rawBytes is the UTF-8 length and multi-byte text round-trips", () => {
    const t = "é€😀".repeat(1500);
    const enc = encodeBody(t);
    expect(enc.rawBytes).toBe(new TextEncoder().encode(t).length);
    expect(enc.codec).not.toBe("none");
    expect(decodeBody(enc.data, enc.codec, enc.rawBytes)).toBe(t);
  });

  test("a truncated buffer is unreadable", () => {
    const enc = encodeBody(text(100_000));
    const cut = (enc.data as Uint8Array).slice(0, -100);
    expect(decodeBody(cut, enc.codec, enc.rawBytes)).toBeUndefined();
  });

  test("a flipped byte is unreadable", () => {
    const enc = encodeBody(text(100_000));
    const bad = (enc.data as Uint8Array).slice();
    bad[Math.floor(bad.length / 2)]! ^= 0xff;
    expect(decodeBody(bad, enc.codec, enc.rawBytes)).toBeUndefined();
  });

  test("a wrong rawBytes is unreadable", () => {
    const enc = encodeBody(text(10_000));
    expect(decodeBody(enc.data, enc.codec, enc.rawBytes + 1)).toBeUndefined();
  });

  for (const codec of ["zstd", "gzip"] as const) {
    (codec === "zstd" ? zstdTest : test)(`${codec} output longer than rawBytes is a miss, bounded by maxOutputLength`, () => {
      const enc = encodeBody("0".repeat(50_000_000), codec);
      expect((enc.data as Uint8Array).length).toBeLessThan(100_000);
      expect(decodeBody(enc.data, codec, 10)).toBeUndefined();
      expect(decodeBody(enc.data, codec, 0)).toBeUndefined();
      expect(decodeBody(enc.data, codec, enc.rawBytes)?.length).toBe(50_000_000);
    });
  }

  test("none decodes only a string of rawBytes length", () => {
    expect(decodeBody("abc", "none", 3)).toBe("abc");
    expect(decodeBody("abc", "none", 4)).toBeUndefined();
    expect(decodeBody(new Uint8Array(3), "none", 3)).toBeUndefined();
  });

  zstdTest("zstd without runtime support is unreadable, gzip still reads", () => {
    const t = text(10_000);
    const z = encodeBody(t, "zstd");
    expect(z.codec).toBe("zstd");
    expect(decodeBody(z.data, "zstd", z.rawBytes, false)).toBeUndefined();
    const g = encodeBody(t, "gzip");
    expect(g.codec).toBe("gzip");
    expect(decodeBody(g.data, "gzip", g.rawBytes, false)).toBe(t);
  });

  test("unknown codec is unreadable", () => {
    expect(decodeBody(new Uint8Array(10), "lz4" as never, 10)).toBeUndefined();
  });

  test("garbage never throws", () => {
    for (const c of ["zstd", "gzip"] as const) expect(decodeBody(new Uint8Array([1, 2, 3]), c, 3)).toBeUndefined();
  });

  test("a leading BOM survives, plain and compressed", () => {
    for (const n of [10, 5000]) {
      const t = `\uFEFF${"a".repeat(n)}`;
      const enc = encodeBody(t);
      expect(decodeBody(enc.data, enc.codec, enc.rawBytes)).toBe(t);
    }
  });
});
