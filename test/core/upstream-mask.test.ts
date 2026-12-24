/** `Upstream.open` with a `secret`: the key is masked in the streamed bytes, however the body is cut into chunks. */
import { describe, expect, test } from "bun:test";
import { Cause, Effect, Exit, Stream } from "effect";
import { UpstreamError } from "../../src/core/errors.ts";
import { Upstream, type RequestSpec } from "../../src/core/http/upstream.ts";
import { runTest, type Route, type TestServices } from "../support/effect.ts";

const KEY = "fake-key-0123456789";
const encoder = new TextEncoder();

/** A body of exactly these chunks; with `broken` it then fails instead of ending. */
function body(chunks: readonly Uint8Array[], headers: Record<string, string> = {}, broken = false): Response {
  let next = 0;
  return new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(c) {
          const chunk = chunks[next++];
          if (chunk !== undefined) c.enqueue(chunk);
          else if (broken) c.error(new TypeError("terminated"));
          else c.close();
        },
      },
      { highWaterMark: 0 },
    ),
    { headers },
  );
}

/** What the consumer of `open` gets: the chunks, and how reading ended. */
function read(path: string, spec: Partial<RequestSpec> = {}) {
  return Effect.scoped(
    Effect.gen(function* () {
      const o = yield* Upstream.use((u) => u.open({ source: "test", url: `https://example.org/${path}`, secret: KEY, retries: 0, ...spec }));
      const chunks: Uint8Array[] = [];
      const exit = yield* Effect.exit(Stream.runForEach(o.body, (c) => Effect.sync(() => void chunks.push(c))));
      return { chunks, exit, length: o.length, text: Buffer.concat(chunks).toString("utf8") };
    }),
  );
}

function run<A, E>(route: Route, effect: Effect.Effect<A, E, TestServices>): Promise<A> {
  return runTest(effect, { route });
}

function error<A, E>(exit: Exit.Exit<A, E>): UpstreamError {
  if (Exit.isSuccess(exit)) throw new Error("expected a failure");
  const failed = Cause.squash(exit.cause);
  expect(failed).toBeInstanceOf(UpstreamError);
  return failed as UpstreamError;
}

/** `text` through `open` as the given chunks. */
function through(chunks: readonly string[], secret = KEY) {
  const bytes = chunks.map((c) => encoder.encode(c));
  return run(
    () => body(bytes),
    Effect.map(read("x", { secret }), (r) => r.text),
  );
}

/** `text` cut in two at every position, and in single bytes; every way must give `expected`. */
function everySplit(text: string, expected: string, secret = KEY) {
  const bytes = encoder.encode(text);
  const ways: Uint8Array[][] = [Array.from(bytes, (b) => Uint8Array.of(b))];
  for (let i = 0; i <= bytes.length; i++) ways.push([bytes.slice(0, i), bytes.slice(i)]);
  return run(
    (url) => body(ways[Number(url.pathname.slice(1))] ?? []),
    Effect.gen(function* () {
      for (let way = 0; way < ways.length; way++) {
        const got = yield* read(String(way), { secret });
        expect(Exit.isSuccess(got.exit)).toBe(true);
        expect([way, got.text]).toEqual([way, expected]);
      }
    }),
  );
}

const stars = (s: string) => "*".repeat(Buffer.byteLength(s));

