/** ZIP entry reader (src/lib/zip.ts), on archives built here. */
import { describe, expect, test } from "bun:test";
import { crc32, deflateRawSync } from "node:zlib";
import { Cause, Effect, Exit } from "effect";
import { readZipEntry, streamZipEntry, ZipError } from "../../src/lib/zip.ts";

interface Spec {
  name: string;
  text: string;
  method?: number;
  flags?: number;
  /** Header values that differ from the real ones. */
  size?: number;
  compSize?: number;
  crc?: number;
}

function u16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
}

function zipOf(specs: Spec[], comment = ""): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const s of specs) {
    const raw = Buffer.from(s.text);
    const method = s.method ?? 8;
    const data = method === 8 ? deflateRawSync(raw) : raw;
    const name = Buffer.from(s.name);
    const common = [u16(20), u16(s.flags ?? 0x800), u16(method), u32(0), u32(s.crc ?? crc32(raw)), u32(s.compSize ?? data.length), u32(s.size ?? raw.length), u16(name.length)];
    const local = Buffer.concat([u32(0x04034b50), ...common, u16(0), name, data]);
    central.push(Buffer.concat([u32(0x02014b50), u16(20), ...common, u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset), name]));
    locals.push(local);
    offset += local.length;
  }
  const cd = Buffer.concat(central);
  const note = Buffer.from(comment);
  const end = [u32(0x06054b50), u16(0), u16(0), u16(specs.length), u16(specs.length), u32(cd.length), u32(offset), u16(note.length), note];
  return Buffer.concat([...locals, cd, ...end]);
}

const CSV = "a;b\n1;2\n".repeat(500);
const isCsv = (name: string) => name.endsWith(".csv");

function read(bytes: Uint8Array, match = isCsv, maxBytes = 1_000_000) {
  return Effect.runPromise(readZipEntry(bytes, match, { maxBytes }));
}

async function failure(bytes: Uint8Array, maxBytes = 1_000_000, match = isCsv): Promise<string> {
  const exit = await Effect.runPromiseExit(readZipEntry(bytes, match, { maxBytes }));
  if (!Exit.isFailure(exit)) throw new Error("expected a failure");
  // a defect would be a bug: only the typed failure counts
  const reason = exit.cause.reasons[0];
  expect(reason !== undefined && Cause.isFailReason(reason)).toBe(true);
  const error = Cause.squash(exit.cause);
  expect(error).toBeInstanceOf(ZipError);
  return (error as ZipError).message;
}

