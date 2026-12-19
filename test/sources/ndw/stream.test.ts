import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { Cause, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { UpstreamError } from "../../../src/core/errors.ts";
import { ITEM_MAX, ItemTooLong, splitter, streamItems } from "../../../src/sources/ndw/stream.ts";
import { type Route, runDriven, runDrivenExit, runTest, text } from "../../support/effect.ts";

const DOC = `<?xml version="1.0"?><root>${Array.from({ length: 3 }, (_, i) => `<it id="${i}">${"x".repeat(i * 7)}</it>`).join("\n")}</root>`;

describe("splitter", () => {
  test.each([1, 2, 5, 13, 1000])("items arrive whole whatever the chunk size (%i)", (size) => {
    const seen: string[] = [];
    const push = splitter("</it>", (s) => seen.push(s));
    for (let i = 0; i < DOC.length; i += size) push(DOC.slice(i, i + size));
    expect(seen.map((s) => /<it id="(\d)">/.exec(s)?.[1])).toEqual(["0", "1", "2"]);
    expect(seen.every((s) => s.endsWith("</it>"))).toBe(true);
  });

  test("a close tag split across two chunks is found", () => {
    const seen: string[] = [];
    const push = splitter("</sit:situation>", (s) => seen.push(s));
    push("<sit:situation a=\"1\">x</sit:situa");
    expect(seen).toEqual([]);
    push("tion><sit:situation>y</sit:situation>");
    expect(seen).toEqual(['<sit:situation a="1">x</sit:situation>', "<sit:situation>y</sit:situation>"]);
  });

  test("text without the close tag fails once it passes the item cap, and never buffers more than cap + one chunk", () => {
    const push = splitter("</it>", () => {});
    const chunk = "z".repeat(64 * 1024);
    let fed = 0;
    let error: unknown;
    try {
      while (fed < 5 * 1024 * 1024) {
        push(chunk);
        fed += chunk.length;
      }
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ItemTooLong);
    expect(fed).toBeLessThanOrEqual(ITEM_MAX);
    expect(fed + chunk.length).toBeGreaterThan(ITEM_MAX);
  });
});

const URL_ = "https://opendata.ndw.nu/big.xml.gz";
const big = Array.from({ length: 2000 }, (_, i) => `<it id="${i}">${"y".repeat(300)}</it>`).join("");
const serve = (body: Uint8Array): Route => (u) => (u.pathname === "/big.xml.gz" ? new Response(body, { headers: { "content-type": "application/xml" } }) : undefined);

function collect(route: Route, maxOut = 10_000_000) {
  const ids: string[] = [];
  return runDriven(
    Effect.map(streamItems({ url: URL_, closeTag: "</it>", endTag: "</r>", maxOut }, (s) => ids.push(/id="(\d+)"/.exec(s)?.[1] ?? "?")), () => ids),
    { route },
  );
}

describe("streamItems", () => {
  test("gunzips as a stream and hands over every item (items larger than a chunk boundary too)", async () => {
    const ids = await collect(serve(gzipSync(Buffer.from(`<r>${big}</r>`))));
    expect(ids).toHaveLength(2000);
    expect(ids[1999]).toBe("1999");
  });

  test("a body without the gzip magic is read as text", async () => {
    expect(await collect(serve(new TextEncoder().encode(`<r>${big}</r>`)))).toHaveLength(2000);
  });

  test("a torn gzip is a counted UpstreamError (502), not a partial answer", async () => {
    const gz = gzipSync(Buffer.from(`<r>${big}</r>`));
    const e = await runDriven(Effect.flip(streamItems({ url: URL_, closeTag: "</it>", endTag: "</r>", maxOut: 1e7 }, () => {})), { route: serve(gz.subarray(0, gz.length / 2)) });
    expect(e).toBeInstanceOf(UpstreamError);
    expect((e as UpstreamError).status).toBe(502);
  });

  test("a 429 says NDW limits big downloads, without NDW's HTML page", async () => {
    const page = "<!DOCTYPE HTML><html><head><title>429 Too Many Requests</title></head><body><h1>Too Many Requests</h1></body></html>";
    const e = await runTest(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(Effect.flip(streamItems({ url: URL_, closeTag: "</it>", endTag: "</r>", maxOut: 1e7 }, () => {})));
        // advance until the retries are spent, however the backoff lands under load
        for (let i = 0; i < 600 && !fiber.pollUnsafe(); i++) yield* TestClock.adjust("1 second");
        return yield* Fiber.join(fiber);
      }),
      { route: () => text(page, 429, "text/html"), clock: "test" },
    );
    expect(e).toBeInstanceOf(UpstreamError);
    expect((e as UpstreamError).status).toBe(429);
    expect((e as UpstreamError).reason).toBe("status");
    expect((e as UpstreamError).message).toBe("opendata.ndw.nu refuses more big downloads for now (429 Too Many Requests): try again in a few minutes and reuse the output you already have");
  });

  test("a feed without a single item (renamed tag, a 200 maintenance page) fails instead of caching nothing", async () => {
    const e = await runDriven(Effect.flip(streamItems({ url: URL_, closeTag: "</it>", endTag: "</r>", maxOut: 1e7 }, () => {})), { route: serve(gzipSync(Buffer.from("<r><other/></r>"))) });
    expect(e).toBeInstanceOf(UpstreamError);
    expect([(e as UpstreamError).status, (e as UpstreamError).message]).toEqual([502, "NDW feed without a single </it>: format changed or not a feed"]);
  });

  test("a plain body cut off before the document end fails, not a partial answer", async () => {
    const e = await runDriven(Effect.flip(streamItems({ url: URL_, closeTag: "</it>", endTag: "</r>", maxOut: 1e7 }, () => {})), { route: serve(new TextEncoder().encode(`<r>${big}`)) });
    expect([(e as UpstreamError).status, (e as UpstreamError).message]).toEqual([502, "NDW feed cut off before </r>"]);
  });

  test("a parser bug in onItem is a defect, not an NDW outage", async () => {
    const exit = await runDrivenExit(streamItems({ url: URL_, closeTag: "</it>", endTag: "</r>", maxOut: 1e7 }, () => {
      throw new TypeError("bug");
    }), { route: serve(gzipSync(Buffer.from(`<r>${big}</r>`))) });
    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
  });

  test("text of 5 MB without the close tag is an UpstreamError (feed format changed), not an unbounded buffer", async () => {
    const e = await runDriven(Effect.flip(streamItems({ url: URL_, closeTag: "</it>", endTag: "</r>", maxOut: 1e9 }, () => {})), { route: serve(gzipSync(Buffer.from(`<r>${"y".repeat(5 * 1024 * 1024)}</r>`))) });
    expect(e).toBeInstanceOf(UpstreamError);
    expect([(e as UpstreamError).status, (e as UpstreamError).message]).toEqual([502, "NDW feed: no </it> within 4194304 characters: format changed"]);
  });

  test("past maxOut characters unpacked: refused", async () => {
    const e = await runDriven(Effect.flip(streamItems({ url: URL_, closeTag: "</it>", endTag: "</r>", maxOut: 50_000 }, () => {})), { route: serve(gzipSync(Buffer.from(`<r>${big}</r>`))) });
    expect((e as UpstreamError).reason).toBe("refused");
  });
});