describe("Upstream.open with a secret", () => {
  test("in one chunk: as many * as the key has bytes, the rest byte for byte", async () => {
    const text = `{"key":"${KEY}","naam":"Sûdwest-Fryslân"}`;
    const got = await through([text]);
    expect(got).toBe(`{"key":"${stars(KEY)}","naam":"Sûdwest-Fryslân"}`);
    expect(Buffer.byteLength(got)).toBe(Buffer.byteLength(text));
  });

  test("split at every position, and one byte per chunk", () => everySplit(`before ${KEY} after`, `before ${stars(KEY)} after`));

  test("twice in a row", () => everySplit(`<a>${KEY}${KEY}</a>`, `<a>${stars(KEY)}${stars(KEY)}</a>`));

  test("occurrences that overlap are all masked", () => everySplit("x abababababab y", `x ${"*".repeat(12)} y`, "abababab"));

  test("a key outside ASCII is masked byte for byte", () => everySplit("[fake-sleutel-é€]", `[${stars("fake-sleutel-é€")}]`, "fake-sleutel-é€"));

  test("the JSON-escaped and URL-encoded spellings", async () => {
    const secret = 'fake/key+"01/23';
    const spelled = [secret, JSON.stringify(secret).slice(1, -1), JSON.stringify(secret).slice(1, -1).replaceAll("/", "\\/"), encodeURIComponent(secret)];
    expect(new Set(spelled).size).toBe(4);
    await everySplit(spelled.join(" "), spelled.map(stars).join(" "), secret);
  });

  test.each<[string, string, string[]]>([
    ["percent-encoding with lower-case hex", "fake+key/01=23", ["fake%2bkey%2f01%3d23"]],
    ["JSON with + as \\u002B or \\u002b", "fake+key+0123", ["fake\\u002Bkey\\u002B0123", "fake\\u002bkey\\u002b0123"]],
    ["the same next to the escapes of \" and \\", 'fake+"key\\0123', ['fake\\u002B\\"key\\\\0123', "fake\\u002b\\u0022key\\\\0123", "fake+\\u0022key\\\\0123"]],
  ])("%s", async (_name, secret, spelled) => {
    await everySplit(spelled.join(" "), spelled.map(stars).join(" "), secret);
  });

  test("a run of a key that overlaps itself is masked to its end, however it is cut", () =>
    everySplit(`<${"ab".repeat(20)}a|${"ab".repeat(4)}>`, `<${"*".repeat(40)}a|${"*".repeat(8)}>`, "abababab"));

  test.each(["aaaaaaaa", "abababab", "aabaabaa", "abaababaab", "aabaaabaa"])("every occurrence of %s, and nothing else, in runs that repeat and break off", async (secret) => {
    // a fixed pseudo-random mix of pieces of the key, so that occurrences overlap at every distance
    let seed = 7;
    const next = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    const text = Array.from({ length: 60 }, () => (next(3) === 0 ? "ab"[next(2)] : secret.slice(next(secret.length)))).join("");
    const expected = Array.from(text);
    for (let at = text.indexOf(secret); at >= 0; at = text.indexOf(secret, at + 1)) expected.fill("*", at, at + secret.length);
    const bytes = encoder.encode(text);
    for (const size of [1, 7, 64, bytes.length]) {
      const chunks = Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => bytes.slice(i * size, (i + 1) * size));
      const got = await run(() => body(chunks), read("x", { secret }));
      expect([size, got.text]).toEqual([size, expected.join("")]);
    }
  });

  test("a source that uses one buffer for every chunk keeps the held end right", async () => {
    const pieces = [`x ${KEY.slice(0, 7)}`, KEY.slice(7, 14), `${KEY.slice(14)} yz`];
    const shared = new Uint8Array(64);
    let next = 0;
    const reused = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          const piece = pieces[next++];
          if (piece === undefined) return c.close();
          shared.fill(0x21);
          c.enqueue(shared.subarray(0, encoder.encodeInto(piece, shared).written));
        },
      },
      { highWaterMark: 0 },
    );
    const got = await run(
      () => new Response(reused),
      Effect.scoped(
        Effect.gen(function* () {
          const o = yield* Upstream.use((u) => u.open({ source: "test", url: "https://example.org/x", secret: KEY }));
          const copies: Buffer[] = [];
          // copied as it arrives: the next pull overwrites what was given out as it is
          yield* Stream.runForEach(o.body, (c) => Effect.sync(() => void copies.push(Buffer.from(Uint8Array.from(c)))));
          return Buffer.concat(copies).toString("utf8");
        }),
      ),
    );
    expect(got).toBe(`x ${stars(KEY)} yz`);
  });

  test("a Content-Type that names the key has ***", async () => {
    const got = await run(
      () => body([encoder.encode("x")], { "content-type": `text/plain; key=${KEY}` }),
      Effect.scoped(Upstream.use((u) => u.open({ source: "test", url: "https://example.org/x", secret: KEY })).pipe(Effect.map((o) => o.contentType))),
    );
    expect(got).toBe("text/plain; key=***");
  });

  test("a start of the key, at the end of the body or followed by something else, is given out unchanged", async () => {
    await everySplit(`end ${KEY.slice(0, -1)}`, `end ${KEY.slice(0, -1)}`);
    await everySplit(`${KEY.slice(0, 9)}${KEY} ${KEY.slice(0, 9)}!`, `${KEY.slice(0, 9)}${stars(KEY)} ${KEY.slice(0, 9)}!`);
    // the whole key, then its own start again at the end
    await everySplit(`${KEY}${KEY.slice(0, 3)}`, `${stars(KEY)}${KEY.slice(0, 3)}`);
  });

  test("the declared length stays true", async () => {
    const chunk = encoder.encode(`a ${KEY} b`);
    const got = await run(() => body([chunk], { "content-length": String(chunk.length) }), read("x"));
    expect(Exit.isSuccess(got.exit)).toBe(true);
    expect(got.length).toBe(chunk.length);
    expect(Buffer.concat(got.chunks).length).toBe(chunk.length);
  });

  test("the source's own buffer is not changed", async () => {
    const whole = encoder.encode(`a ${KEY} b`);
    const first = encoder.encode(`c ${KEY.slice(0, 4)}`);
    const second = encoder.encode(`${KEY.slice(4)} d`);
    const chunks = [whole, first, second];
    const before = chunks.map((c) => Buffer.from(c).toString("utf8"));
    const got = await run(() => body(chunks), read("x"));
    expect(got.text).toBe(`a ${stars(KEY)} bc ${stars(KEY)} d`);
    expect(chunks.map((c) => Buffer.from(c).toString("utf8"))).toEqual(before);
  });

  test.each<[string, string | undefined]>([
    ["no secret", undefined],
    ["a secret under 8 characters", "abc1234"],
  ])("%s: the chunks pass as the source's own objects", async (_name, secret) => {
    const chunks = [encoder.encode("abc1234 ab"), encoder.encode("c1234")];
    const got = await run(() => body(chunks), read("x", { secret }));
    expect(got.chunks).toHaveLength(2);
    expect(got.chunks[0]).toBe(chunks[0]);
    expect(got.chunks[1]).toBe(chunks[1]);
  });

  test("a chunk that cannot hold any of the key passes as the source's own object", async () => {
    const chunks = [encoder.encode("nothing to see"), encoder.encode("here either.")];
    const got = await run(() => body(chunks), read("x"));
    expect(got.chunks[0]).toBe(chunks[0]);
    expect(got.chunks[1]).toBe(chunks[1]);
  });

  test.each<[string, Record<string, string>, boolean, Partial<RequestSpec>, string]>([
    ["a reset", {}, true, {}, "network"],
    ["an end before the declared length", { "content-length": "100" }, false, {}, "network"],
  ])("%s after a held tail gives no tail", async (_name, headers, broken, spec, reason) => {
    const got = await run(() => body([encoder.encode(`ok ${KEY.slice(0, 6)}`)], headers, broken), read("x", spec));
    expect(got.text).toBe("ok ");
    expect(error(got.exit).reason).toBe(reason as UpstreamError["reason"]);
  });

  test("a body past maxBytes gives no held tail, and the limit counts what the source sent", async () => {
    const chunks = [encoder.encode(`ok ${KEY.slice(0, 6)}`), encoder.encode("more")];
    const got = await run(() => body(chunks), read("x", { maxBytes: 9 }));
    expect(got.text).toBe("ok ");
    expect(error(got.exit).message).toBe("response too large (over 9 bytes)");
  });

  test("a failing body read that names the key has ***", async () => {
    const route = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            c.error(new TypeError(`${"z".repeat(190)}${KEY}`));
          },
        }),
      );
    const got = await run(route, read("x"));
    const { message } = error(got.exit);
    expect(message).toContain("zzz***");
    expect(message).not.toContain(KEY.slice(0, 4));
  });

  test.each<[string, () => Response]>([
    ["an error status", () => new Response(`bad key ${KEY}`, { status: 401 })],
    ["a status that is not a whole document", () => new Response(null, { status: 204, statusText: KEY })],
  ])("%s that echoes the key fails without it", async (_name, route) => {
    const exit = await run(route, Effect.exit(read("x")));
    expect(error(exit).message).not.toContain(KEY.slice(0, 4));
  });
});