describe("readZipEntry", () => {
  test.each([
    ["stored", 0],
    ["deflate", 8],
  ])("reads a %s entry, the first that matches", async (_label, method) => {
    const zip = zipOf([
      { name: "README.txt", text: "no" },
      { name: "a.csv", text: CSV, method },
      { name: "b.csv", text: "other" },
    ]);
    const entry = await read(zip);
    expect(entry.name).toBe("a.csv");
    expect(Buffer.from(entry.bytes).toString()).toBe(CSV);
  });

  test("works on a view into a larger buffer", async () => {
    const zip = zipOf([{ name: "a.csv", text: CSV }]);
    const padded = Buffer.concat([Buffer.alloc(7, 1), zip, Buffer.alloc(3, 1)]);
    const entry = await read(padded.subarray(7, 7 + zip.length));
    expect(entry.bytes.length).toBe(CSV.length);
  });

  test("reads an empty entry", async () => {
    expect((await read(zipOf([{ name: "a.csv", text: "" }]))).bytes.length).toBe(0);
  });

  test("allows an archive comment", async () => {
    const entry = await read(zipOf([{ name: "a.csv", text: CSV }], "PK\u0005\u0006 a comment ".repeat(20)));
    expect(entry.name).toBe("a.csv");
  });

  test("decodes a non-ASCII name", async () => {
    const entry = await read(zipOf([{ name: "Fryslân/uitslag_Súdwest.csv", text: "x" }]));
    expect(entry.name).toBe("Fryslân/uitslag_Súdwest.csv");
  });

  test("fails when nothing matches, and says so in the reason", async () => {
    const error = await Effect.runPromise(Effect.flip(readZipEntry(zipOf([{ name: "a.txt", text: "x" }]), isCsv, { maxBytes: 10 })));
    expect([error.reason, error.message]).toEqual(["not-found", "no matching entry in the ZIP file"]);
  });

  test("streams a large entry in chunks that add up to it", async () => {
    const text = "Súdwest;€;1\n".repeat(40_000);
    const chunks: Uint8Array[] = [];
    const sink = (chunk: Uint8Array) => void chunks.push(chunk);
    const name = await Effect.runPromise(streamZipEntry(zipOf([{ name: "a.csv", text }]), isCsv, { maxBytes: 1_000_000, sink, sinkError: String }));
    expect(name).toBe("a.csv");
    expect(chunks.length).toBeGreaterThan(1);
    expect(Buffer.concat(chunks).toString()).toBe(text);
  });

  test("what the sink throws comes out typed", async () => {
    const sink = () => {
      throw new Error("no more");
    };
    const effect = streamZipEntry(zipOf([{ name: "a.csv", text: CSV }]), isCsv, { maxBytes: 1_000_000, sink, sinkError: (e) => `sink: ${(e as Error).message}` });
    expect(await Effect.runPromise(Effect.flip(effect))).toBe("sink: no more");
  });

  test("tolerates bytes after the archive", async () => {
    expect((await read(Buffer.concat([zipOf([{ name: "a.csv", text: CSV }]), Buffer.alloc(9)]))).name).toBe("a.csv");
  });

  test("a throwing matcher is a typed failure", async () => {
    const boom = () => {
      throw new Error("boom");
    };
    expect(await failure(zipOf([{ name: "a.csv", text: "x" }]), 10, boom)).toContain("boom");
  });

  const good = zipOf([{ name: "a.csv", text: CSV }]);

  test.each([
    ["empty", new Uint8Array(0), "not a zip file"],
    ["not a ZIP", Buffer.from("<html>".repeat(20)), "not a zip file"],
    ["cut at the end", good.subarray(0, good.length - 10), "not a zip file"],
    ["cut at the front", good.subarray(20), "corrupt"],
    ["central directory past the end", Buffer.concat([good.subarray(0, good.length - 10), u32(0xfffff), good.subarray(good.length - 6)]), "corrupt"],
    ["stored data past the end", zipOf([{ name: "a.csv", text: "abc", method: 0, compSize: 5000, size: 5000 }]), "corrupt"],
    ["stored sizes differ", zipOf([{ name: "a.csv", text: "abc", method: 0, size: 2 }]), "size"],
    ["deflate cut short", zipOf([{ name: "a.csv", text: CSV, compSize: 5 }]), "corrupt"],
    ["declared too large", zipOf([{ name: "a.csv", text: CSV, size: 2_000_000 }]), "too large"],
    ["inflates beyond its declared size", zipOf([{ name: "a.csv", text: CSV, size: 10 }]), "size"],
    ["shorter than declared", zipOf([{ name: "a.csv", text: CSV, size: CSV.length + 1 }]), "size"],
    ["bad CRC, deflate", zipOf([{ name: "a.csv", text: CSV, crc: 1 }]), "CRC"],
    ["bad CRC, stored", zipOf([{ name: "a.csv", text: CSV, method: 0, crc: 1 }]), "CRC"],
    ["encrypted", zipOf([{ name: "a.csv", text: CSV, flags: 1 }]), "encrypted"],
    ["unknown method", zipOf([{ name: "a.csv", text: CSV, method: 12 }]), "method 12"],
    ["ZIP64 sizes", zipOf([{ name: "a.csv", text: CSV, size: 0xffffffff }]), "ZIP64"],
    ["ZIP64 end record", Buffer.concat([good.subarray(0, good.length - 12), u16(0xffff), good.subarray(good.length - 10)]), "ZIP64"],
  ])("fails: %s", async (_label, bytes, message) => {
    expect(await failure(bytes)).toContain(message);
  });

  test("caps output that the header understates", async () => {
    const bomb = zipOf([{ name: "a.csv", text: "0".repeat(100_000), size: 100 }]);
    expect(await failure(bomb, 1000)).toContain("inflates to more than");
  });

  test("every truncation and every flipped byte ends in a result or a ZipError", async () => {
    const zip = zipOf([{ name: "a.csv", text: "a;b\n1;2\n" }]);
    const damaged: Uint8Array[] = [];
    for (let i = 0; i < zip.length; i++) {
      damaged.push(zip.subarray(0, i), zip.subarray(i));
      const flipped = Buffer.from(zip);
      flipped.writeUInt8(flipped.readUInt8(i) ^ 0xff, i);
      damaged.push(flipped);
    }
    const exits = await Promise.all(damaged.map((d) => Effect.runPromiseExit(readZipEntry(d, isCsv, { maxBytes: 1000 }))));
    const defects = exits.filter((e) => Exit.isFailure(e) && !(Cause.squash(e.cause) instanceof ZipError));
    expect(defects).toEqual([]);
  });
});
