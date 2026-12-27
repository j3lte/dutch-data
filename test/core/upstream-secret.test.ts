import { describe, expect, test } from "bun:test";
import { Cause, Effect } from "effect";
import { CacheStore } from "../../src/core/cache/store.ts";
import { redact } from "../../src/app/http/server.ts";
import { clientMessage, UpstreamError } from "../../src/core/errors.ts";
import { Upstream, type RequestSpec } from "../../src/core/http/upstream.ts";
import { json, runDriven, runTest, text } from "../support/effect.ts";

const KEY = "fake-key-0123456789";
const SPEC: RequestSpec = { source: "t", url: "https://api.example.org/a", secret: KEY, retries: 0 };

async function failure(spec: RequestSpec, route: () => Response): Promise<UpstreamError> {
  const e = await runDriven(Effect.flip(Upstream.use((u) => u.text(spec))), { route });
  expect(e).toBeInstanceOf(UpstreamError);
  return e as UpstreamError;
}

/** No run of four or more characters of the key: a cut must not leave its start either. */
function expectNoKey(s: string): void {
  expect(s).not.toContain(KEY.slice(0, 4));
}

describe("RequestSpec.secret", () => {
  test("a key echoed URL-encoded, as in a link to the next page", async () => {
    const secret = "fake+key/01=23&45";
    const e = await failure({ ...SPEC, secret }, () => text(`next: /a?key=${encodeURIComponent(secret)}&p=2`, 403));
    expect(e.message).toEndWith(": next: /a?key=***&p=2");
    const body = await runTest(Upstream.use((u) => u.text({ ...SPEC, secret })), { route: () => text(`${encodeURIComponent(secret)} ${secret}`) });
    expect(body).toBe("*** ***");
  });

  test("an error body that echoes the key has ***", async () => {
    const e = await failure(SPEC, () => text(`bad key ${KEY}, again ${KEY}`, 403));
    expect(e.message).toEndWith(": bad key ***, again ***");
    expectNoKey(e.message);
  });

  test("a key that straddles the 300-character cut", async () => {
    const e = await failure(SPEC, () => text(`${"x".repeat(290)}${KEY}`, 403));
    expect(e.message).toContain("x***");
    expectNoKey(e.message);
  });

  test("an emoji on the 300-character cut: the client message is well-formed and still redacted", async () => {
    // the key shrinks to ***, which leaves the first half of the emoji as character 300
    // short words: a long run would be redacted as a download code
    const filler = `${"word ".repeat(58)}words`;
    const e = await failure(SPEC, () => text(`${KEY} ${filler}\ud83d\ude00 tail`, 403));
    const { message } = clientMessage(Cause.fail(e), 0);
    expect(message.isWellFormed()).toBe(true);
    expect(message).toContain("*** word word");
    expect(message).toEndWith("words\ufffd");
    expectNoKey(message);
    const logged = redact(`${message} Bearer abc`, { mcpPath: "/mcp-path", authToken: "tok" });
    expect(logged).toBe(`${message} Bearer <redacted>`);
  });

  test("a key cut by the 4096-byte error read, moved into view by earlier replacements", async () => {
    const long = `fake-key-${"0123456789".repeat(20)}`;
    // 19 whole keys shrink to 57 characters, so the start of the 20th (cut at 4096) lands inside the first 300
    const e = await failure({ ...SPEC, secret: long }, () => text(long.repeat(25), 400));
    expect(long.length * 19).toBeLessThan(4096);
    expect(e.message).toContain("***");
    expectNoKey(e.message);
  });

  test("a status text or transport error that holds the key", async () => {
    expectNoKey((await failure(SPEC, () => new Response("", { status: 400, statusText: `no ${KEY}` }))).message);
    const e = await failure(SPEC, () => {
      throw new TypeError(`invalid header value: ${KEY}`);
    });
    expect(e.message).toContain("***");
    expectNoKey(e.message);
  });

  test("a failing body read, its message cut at 200 characters", async () => {
    const e = await failure(SPEC, () => {
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            c.error(new TypeError(`${"z".repeat(190)}${KEY}`));
          },
        }),
      );
    });
    expectNoKey(e.message);
  });

  test("a redirect refusal that names the key's host", async () => {
    const e = await failure({ ...SPEC, allowRedirect: () => false }, () => new Response(null, { status: 302, headers: { location: `https://${KEY}.example/` } }));
    expectNoKey(e.message);
  });

  test.each<[string, string, string]>([
    ["percent-encoded with lower-case hex", "fake+key/01=23", "fake%2bkey%2f01%3d23"],
    ["JSON with + as \\u002B", "fake+key+0123", "fake\\u002Bkey\\u002B0123"],
    ["JSON with + as \\u002b", "fake+key+0123", "fake\\u002bkey\\u002b0123"],
    ["the same next to the escapes of \" and \\", 'fake+"key\\0123', 'fake\\u002B\\"key\\\\0123'],
    ["the same with \" as \\u0022", 'fake+"key\\0123', "fake\\u002B\\u0022key\\\\0123"],
  ])("a key echoed %s", async (_name, secret, spelled) => {
    const e = await failure({ ...SPEC, secret }, () => text(`bad ${spelled}.`, 403));
    expect(e.message).toEndWith(": bad ***.");
    const body = await runTest(Upstream.use((u) => u.text({ ...SPEC, secret })), { route: () => text(`[${spelled}]`) });
    expect(body).toBe("[***]");
  });

  test("a key that JSON escapes in the echo", async () => {
    const secret = 'fake/key"0123456789';
    for (const body of [JSON.stringify({ k: secret }), JSON.stringify({ k: secret }).replaceAll("/", "\\/")]) {
      const out = await runTest(Upstream.use((u) => u.json({ ...SPEC, secret })), { route: () => text(body, 200, "application/json") });
      expect(out).toEqual({ k: "***" });
    }
  });

  test("text, json and read give *** for a body that echoes the key, and the cache stores that", async () => {
    const route = () => json({ echo: KEY });
    const out = await runTest(
      Effect.gen(function* () {
        const up = yield* Upstream;
        const asJson = yield* up.json({ ...SPEC, cache: { key: "j", ttlSeconds: 60 } });
        const asText = yield* up.text({ ...SPEC, cache: { key: "s", ttlSeconds: 60 } });
        const asRead = yield* Effect.scoped(Effect.flatMap(up.request(SPEC), (res) => up.read(res, SPEC)));
        const store = yield* CacheStore;
        const rows = [(yield* store.get("t", "j"))?.read(), (yield* store.get("t", "s"))?.read()];
        return { asJson, asText, asRead, rows };
      }),
      { route },
    );
    const clean = '{"echo":"***"}';
    expect(out).toEqual({ asJson: { echo: "***" }, asText: clean, asRead: clean, rows: [clean, clean] });
  });

  test("bytes and scan do not touch the body", async () => {
    const out = await runTest(
      Effect.gen(function* () {
        const up = yield* Upstream;
        const bytes = new TextDecoder().decode(yield* up.bytes(SPEC));
        const seen: Uint8Array[] = [];
        yield* Effect.scoped(Effect.flatMap(up.request(SPEC), (res) => up.scan(res, SPEC, (c) => (seen.push(c), false))));
        return [bytes, Buffer.concat(seen).toString()];
      }),
      { route: () => text(KEY) },
    );
    expect(out).toEqual([KEY, KEY]);
  });

  test("a secret under 8 characters is not replaced", async () => {
    expect(await runTest(Upstream.use((u) => u.text({ ...SPEC, secret: "abc1234" })), { route: () => text("abc1234") })).toBe("abc1234");
  });
});
