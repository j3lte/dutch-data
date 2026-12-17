/** Bounded stream reads (src/lib/stream.ts). */
import { describe, expect, test } from "bun:test";
import { drain } from "../../src/lib/stream.ts";

/** A stream of the given chunks; records whether it was cancelled. */
function chunked(parts: readonly string[]): { body: ReadableStream<Uint8Array>; cancelled: () => boolean } {
  const enc = new TextEncoder();
  let i = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      const p = parts[i++];
      if (p === undefined) c.close();
      else c.enqueue(enc.encode(p));
    },
    cancel() {
      cancelled = true;
    },
  });
  return { body, cancelled: () => cancelled };
}

function textOf(chunks: Uint8Array[]): string {
  return Buffer.concat(chunks).toString("utf8");
}

describe("drain", () => {
  test.each([
    { parts: ["ab", "cd"], max: 10, size: 4, over: false, text: "abcd" },
    { parts: ["ab", "cd"], max: 4, size: 4, over: false, text: "abcd" }, // exactly the limit is fine
    { parts: ["ab", "cd", "ef"], max: 3, size: 4, over: true, text: "abcd" }, // the crossing chunk is kept
    { parts: [], max: 3, size: 0, over: false, text: "" },
  ])("$parts max $max", async ({ parts, max, size, over, text }) => {
    const s = chunked(parts);
    const d = await drain(s.body, max);
    expect({ size: d.size, over: d.over, text: textOf(d.chunks) }).toEqual({ size, over, text });
    expect(s.cancelled()).toBe(over);
  });
  test("a failing read rejects with the stream's error", async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        c.error(new Error("reset"));
      },
    });
    await expect(drain(body, 10)).rejects.toThrow("reset");
  });
});
