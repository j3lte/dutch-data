// A CSV's charset: the Content-Type's, else UTF-8 unless the bytes are not (then windows-1252).
import { describe, expect, test } from "bun:test";
import { csv } from "../../../src/sources/overheid/csv.ts";
import { runTest } from "../../support/effect.ts";

const URL_F = "https://93.184.216.34/f.csv";

function latin(s: string): number[] {
  return [...s].map((c) => c.charCodeAt(0));
}
function utf8(s: string): number[] {
  return [...new TextEncoder().encode(s)];
}

function utf16(s: string, big: boolean): number[] {
  const bytes = [...`\ufeff${s}`].flatMap((c) => [c.charCodeAt(0) & 0xff, c.charCodeAt(0) >> 8]);
  return big ? bytes.map((_, i) => bytes[i ^ 1]!) : bytes;
}

async function read(chunks: number[][], contentType = "text/csv"): Promise<unknown[]> {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const chunk of chunks) c.enqueue(new Uint8Array(chunk));
      c.close();
    },
  });
  const r = await runTest(csv(URL_F, { filters: [], limit: 10 }), { route: () => new Response(body, { headers: { "content-type": contentType } }) });
  return r.rijen.map((x) => x.naam);
}

describe("CSV charset", () => {
  test.each([
    ["windows-1252 without a charset", [latin("naam\ncaf\xe9\n")], "text/csv", "café"],
    ["the first non-ASCII byte in a later chunk", [latin("naam\n"), latin("caf\xe9\n")], "text/csv", "café"],
    ["a 1252 letter at the end of a chunk", [latin("naam\ncaf\xe9"), latin("\n")], "text/csv", "café"],
    ["a 1252 letter as the very last byte", [latin("naam\ncaf\xe9")], "text/csv", "café"],
    ["UTF-8 cut inside a character", [utf8("naam\ncaf\xe9\n").slice(0, 9), utf8("naam\ncaf\xe9\n").slice(9)], "text/csv", "café"],
    ["UTF-8 with a BOM", [[0xef, 0xbb, 0xbf, ...utf8("naam\ncaf\xe9\n")]], "text/csv", "café"],
    ["the declared charset", [latin("naam\n\x80 5\n")], "text/csv; charset=ISO-8859-1", "€ 5"],
    ["a UTF-8 BOM wins over a declared charset", [[0xef, 0xbb, 0xbf, ...utf8("naam\ncaf\xe9\n")]], "text/csv; charset=iso-8859-1", "café"],
    ["a BOM split over chunks", [[0xef], [0xbb], [0xbf, ...utf8("naam\ncaf\xe9\n")]], "text/csv; charset=iso-8859-1", "café"],
    ["UTF-16 little endian by its BOM", [utf16("naam\ncaf\xe9\n", false)], "text/csv", "café"],
    ["UTF-16 big endian by its BOM", [utf16("naam\ncaf\xe9\n", true)], "text/csv; charset=utf-8", "café"],
    ["a one-character file", [latin("n")], "text/csv", undefined],
    ["declared UTF-8, really windows-1252", [latin("naam\ncaf\xe9\n")], "text/csv; charset=utf-8", "café"],
    ["an unknown declared charset is sniffed", [latin("naam\ncaf\xe9\n")], "text/csv; charset=nonsense", "café"],
  ])("%s", async (_name, chunks, ct, want) => {
    expect(await read(chunks, ct)).toEqual(want === undefined ? [] : [want]);
  });

  test("one broken byte among UTF-8 characters does not turn the file into windows-1252", async () => {
    const chunk = [...utf8("naam\ncaf\xe9\nre\xfcnie\nx"), 0xff, ...utf8("y\nZo\xeb\n")];
    expect(await read([chunk])).toEqual(["café", "reünie", "x\ufffdy", "Zoë"]);
  });
});
