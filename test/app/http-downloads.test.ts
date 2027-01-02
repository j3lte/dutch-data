/**
 * The `/download/<code>` route over `toWebHandler`, against a fake keyed source. The route answers without a bearer
 * token, so what it refuses and what it keeps to itself is tested as much as what it serves.
 */
import { describe, expect, test } from "bun:test";
import { Cause, Clock, Context, Effect, Exit, Fiber, Layer, Logger, Schema, Stream, References, type Scope } from "effect";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { DOWNLOAD, downloadServer, isDownloadPath, redactCodes, type DownloadServer } from "../../src/app/http/downloads.ts";
import type { FileLimits } from "../../src/app/http/files.ts";
import { httpApp } from "../../src/app/http/server.ts";
import { AppConfig } from "../../src/core/config.ts";
import { runTool } from "../../src/core/runner.ts";
import { loadPlatform } from "../../src/runtime/index.ts";
import { ToolTimeout, UpstreamError } from "../../src/core/errors.ts";
import { Upstream, type Opened } from "../../src/core/http/upstream.ts";
import { Downloads, wholeDocument, type Downloadable, type DownloadRequest } from "../../src/core/downloads.ts";
import { withKey, type KeyInfo } from "../../src/core/keys.ts";
import { boolDefault, intDefault, optStr, str } from "../../src/core/schema.ts";
import { defineTool, type Source } from "../../src/core/tool.ts";
import { drive, runTest, text, world, type Route, type TestOptions, type TestServices } from "../support/effect.ts";
import { passedOn } from "../support/passed-on.ts";
import { testFolder, type TestFolder } from "../support/held-files.ts";
import { app, INIT, messages, post, session, TOKEN, type Send } from "../support/http-app.ts";

const KEY = "test-key-1234567890";
const BASE = "https://mcp.example.org/dutch-data";
const DOC = '{"hello":"world"}';
const GONE = "This download link is not valid or has expired. Ask for a new one.";
const NO_CODE = "A".repeat(43);

const KEY_INFO: KeyInfo = { name: "RDW_APP_TOKEN", header: "x-api-key", hosts: ["api.example.org"], unlocks: "nothing", request: "https://example.org/key" };

const doc = defineTool({
  name: "fake_doc",
  description: "Fake.",
  parameters: Schema.Struct({
    path: str("Path of the document."),
    method: optStr("A method a handler has no business setting."),
    publicOnly: boolDefault("Ask for public targets only.", false),
    url: optStr("The whole URL instead of the path."),
    perSecond: intDefault("Throttle.", 1_000_000_000_000),
    crawl: boolDefault("One start per 1000 s.", false),
    timeoutMs: intDefault("Timeout.", 15_000),
    crash: boolDefault("Make the redirect check throw.", false),
    keyed: boolDefault("Put the key on with `withKey`.", false),
    silentOnRetries: boolDefault("Leave `retries` to the default.", false),
  }),
  readOnly: true,
  handler: (input) =>
    Effect.gen(function* () {
      const downloads = yield* Downloads;
      const request = {
        source: "fake",
        url: input.url ?? `https://api.example.org/${input.path}`,
        ...(input.publicOnly ? { publicOnly: true } : {}),
        headers: { "x-api-key": KEY },
        maxBytes: 10_240,
        ...(input.silentOnRetries ? {} : { retries: 0 }),
        timeoutMs: input.timeoutMs,
        throttle: { key: "fake", perSecond: input.crawl ? 0.001 : input.perSecond },
        ...(input.crash
          ? {
              allowRedirect: (to: URL) => {
                throw new TypeError(`bug at ${to} with ${KEY}`);
              },
            }
          : {}),
        // a handler that casts its way around `DownloadRequest` gets no link
        ...(input.method === undefined ? {} : { method: input.method, body: "delete everything" }),
      };
      const byHand: DownloadRequest = { ...request, headers: {} };
      const d: Downloadable = { request: input.keyed ? yield* withKey(byHand, KEY_INFO) : request, filename: "Gemeente Zoetermeer â.json", licence: "Bron: Fake, CC0 — ©" };
      return wholeDocument(yield* downloads.offer(d), d, { parts: "Read parts with fake_part.", cli: "Use the CLI." });
    }),
});

const FAKE: Source = { id: "fake", name: "Fake", homepage: "https://example.org", description: "Fake.", defaultTtlSeconds: 60, tools: [doc] };

const ENV = { PUBLIC_URL: `${BASE}/`, RATE_LIMIT_PER_MIN: "0" };

/** What a test can observe of one source body. */
interface SourceBody {
  cancelled: boolean;
}

/** A source body that gives one chunk and then waits for ever. */
function hanging(state: SourceBody[]): Response {
  const body: SourceBody = { cancelled: false };
  state.push(body);
  let pulls = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulls++ === 0) return c.enqueue(new TextEncoder().encode("first"));
        return new Promise<void>(() => {});
      },
      cancel() {
        body.cancelled = true;
      },
    }),
  );
}

function chunked(chunks: number, size: number): Response {
  let left = chunks;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(c) {
        if (left-- > 0) c.enqueue(new Uint8Array(size));
        else c.close();
      },
    }),
  );
}

/** The fake source, one behaviour per path; error bodies echo the key, as a careless API would. */
function source(bodies: SourceBody[] = []): Route {
  const echo = (status: number, headers: Record<string, string> = {}) =>
    new Response(`bad key ${KEY} at https://api.example.org`, { status, headers: { "content-type": "text/plain", ...headers } });
  const answers: Record<string, () => Response | Promise<Response>> = {
    "/doc": () => text(DOC, 200, "application/json"),
    "/sized": () => new Response(DOC, { headers: { "content-length": String(DOC.length) } }),
    "/big": () => new Response("x".repeat(20_000), { headers: { "content-length": "20000" } }),
    "/endless": () => chunked(3, 5_000),
    "/hang": () => hanging(bodies),
    "/silent": () => new Promise<Response>(() => {}),
    "/500": () => echo(500),
    "/503": () => echo(503),
    "/429": () => echo(429, { "retry-after": "1" }),
    "/html": () => text(`<p>${KEY}</p>`, 200, "Text/HTML; charset=utf-8"),
    "/xhtml": () => text(`<p>${KEY}</p>`, 200, "application/xhtml+xml"),
    "/away": () => new Response(null, { status: 302, headers: { location: `https://elsewhere.example.org/x?k=${KEY}` } }),
    "/moved": () => new Response(null, { status: 302, headers: { location: "/doc" } }),
  };
  return (url) => answers[url.pathname]?.();
}

interface Args {
  path: string;
  method?: string;
  perSecond?: number;
  timeoutMs?: number;
  crash?: boolean;
  crawl?: boolean;
  keyed?: boolean;
  silentOnRetries?: boolean;
  publicOnly?: boolean;
  url?: string;
}

/** The app with a session on it: `link` calls the tool and gives the path this server sees (the proxy strips `/dutch-data`). */
function setup(options: { lines?: string[]; level?: "info" | "debug"; auth?: Record<string, string> } = {}) {
  return Effect.gen(function* () {
    const lines = options.lines ?? [];
    const { send } = yield* app([FAKE], lines, options.level ?? "info");
    const headers = yield* session(send, INIT.params.protocolVersion, options.auth ?? {});
    const answer = (args: Args) =>
      Effect.gen(function* () {
        const call = { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "fake_doc", arguments: args } };
        const result = (yield* messages(yield* send(post(call, headers))))[0]?.result;
        return (result?.content as Array<{ text: string }>)[0]?.text ?? "";
      });
    const link = (args: Args = { path: "doc" }) =>
      Effect.map(answer(args), (body) => {
        const url = /https:\/\/mcp\.example\.org\/dutch-data(\/download\/[A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/.exec(body);
        if (!url?.[1]) throw new Error(`no link in ${body}`);
        return url[1];
      });
    const get = (path: string, init: RequestInit = {}, ip?: string) => send(new Request(`http://localhost${path}`, init), ip);
    const downloadLines = () => lines.filter((l) => l.includes(" INFO download "));
    /** A download read to its end; its slot is free again when this returns. */
    const whole = (path: string, ip?: string) =>
      Effect.gen(function* () {
        const before = downloadLines().length;
        const res = yield* get(path, {}, ip);
        yield* Effect.promise(() => res.text());
        if (res.status === 200) yield* settled(() => downloadLines().length > before);
        return res.status;
      });
    return { send, answer, link, get, whole, lines, downloadLines };
  });
}

type Server = Effect.Success<ReturnType<typeof setup>>;

function run<A, E>(effect: Effect.Effect<A, E, TestServices>, o: TestOptions = {}) {
  return runTest(effect, { route: source(), ...o, env: { ...ENV, ...o.env } });
}

const bodyText = (res: Response) => Effect.promise(() => res.text());

const turns = (n: number) =>
  Effect.promise(async () => {
    for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
  });

/** Status, every header and the body: what two answers must share to be indistinguishable. */
const shape = (res: Response) => Effect.map(bodyText(res), (body) => ({ status: res.status, headers: [...res.headers].sort(), body }));

/** Real event-loop turns until `done`: the event has already happened, its effects are still on their way. */
function settled(done: () => boolean): Effect.Effect<void> {
  return Effect.promise(async () => {
    for (let i = 0; i < 2_000 && !done(); i++) await new Promise((r) => setTimeout(r, 0));
    if (!done()) throw new Error("settled: never happened");
  });
}

function expectSafeHeaders(res: Response): void {
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("x-robots-tag")).toBe("noindex");
  // the link is in the address bar of whoever opens it: what that page loads next must not carry it along
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
}

/** The client of the `i`th of several transfers: 3 each, as many as one may have at once. */
const clientOf = (i: number) => `client-${Math.floor(i / 3)}`;

/** All 8 slots are free: 8 transfers open at once and the 9th is refused. Leaves them open. */
function expectAllSlotsFree(server: Server) {
  return Effect.gen(function* () {
    const path = yield* server.link({ path: "hang" });
    const other = yield* server.link({ path: "hang" });
    for (let i = 0; i < 8; i++) expect((yield* server.get(i < 5 ? path : other, {}, clientOf(i))).status).toBe(200);
    expect((yield* server.get(other, {}, "one more")).status).toBe(503);
  });
}

describe("a download link", () => {
  test("the tool gives a link and GET without a bearer token streams the document with safe headers", () =>
    run(
      Effect.gen(function* () {
        const { answer, link, get, downloadLines } = yield* setup({ auth: { authorization: `Bearer ${TOKEN}` } });
        expect(yield* answer({ path: "doc" })).toContain("at most 5 times");
        const res = yield* get(yield* link({ path: "sized" }));
        expect(res.status).toBe(200);
        expect(yield* bodyText(res)).toBe(DOC);
        expectSafeHeaders(res);
        expect(res.headers.get("content-type")).toBe("application/json");
        expect(res.headers.get("content-length")).toBe(String(DOC.length));
        expect(res.headers.get("content-disposition")).toBe('attachment; filename="Gemeente-Zoetermeer-a.json"');
        expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
        expect(res.headers.get("x-attribution")).toBe("Bron: Fake, CC0");
        yield* settled(() => downloadLines().length === 1);
        expect(downloadLines()[0]).toMatch(new RegExp(`source=fake bytes=${DOC.length} ms=\\d+ result=complete$`));
      }),
      { env: { AUTH_TOKEN: TOKEN } },
    ));

  test("the source gets the GET with its key, and a redirect on its own origin is followed", () => {
    const seen: string[] = [];
    const route = source();
    return run(
      Effect.gen(function* () {
        const { link, get } = yield* setup();
        expect(yield* bodyText(yield* get(yield* link({ path: "moved" })))).toBe(DOC);
        expect(seen).toEqual([`GET /moved ${KEY}`, `GET /doc ${KEY}`]);
      }),
      {
        route: (url, call) => {
          seen.push(`${call.method} ${url.pathname} ${call.headers["x-api-key"]}`);
          return route(url, call);
        },
      },
    );
  });

  test.each(["POST", "DELETE"])("a request cast to carry %s and a body gets no link", (method) =>
    run(
      Effect.gen(function* () {
        const { answer } = yield* setup();
        expect(yield* answer({ path: "doc", method })).not.toContain("/download/");
        expect(world().calls).toEqual([]);
      }),
    ));

  test("publicOnly is kept: a link to a loopback address asks nothing and is 502", () =>
    run(
      Effect.gen(function* () {
        const { link, get } = yield* setup();
        const res = yield* get(yield* link({ path: "doc", publicOnly: true, url: "http://127.0.0.1:8123/doc" }));
        expect([res.status, yield* bodyText(res)]).toEqual([502, "The source did not deliver the document."]);
        expect(world().calls).toEqual([]);
      }),
    ));

  test("without PUBLIC_URL the tool says so and /download/ is the ordinary 404", () =>
    runTest(
      Effect.gen(function* () {
        const { answer, get } = yield* setup();
        const body = yield* answer({ path: "doc" });
        expect(body).toContain("not available on this server");
        expect(body).toContain("Read parts with fake_part.");
        expect(body).not.toContain("/download/");
        const res = yield* get(`/download/${NO_CODE}`);
        expect([res.status, yield* bodyText(res)]).toEqual([404, "not found"]);
      }),
      { route: source(), env: { RATE_LIMIT_PER_MIN: "0" } },
    ));

  test("the MCP path still asks for the bearer token while a download works without", () =>
    run(
      Effect.gen(function* () {
        const { send, link, get } = yield* setup({ auth: { authorization: `Bearer ${TOKEN}` } });
        const path = yield* link();
        expect((yield* send(post(INIT))).status).toBe(401);
        expect((yield* get(path)).status).toBe(200);
      }),
      { env: { AUTH_TOKEN: TOKEN } },
    ));
});

describe("a link that does not work", () => {
  test("malformed, unknown, expired and used up all get the same 404", () =>
    run(
      Effect.gen(function* () {
        const { link, get, whole } = yield* setup();
        const unknown = yield* shape(yield* get(`/download/${NO_CODE}`));
        expect([unknown.status, unknown.body]).toEqual([404, GONE]);
        expectSafeHeaders(yield* get(`/download/${NO_CODE}`));
        const path = yield* link();
        const code = path.slice("/download/".length);
        const malformed = ["", code.slice(1), `${code}A`, "%2e", `${code.slice(0, 42)}%2e`, `${code}/x`, "a".repeat(5_000)];
        for (const bad of malformed) expect(yield* shape(yield* get(`/download/${bad}`))).toEqual(unknown);
        for (let i = 0; i < 5; i++) expect(yield* whole(path)).toBe(200);
        expect(yield* shape(yield* get(path))).toEqual(unknown);
        const later = yield* link();
        yield* TestClock.adjust("15 minutes");
        expect(yield* shape(yield* get(later))).toEqual(unknown);
      }),
      { clock: "test" },
    ));

  test("a link works until it is 15 minutes old", () =>
    run(
      Effect.gen(function* () {
        const { link, get } = yield* setup();
        const path = yield* link();
        yield* TestClock.adjust(899_999);
        expect((yield* get(path, { method: "HEAD" })).status).toBe(200);
        yield* TestClock.adjust(1);
        expect((yield* get(path, { method: "HEAD" })).status).toBe(404);
      }),
      { clock: "test" },
    ));

  test.each(["POST", "PUT", "DELETE", "OPTIONS"])("%s is 405, whether the code works or not", (method) =>
    run(
      Effect.gen(function* () {
        const { link, get } = yield* setup();
        for (const path of [yield* link(), `/download/${NO_CODE}`, "/download/x"]) {
          const res = yield* get(path, { method });
          expect(res.status).toBe(405);
          expect(res.headers.get("allow")).toBe("GET, HEAD");
          expectSafeHeaders(res);
        }
        expect(world().calls).toEqual([]);
      }),
    ));

  test("HEAD gives the headers, no body, and costs neither the source nor a download", () =>
    run(
      Effect.gen(function* () {
        const { link, get, whole } = yield* setup();
        const path = yield* link();
        for (let i = 0; i < 10; i++) {
          const res = yield* get(path, { method: "HEAD" });
          expect(res.status).toBe(200);
          expect(res.body).toBeNull();
          expectSafeHeaders(res);
          expect(res.headers.get("content-type")).toBe("application/json");
          expect(res.headers.get("content-disposition")).toBe('attachment; filename="Gemeente-Zoetermeer-a.json"');
          expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
          expect(res.headers.get("x-attribution")).toBe("Bron: Fake, CC0");
          expect(res.headers.get("content-length")).toBeNull();
        }
        expect(world().calls).toEqual([]);
        for (let i = 0; i < 5; i++) expect(yield* whole(path)).toBe(200);
        expect((yield* get(path)).status).toBe(404);
      }),
    ));

  test("two requests at once for the last download: one gets it, one the 404", () =>
    run(
      Effect.gen(function* () {
        const { link, get } = yield* setup();
        const path = yield* link();
        for (let i = 0; i < 4; i++) yield* bodyText(yield* get(path));
        const both = yield* Effect.all([get(path), get(path)], { concurrency: 2 });
        expect(both.map((r) => r.status).sort()).toEqual([200, 404]);
      }),
    ));
});

describe("limits", () => {
  test("a declared size over the maximum is 502", () =>
    run(
      Effect.gen(function* () {
        const { link, get, downloadLines } = yield* setup();
        const res = yield* get(yield* link({ path: "big" }));
        expect([res.status, yield* bodyText(res)]).toEqual([502, "The document is larger than this server passes on."]);
        yield* settled(() => downloadLines().length === 1);
        expect(downloadLines()[0]).toContain("bytes=0");
        expect(downloadLines()[0]).toContain("result=refused status=200");
      }),
    ));

  test("an undeclared size over the maximum breaks the body off", () =>
    run(
      Effect.gen(function* () {
        const server = yield* setup();
        const res = yield* server.get(yield* server.link({ path: "endless" }));
        expect(res.status).toBe(200);
        const read = yield* Effect.promise(() => res.text().then(() => "complete", (e: unknown) => String(e)));
        expect(read).toBe("undefined");
        yield* settled(() => server.downloadLines().length === 1);
        expect(server.downloadLines()[0]).toContain("bytes=10000");
        expect(server.downloadLines()[0]).toEndWith("result=refused");
        yield* expectAllSlotsFree(server);
      }),
    ));

  test("a client that cancels halfway cancels the source and frees its slot", () => {
    const bodies: SourceBody[] = [];
    return run(
      Effect.gen(function* () {
        const server = yield* setup();
        const paths = [yield* server.link({ path: "hang" }), yield* server.link({ path: "hang" })];
        for (let i = 0; i < 9; i++) {
          const res = yield* server.get(paths[i < 5 ? 0 : 1] ?? "");
          expect(res.status).toBe(200);
          const reader = res.body?.getReader();
          yield* Effect.promise(async () => void (await reader?.read()));
          yield* Effect.promise(async () => void (await reader?.cancel()));
          yield* settled(() => server.downloadLines().length === i + 1 && bodies[i]?.cancelled === true);
          expect(server.downloadLines()[i]).toContain("bytes=5 ");
          expect(server.downloadLines()[i]).toEndWith("result=interrupted");
        }
        expect(server.downloadLines().length).toBe(9);
      }),
      { route: source(bodies) },
    );
  });

  test("a client that leaves before the source answered stops the exchange and frees the slot", () =>
    run(
      Effect.gen(function* () {
        const state = world();
        const app = yield* setup();
        const gone = new AbortController();
        const request = app.get(yield* app.link({ path: "silent" }), { signal: gone.signal });
        yield* Effect.forkChild(request);
        yield* settled(() => state.calls.length === 1);
        gone.abort();
        yield* settled(() => app.downloadLines().length === 1);
        expect(state.calls[0]?.signal?.aborted).toBe(true);
        expect(app.downloadLines()[0]).toEndWith("result=interrupted");
        yield* expectAllSlotsFree(app);
        expect(app.downloadLines().length).toBe(1);
      }),
    ));

  test("a ninth transfer is 503 without costing a download, and the time limit frees the slots", () => {
    const bodies: SourceBody[] = [];
    return run(
      Effect.gen(function* () {
        const server = yield* setup();
        const paths = [yield* server.link({ path: "hang" }), yield* server.link({ path: "hang" })];
        const open: Response[] = [];
        for (let i = 0; i < 8; i++) open.push(yield* server.get(paths[i < 5 ? 0 : 1] ?? "", {}, clientOf(i)));
        for (let i = 0; i < 4; i++) {
          const busy = yield* server.get(paths[1] ?? "", {}, "one more");
          expect([busy.status, busy.headers.get("retry-after")]).toEqual([503, "30"]);
          expectSafeHeaders(busy);
        }
        yield* TestClock.adjust(299_999);
        expect(server.downloadLines()).toEqual([]);
        yield* TestClock.adjust(1);
        yield* settled(() => server.downloadLines().length === 8);
        expect(server.downloadLines().every((l) => l.endsWith('result="time limit"'))).toBe(true);
        expect(bodies.every((b) => b.cancelled)).toBe(true);
        // the body fails on its next pull, so what arrived never looks complete
        const read = yield* passedOn(Effect.promise(() => (open[0] as Response).text().then(() => "complete", (e: unknown) => String(e))));
        expect(read).toBe("undefined");
        // the second code has used 3: the four refusals cost it nothing
        for (let i = 0; i < 2; i++) expect((yield* server.get(paths[1] ?? "")).status).toBe(200);
        expect((yield* server.get(paths[1] ?? "")).status).toBe(404);
        expect(server.downloadLines().length).toBe(8);
      }),
      { route: source(bodies), clock: "test" },
    );
  });

  test("a fourth transfer at once of one client is 429 without costing a download; others go on", () => {
    const bodies: SourceBody[] = [];
    return run(
      Effect.gen(function* () {
        const server = yield* setup();
        const hang = yield* server.link({ path: "hang" });
        const doc = yield* server.link();
        for (let i = 0; i < 3; i++) expect((yield* server.get(hang, {}, "a")).status).toBe(200);
        for (let i = 0; i < 6; i++) {
          const over = yield* server.get(doc, {}, "a");
          expect([over.status, over.headers.get("retry-after"), yield* bodyText(over)]).toEqual([
            429,
            "30",
            "Too many downloads at once from your address. Try again in 30 seconds.",
          ]);
          expectSafeHeaders(over);
        }
        expect((yield* server.get(doc, { method: "HEAD" }, "a")).status).toBe(200);
        // the refusals spent nothing: the other client gets all five downloads of the link
        for (let i = 0; i < 5; i++) expect(yield* server.whole(doc, "b")).toBe(200);
        yield* TestClock.adjust(DOWNLOAD.transferMs);
        yield* settled(() => server.downloadLines().length === 8);
        // all ended: the client may have three again, and not four
        const again = yield* server.link({ path: "hang" });
        for (let i = 0; i < 3; i++) expect((yield* server.get(again, {}, "a")).status).toBe(200);
        expect((yield* server.get(again, {}, "a")).status).toBe(429);
      }),
      { route: source(bodies), clock: "test" },
    );
  });

  test("one transfer that ends makes room for one more of the same client", () =>
    run(
      Effect.gen(function* () {
        const server = yield* setup();
        const hang = yield* server.link({ path: "hang" });
        const doc = yield* server.link();
        for (let i = 0; i < 2; i++) expect((yield* server.get(hang, {}, "a")).status).toBe(200);
        const third = yield* server.get(doc, {}, "a");
        expect(yield* bodyText(third)).toBe(DOC);
        yield* settled(() => server.downloadLines().length === 1);
        expect((yield* server.get(hang, {}, "a")).status).toBe(200);
        expect((yield* server.get(hang, {}, "a")).status).toBe(429);
      }),
    ));

  test("the 21st request of a client in a minute is 429, unknown codes not counted and other clients not held up", () =>
    run(
      Effect.gen(function* () {
        const { link, get } = yield* setup();
        const path = yield* link();
        for (let i = 0; i < 25; i++) expect((yield* get(`/download/${NO_CODE}`, {}, "a")).status).toBe(404);
        for (let i = 0; i < 20; i++) expect((yield* get(path, { method: "HEAD" }, "a")).status).toBe(200);
        const limited = yield* get(path, {}, "a");
        expect(limited.status).toBe(429);
        expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
        expectSafeHeaders(limited);
        expect((yield* get(path, {}, "b")).status).toBe(200);
      }),
      { clock: "test" },
    ));

  test("downloads go through the source's throttle", () => {
    const starts: number[] = [];
    let clock: Clock.Clock | undefined;
    const route = source();
    return run(
      Effect.gen(function* () {
        const { link, get } = yield* setup();
        const path = yield* drive(link({ path: "doc", perSecond: 1 }));
        clock = yield* Clock.Clock;
        const all = yield* drive(Effect.all([get(path), get(path), get(path)], { concurrency: 3 }));
        expect(all.map((r) => r.status)).toEqual([200, 200, 200]);
        expect(starts.length).toBe(3);
        expect((starts[1] ?? 0) - (starts[0] ?? 0)).toBeGreaterThanOrEqual(1000);
        expect((starts[2] ?? 0) - (starts[1] ?? 0)).toBeGreaterThanOrEqual(1000);
      }),
      {
        clock: "test",
        route: (url, call) => {
          starts.push(clock?.currentTimeMillisUnsafe() ?? 0);
          return route(url, call);
        },
      },
    );
  });
});

describe("a source that fails", () => {
  const FAILED = "The source did not deliver the document.";
  const BUSY = "The source is busy or unavailable. Try again later.";
  const LATE = "The source did not answer in time.";

  test.each<[string, Args, number, string, string | null, string]>([
    ["500", { path: "500" }, 502, FAILED, null, "result=status status=500"],
    ["429", { path: "429" }, 503, BUSY, "30", "result=status status=429"],
    ["no answer within the route timeout", { path: "silent" }, 504, LATE, null, "result=timeout"],
    ["no answer within 60 seconds", { path: "silent", timeoutMs: 600_000 }, 504, LATE, null, "result=deadline"],
    ["an HTML page", { path: "html" }, 502, FAILED, null, "result=refused"],
    ["an XHTML page", { path: "xhtml" }, 502, FAILED, null, "result=refused"],
    ["a redirect to another origin", { path: "away" }, 502, FAILED, null, "result=refused status=302"],
  ])("%s", (_name, args, status, body, retryAfter, result) =>
    run(
      Effect.gen(function* () {
        const state = world();
        const app = yield* setup();
        const res = yield* drive(app.get(yield* drive(app.link(args))));
        expect([res.status, yield* bodyText(res), res.headers.get("retry-after")]).toEqual([status, body, retryAfter]);
        expectSafeHeaders(res);
        expect(res.headers.get("content-disposition")).toBeNull();
        expect(state.calls.length).toBe(1);
        yield* settled(() => app.downloadLines().length === 1);
        expect(app.downloadLines()[0]).toEndWith(result);
      }),
      { clock: "test" },
    ));

  test("a throttle queue that is too long is 503", () =>
    run(
      Effect.gen(function* () {
        const app = yield* setup();
        const path = yield* drive(app.link({ path: "doc", crawl: true }));
        expect(yield* bodyText(yield* drive(app.get(path)))).toBe(DOC);
        const res = yield* drive(app.get(path));
        expect([res.status, yield* bodyText(res), res.headers.get("retry-after")]).toEqual([503, BUSY, "30"]);
        yield* settled(() => app.downloadLines().length === 2);
        expect(app.downloadLines()[1]).toEndWith("result=overloaded");
      }),
      { clock: "test" },
    ));

  test("a bug on the way is a 500 that says and logs nothing of it, and the slot comes back", () => {
    const lines: string[] = [];
    return run(
      Effect.gen(function* () {
        const app = yield* setup({ lines, level: "debug" });
        const res = yield* app.get(yield* app.link({ path: "moved", crash: true }));
        expect([res.status, yield* bodyText(res)]).toEqual([500, "internal error"]);
        expectSafeHeaders(res);
        yield* settled(() => app.downloadLines().length === 1);
        expect(app.downloadLines()[0]).toEndWith("result=error");
        expect(lines.find((l) => l.includes(" ERROR "))).toEndWith("download failed error=TypeError");
        expect(lines.join("\n")).not.toContain(KEY);
        expect(lines.join("\n")).not.toContain("api.example.org");
        yield* expectAllSlotsFree(app);
        expect(app.downloadLines().length).toBe(1);
      }),
    );
  });

  test("one download is one request: a 503 is not retried", () =>
    run(
      Effect.gen(function* () {
        const app = yield* setup();
        const path = yield* drive(app.link({ path: "503", silentOnRetries: true }));
        expect((yield* drive(app.get(path))).status).toBe(502);
        expect(world().calls.length).toBe(1);
      }),
      { clock: "test" },
    ));

  test("failed downloads do not open the breaker of the source's tools", () =>
    run(
      Effect.gen(function* () {
        const app = yield* setup();
        const path = yield* drive(app.link({ path: "500" }));
        const other = yield* app.link({ path: "500" });
        for (let i = 0; i < 5; i++) expect((yield* app.get(path)).status).toBe(502);
        // as a tool asks: the source's own breaker key
        const tool = yield* Upstream.use((u) => u.text({ source: "fake", url: "https://api.example.org/doc" }));
        expect(tool).toBe(DOC);
        expect((yield* app.get(other)).status).toBe(503);
        expect(world().calls.length).toBe(6);
      }),
      { clock: "test" },
    ));

  test("five failures open the breaker of the source's downloads: 503 until it closes again, and the slots are all free", () =>
    run(
      Effect.gen(function* () {
        const state = world();
        const app = yield* setup();
        const path = yield* drive(app.link({ path: "500" }));
        const other = yield* app.link({ path: "500" });
        for (let i = 0; i < 5; i++) expect((yield* app.get(path)).status).toBe(502);
        const open = yield* app.get(other);
        expect([open.status, yield* bodyText(open), open.headers.get("retry-after")]).toEqual([503, BUSY, "30"]);
        expect(state.calls.length).toBe(5);
        yield* settled(() => app.downloadLines().length === 6);
        expect(app.downloadLines()[5]).toEndWith("result=unavailable");
      }),
      { clock: "test" },
    ));
});

describe("what never leaves the server", () => {
  test("no key, code or source URL in a log line, a header or an error body", () => {
    const lines: string[] = [];
    return run(
      Effect.gen(function* () {
        const app = yield* setup({ lines, level: "debug" });
        const codes: string[] = [];
        const seen: string[] = [];
        for (const path of ["doc", "500", "429", "html", "away", "big", "endless", "silent"]) {
          const link = yield* drive(app.link({ path }));
          codes.push(link.slice("/download/".length));
          const res = yield* drive(app.get(link));
          const body = yield* passedOn(Effect.promise(() => res.text().catch((e: unknown) => String(e))));
          seen.push(JSON.stringify([...res.headers]), res.status === 200 ? "" : body);
        }
        const stripped = yield* app.get(`/dutch-data/download/${codes[0]}`);
        expect(stripped.status).toBe(404);
        seen.push(yield* bodyText(stripped), (yield* shape(yield* app.get(`/DownLoad/${codes[0]}`))).body);
        yield* settled(() => app.downloadLines().length === 8);
        const answers = seen.join("\n");
        const log = lines.join("\n");
        for (const secret of [KEY, "api.example.org", "elsewhere.example.org"]) {
          expect(answers).not.toContain(secret);
          expect(log).not.toContain(secret);
        }
        for (const code of codes) {
          expect(answers).not.toContain(code);
          expect(log).not.toContain(code);
        }
        expect(log).toContain("path=/dutch-data/download/<code>");
        expect(log).toContain("path=/DownLoad/<code>");
      }),
      { clock: "test" },
    );
  });
});

describe("a source that echoes the key it was sent", () => {
  const seen: string[] = [];
  /** 200 with the request's own headers, as an echo or debug route does; 401 with them for `/refused`. */
  const echo: Route = (url, call) => {
    seen.push(call.headers["x-api-key"] ?? "");
    return text(JSON.stringify({ headers: call.headers }), url.pathname === "/refused" ? 401 : 200, "application/json");
  };

  const keyedRun = <A, E>(effect: Effect.Effect<A, E, TestServices>) => run(effect, { route: echo, env: { RDW_APP_TOKEN: KEY, LOG_LEVEL: "debug" } });

  test("in a 200 body the downloader gets * in place of the key", () => {
    seen.length = 0;
    return keyedRun(
      Effect.gen(function* () {
        const { link, get } = yield* setup();
        const body = yield* bodyText(yield* get(yield* link({ path: "echo", keyed: true })));
        expect(seen).toEqual([KEY]);
        expect(body).not.toContain(KEY);
        expect(JSON.parse(body).headers["x-api-key"]).toBe("*".repeat(KEY.length));
      }),
    );
  });

  test("in a 401 body: 502, and no key in the answer or the log", () => {
    seen.length = 0;
    return keyedRun(
      Effect.gen(function* () {
        const { link, get, lines, downloadLines } = yield* setup({ level: "debug" });
        const res = yield* get(yield* link({ path: "refused", keyed: true }));
        expect([res.status, yield* bodyText(res)]).toEqual([502, "The source did not deliver the document."]);
        expect(seen).toEqual([KEY]);
        yield* settled(() => downloadLines().length === 1);
        expect(lines.join("\n")).not.toContain(KEY);
      }),
    );
  });
});

describe("download paths", () => {
  test.each([
    ["/download/abc", true],
    ["/download/", true],
    ["/download", false],
    ["/downloads/abc", false],
    ["/x/download/abc", false],
    ["/Download/abc", false],
  ])("isDownloadPath %s → %p", (path, expected) => {
    expect(isDownloadPath(path)).toBe(expected);
  });

  test.each([
    [`/download/${NO_CODE}`, "/download/<code>"],
    ["/download/short", "/download/<code>"],
    ["/pre/fix/download/abc/def", "/pre/fix/download/<code>"],
    ["/DOWNLOAD/abc", "/DOWNLOAD/<code>"],
    [`/dutch-data%2Fdownload%2F${NO_CODE}`, "/dutch-data%2Fdownload%<code>"],
    [`//${NO_CODE}x`, "//<code>"],
    [`boom at /download/${NO_CODE} (again)`, "boom at /download/<code> (again)"],
    ["a".repeat(42), "a".repeat(42)],
    ["/healthz", "/healthz"],
  ])("redactCodes %s", (input, expected) => {
    expect(redactCodes(input)).toBe(expected);
  });
});

/** `downloadServer` on a stub `Upstream`: endings that no real source can be made to produce. */
describe("the route on a stub upstream", () => {
  const BUG = `bug at https://api.example.org/doc with ${KEY}`;
  const stub = (open: Effect.Effect<Opened, unknown>) => downloadServer(BASE, { open: () => open } as unknown as Context.Service.Shape<typeof Upstream>);
  const opened = (body: Opened["body"]): Opened => ({ contentType: "application/json", length: undefined, body });
  const WHOLE = stub(Effect.sync(() => opened(Stream.make(new TextEncoder().encode(DOC)))));
  const d: Downloadable = {
    request: { source: "fake", url: "https://api.example.org/doc", throttle: { key: "fake", perSecond: 1, window: { max: 2, ms: 3 } } },
    filename: "doc.json",
    licence: "Bron: Fake, CC0",
  };
  const link = (server: DownloadServer, offered = d) =>
    Effect.map(server.downloads.offer(offered), (o) => (o._tag === "link" ? o.url.slice(BASE.length) : ""));
  // the body runs with the test's clock, as it does in the app
  const serve = (server: DownloadServer, path: string, client = "client") =>
    Effect.flatMap(Effect.context<never>(), (context) =>
      Effect.map(server.serve(HttpServerRequest.fromWeb(new Request(`http://localhost${path}`)), path, client), (r) => HttpServerResponse.toWeb(r, { context })),
    );

  /** Run with the log lines caught; the TestClock drives expiry. */
  function stubRun(effect: (lines: string[]) => Effect.Effect<void, unknown, Scope.Scope>): Promise<void> {
    const lines: string[] = [];
    const log = Logger.make(({ message, cause, fiber }) => {
      const annotations = JSON.stringify(fiber.getRef(References.CurrentLogAnnotations));
      lines.push(`${String(message)} ${annotations} ${cause.reasons.length ? Cause.pretty(cause) : ""}`);
    });
    return Effect.runPromise(Effect.scoped(effect(lines)).pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), Logger.layer([log])))));
  }

  const results = (lines: string[]) => lines.filter((l) => l.startsWith("download {")).map((l) => /"result":"([^"]*)"/.exec(l)?.[1]);
  const quiet = (lines: string[]) => {
    expect(lines.join("\n")).not.toContain(KEY);
    expect(lines.join("\n")).not.toContain("api.example.org");
  };

  test("a source that breaks off is passed on 50 ms later; the place and the log line do not wait for that", () =>
    stubRun((lines) =>
      Effect.gen(function* () {
        const broken = new UpstreamError({ source: "fake", status: 0, message: "broke off", reason: "network" });
        const server = stub(Effect.sync(() => opened(Stream.fail(broken))));
        const path = yield* link(server);
        let ended = false;
        const res = yield* serve(server, path);
        const body = yield* Effect.forkChild(
          Effect.promise(() => res.text().then(() => "complete", (e: unknown) => String(e))).pipe(Effect.tap(() => Effect.sync(() => void (ended = true)))),
        );
        // logged by the transfer's own scope, which also gives the place back
        yield* settled(() => results(lines).length === 1);
        expect(results(lines)).toEqual(["network"]);
        yield* TestClock.adjust(49);
        yield* turns(20);
        expect(ended).toBe(false);
        yield* TestClock.adjust(1);
        expect(yield* Fiber.join(body)).toBe("undefined");
      }),
    ));

  test("a body that dies is an error without its text, logged as one", () =>
    stubRun((lines) =>
      Effect.gen(function* () {
        const server = stub(Effect.sync(() => opened(Stream.die(new Error(BUG)))));
        const path = yield* link(server);
        // a scope per request: closing it is what logs the line
        const read = yield* Effect.scoped(
          Effect.flatMap(serve(server, path), (res) => passedOn(Effect.promise(() => res.text().then(() => "complete", (e: unknown) => String(e))))),
        );
        expect(read).toBe("undefined");
        expect(results(lines)).toEqual(["error"]);
        quiet(lines);
      }),
    ));

  test("a defect mixed with an interrupt on the way is still the fixed 500", () =>
    stubRun((lines) =>
      Effect.gen(function* () {
        const server = stub(Effect.failCause(Cause.combine(Cause.interrupt(), Cause.die(new TypeError(BUG)))));
        const res = yield* serve(server, yield* link(server));
        expect([res.status, yield* bodyText(res)]).toEqual([500, "internal error"]);
        expectSafeHeaders(res);
        quiet(lines);
      }),
    ));

  test("a ToolTimeout is 504", () =>
    stubRun((lines) =>
      Effect.gen(function* () {
        const server = stub(Effect.fail(new ToolTimeout({ tool: "download", seconds: 60 })));
        const res = yield* serve(server, yield* link(server));
        expect([res.status, yield* bodyText(res)]).toEqual([504, "The source did not answer in time."]);
        yield* settled(() => results(lines).length === 1);
        expect(results(lines)).toEqual(["timeout"]);
      }),
    ));

  test("one code past the limit evicts the oldest, and only that one", () =>
    stubRun(() =>
      Effect.gen(function* () {
        const server = WHOLE;
        const first = yield* link(server);
        const second = yield* link(server);
        for (let i = 2; i < DOWNLOAD.maxCodes + 1; i++) yield* link(server);
        expect((yield* serve(server, first)).status).toBe(404);
        expect(yield* bodyText(yield* serve(server, second))).toBe(DOC);
      }),
    ));

  test("a new offer drops the expired codes", () =>
    stubRun(() =>
      Effect.gen(function* () {
        const server = stub(Effect.sync(() => opened(Stream.empty)));
        const old = yield* link(server);
        yield* TestClock.adjust(DOWNLOAD.ttlMs);
        yield* link(server);
        // back before its expiry: only a code that is still stored would answer
        yield* TestClock.setTime(0);
        expect((yield* serve(server, old)).status).toBe(404);
      }),
    ));

  test("offer dies on a field it would have to drop", () =>
    stubRun(() =>
      Effect.gen(function* () {
        const extra = { ...d, request: { ...d.request, method: "POST", body: "x" } };
        const exit = yield* Effect.exit(WHOLE.downloads.offer(extra));
        expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
      }),
    ));

  test("the whole throttle is kept, its window too", () => {
    let asked: unknown;
    const server = downloadServer(BASE, {
      open: (spec: { throttle: unknown }) => Effect.sync(() => ((asked = spec.throttle), opened(Stream.empty))),
    } as unknown as Context.Service.Shape<typeof Upstream>);
    const window = { max: 2, ms: 3 };
    const offered = { ...d, request: { ...d.request, throttle: { key: "fake", perSecond: 1, window } } };
    return stubRun(() =>
      Effect.gen(function* () {
        const path = yield* link(server, offered);
        window.max = 99;
        yield* serve(server, path);
        expect(asked).toEqual({ key: "fake", perSecond: 1, window: { max: 2, ms: 3 } });
      }),
    );
  });
});

const PART = 64 * 1024;

/** `rows` numbered lines, so that a part in the wrong place shows. */
function tableText(rows: number): string {
  return Array.from({ length: rows }, (_, i) => `${i};Gemeente ${i};1,5\r\n`).join("");
}

/** A tool that writes a table of its own; `fake_sneaky` does the same without `exportsTable`. */
function tableTool(name: string, exportsTable: boolean) {
  return defineTool({
    name,
    description: "Fake.",
    parameters: Schema.Struct({ rows: intDefault("Rows.", 10), keuze: optStr("A selection.") }),
    readOnly: true,
    ...(exportsTable ? { exportsTable: true as const } : {}),
    handler: (input) =>
      Effect.gen(function* () {
        const downloads = yield* Downloads;
        if (downloads.mode !== "link") return { mode: downloads.mode };
        const file = { source: "fake", filename: "geheime-tabel.csv", licence: "Bron: Fake, CC BY 4.0" };
        const offer = yield* downloads.offerFile(file, (add) => add(tableText(input.rows)));
        return { bestand: wholeDocument(offer, file, { parts: "", cli: "" }) };
      }),
  });
}

const TABLES: Source = { ...FAKE, tools: [tableTool("fake_table", true), tableTool("fake_sneaky", false)] };

/** A folder of the test for the files of one app, removed when the test ends; every file must be closed by then. */
async function withFolder(body: (folder: TestFolder) => Promise<void>): Promise<void> {
  const folder = testFolder();
  try {
    await body(folder);
    expect(folder.allClosed()).toBe(true);
    expect(folder.left()).toEqual([]);
  } finally {
    folder.remove();
  }
}

function tableSetup(folder: TestFolder, lines: string[] = [], send?: (send: Send) => Send) {
  return Effect.gen(function* () {
    const inMemory = yield* app([TABLES], lines, "info", { dir: folder.dir, fs: folder.fs });
    const ask = send ? send(inMemory.send) : inMemory.send;
    const headers = yield* session(ask, INIT.params.protocolVersion);
    const answer = (args: { rows?: number; keuze?: string } = {}, name = "fake_table") =>
      Effect.gen(function* () {
        const call = { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } };
        const result = (yield* messages(yield* ask(post(call, headers))))[0]?.result;
        return (result?.content as Array<{ text: string }>)[0]?.text ?? "";
      });
    const link = (rows: number, keuze?: string) =>
      Effect.map(answer({ rows, ...(keuze ? { keuze } : {}) }), (body) => {
        const url = /https:\/\/mcp\.example\.org\/dutch-data(\/download\/[A-Za-z0-9_-]{43})/.exec(body);
        if (!url?.[1]) throw new Error(`no link in ${body}`);
        return url[1];
      });
    const get = (path: string, init: RequestInit = {}) => inMemory.send(new Request(`http://localhost${path}`, init));
    const downloadLines = () => lines.filter((l) => l.includes(" INFO download "));
    return { answer, link, get, downloadLines };
  });
}

/** The rest of a body that a reader has begun. */
type Reader = { read(): Promise<{ done: boolean; value?: Uint8Array | undefined }> };

function drain(reader: Reader, parts: Uint8Array[] = []): Effect.Effect<string> {
  return Effect.promise(async () => {
    for (let next = await reader.read(); !next.done && next.value; next = await reader.read()) parts.push(next.value);
    return Buffer.concat(parts).toString();
  });
}

const cut = (res: Response) => Effect.promise(() => res.text().then(() => "complete", (e: unknown) => String(e)));

describe("a link to a table the tool wrote", () => {
  // several parts of 64 kB
  const ROWS = 12_000;
  const TABLE = tableText(ROWS);

  test("the whole way: the tool writes, the link gives the bytes, the file closes after the fifth download", () =>
    withFolder((folder) =>
      run(
        Effect.gen(function* () {
          const { answer, link, get, downloadLines } = yield* tableSetup(folder);
          expect(yield* answer({ rows: 2 })).toContain(`bytes: ${Buffer.byteLength(tableText(2))}`);
          const path = yield* link(ROWS);
          for (let i = 0; i < 5; i++) {
            const head = yield* get(path, { method: "HEAD" });
            expect([head.status, head.headers.get("content-length"), head.body]).toEqual([200, String(Buffer.byteLength(TABLE)), null]);
            const res = yield* get(path);
            expect([res.status, res.headers.get("content-length")]).toEqual([200, String(Buffer.byteLength(TABLE))]);
            expectSafeHeaders(res);
            expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
            expect(yield* bodyText(res)).toBe(TABLE);
          }
          expect((yield* get(path)).status).toBe(404);
          yield* settled(() => downloadLines().length === 5 && folder.log.closes === 1);
          expect(world().calls).toEqual([]);
        }),
      ),
    ));

  test("two slow downloads at the same time are each whole, and one that stops half-way leaves the other so", () =>
    withFolder((folder) =>
      run(
        Effect.gen(function* () {
          const { link, get, downloadLines } = yield* tableSetup(folder);
          const path = yield* link(ROWS);
          const pair = () => Effect.forEach([0, 1], () => Effect.map(get(path), (res) => (res.body as ReadableStream<Uint8Array>).getReader()));
          const [a, b] = yield* pair();
          if (!a || !b) throw new Error("no readers");
          const first = yield* Effect.promise(() => a.read());
          expect(yield* drain(b)).toBe(TABLE);
          expect(yield* drain(a, first.value ? [first.value] : [])).toBe(TABLE);
          const [leaving, staying] = yield* pair();
          if (!leaving || !staying) throw new Error("no readers");
          yield* Effect.promise(async () => void (await leaving.read()));
          yield* Effect.promise(() => leaving.cancel());
          expect(yield* drain(staying)).toBe(TABLE);
          yield* settled(() => downloadLines().length === 4);
          expect(downloadLines().filter((l) => l.endsWith("result=complete")).length).toBe(3);
          expect(downloadLines().filter((l) => l.endsWith("result=interrupted")).length).toBe(1);
          // one download is left: the file is still open
          expect(folder.log.closes).toBe(0);
        }),
      ),
    ));

  test("a client that stops reading ends at the time limit and lets go", () =>
    withFolder((folder) =>
      run(
        Effect.gen(function* () {
          const { link, get, downloadLines } = yield* tableSetup(folder);
          const path = yield* link(ROWS);
          for (let i = 0; i < 4; i++) yield* bodyText(yield* get(path));
          // the last use: only this transfer holds the file now
          const res = yield* get(path);
          yield* settled(() => downloadLines().length === 4);
          expect(folder.log.closes).toBe(0);
          yield* TestClock.adjust(DOWNLOAD.transferMs);
          yield* settled(() => downloadLines().length === 5 && folder.log.closes === 1);
          expect(downloadLines()[4]).toEndWith('result="time limit"');
          expect(yield* passedOn(cut(res))).toBe("undefined");
        }),
        { clock: "test" },
      ),
    ));

  test("the log line says that it was a file, and nothing of its name, its code or the selection", () =>
    withFolder((folder) => {
      const lines: string[] = [];
      return run(
        Effect.gen(function* () {
          const { link, get, downloadLines } = yield* tableSetup(folder, lines);
          const path = yield* link(3, "geheime-keuze");
          yield* bodyText(yield* get(path));
          yield* settled(() => downloadLines().length === 1);
          expect(downloadLines()[0]).toMatch(new RegExp(`source=fake kind=file bytes=${Buffer.byteLength(tableText(3))} ms=\\d+ result=complete$`));
          const log = lines.join("\n");
          for (const secret of [path.slice("/download/".length), "geheime-tabel", "geheime-keuze"]) expect(log).not.toContain(secret);
        }),
      );
    }));

  test("a tool without exportsTable gets no file", () =>
    withFolder((folder) =>
      run(
        Effect.gen(function* () {
          const { answer } = yield* tableSetup(folder);
          expect(yield* answer({}, "fake_sneaky")).toBe("Internal error while running the tool.");
          expect(folder.log.opens).toBe(0);
        }),
      ),
    ));

  test("without links, on serve and on stdio, nothing is written", () =>
    withFolder(async (folder) => {
      let made = 0;
      folder.hooks.mkdtemp = () => Promise.reject(new Error(`a folder was made (${++made})`));
      await runTest(
        Effect.gen(function* () {
          const { answer } = yield* tableSetup(folder);
          expect(yield* answer()).toBe("mode: off");
          const stdio = yield* runTool(tableTool("fake_table", true), {}, { decode: true, deadline: false, format: "toon" });
          expect(stdio.text).toBe("mode: local");
        }),
        { env: { RATE_LIMIT_PER_MIN: "0" } },
      );
      expect(made).toBe(0);
    }));
});

/** A real server of the platform on a free port: what only it can show of a file, its length and a cut body. */
describe("a file on a real server", () => {
  const serving = (folder: TestFolder, body: (server: Effect.Success<ReturnType<typeof tableSetup>>, url: string) => Effect.Effect<void, unknown, TestServices>) =>
    run(
      Effect.gen(function* () {
        const config = yield* AppConfig;
        const platform = yield* Effect.promise(() => loadPlatform());
        const served = HttpRouter.serve(httpApp(config, [TABLES], { dir: folder.dir, fs: folder.fs }), { disableLogger: true, disableListenLog: true });
        const built = yield* Layer.build(served.pipe(Layer.provideMerge(platform.httpServer({ host: "127.0.0.1", port: 0 })))).pipe(Effect.orDie);
        const { address } = Context.get(built, HttpServer.HttpServer);
        const url = `http://127.0.0.1:${"port" in address ? address.port : 0}`;
        const send: Send = (req) => Effect.promise(() => fetch(new Request(req.url.replace("http://localhost", url), req)));
        yield* body(yield* tableSetup(folder, [], () => send), url);
      }),
    );

  test("HEAD has the length and the whole file arrives; a file that gives fewer bytes is cut", () =>
    withFolder((folder) =>
      serving(folder, ({ link }, url) =>
        Effect.gen(function* () {
          const table = tableText(30_000);
          const size = String(Buffer.byteLength(table));
          const address = `${url}${yield* link(30_000)}`;
          const head = yield* Effect.promise(() => fetch(address, { method: "HEAD" }));
          expect([head.status, head.headers.get("content-length")]).toEqual([200, size]);
          const whole = yield* Effect.promise(() => fetch(address));
          // Bun announces no length for a body that is read as it goes
          expect([null, size]).toContain(whole.headers.get("content-length"));
          expect(yield* bodyText(whole)).toBe(table);
          folder.hooks.read = (real, buffer, offset, length, position) => (position > PART ? Promise.resolve({ bytesRead: 0, buffer }) : real(buffer, offset, length, position));
          const short = yield* Effect.promise(() => fetch(address).then((res) => res.text().then(() => "complete", () => "cut")));
          expect(short).toBe("cut");
        }),
      ),
    ));
});

describe("two clients over the HTTP app", () => {
  /** The makers that have started, and what lets them all go on. */
  function held() {
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    const state = { asked: 0, release: () => release() };
    const tool = defineTool({
      name: "fake_slow",
      description: "Fake.",
      parameters: Schema.Struct({}),
      readOnly: true,
      exportsTable: true,
      handler: () =>
        Effect.gen(function* () {
          const downloads = yield* Downloads;
          const file = { source: "fake", filename: "table.csv", licence: "Bron: Fake, CC BY 4.0" };
          state.asked++;
          const offer = yield* downloads.offerFile(file, (add) => Effect.andThen(Effect.promise(() => released), add("a")));
          return { bestand: wholeDocument(offer, file, { parts: "", cli: "" }) };
        }),
    });
    return { state, tool };
  }

  /** The app with both tools, and a call of one of them by the client at `ip`, as its proxy names it. */
  function setup(folder: TestFolder, limits: Partial<FileLimits> = {}) {
    return Effect.gen(function* () {
      const { state, tool } = held();
      const { send } = yield* app([TABLES, { ...FAKE, id: "slow", tools: [tool] }], [], "info", { dir: folder.dir, fs: folder.fs, limits });
      const headers = yield* session(send, INIT.params.protocolVersion);
      const call = (ip: string, name = "fake_table") =>
        Effect.gen(function* () {
          const body = { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: {} } };
          const result = (yield* messages(yield* send(post(body, { ...headers, "x-forwarded-for": ip }))))[0]?.result;
          return (result?.content as Array<{ text: string }>)[0]?.text ?? "";
        });
      const link = (ip: string) => Effect.map(call(ip), (text) => /\/download\/[A-Za-z0-9_-]{43}/.exec(text)?.[0] ?? "no link");
      const head = (path: string) => Effect.map(send(new Request(`http://localhost${path}`, { method: "HEAD" })), (res) => res.status);
      return { state, call, link, head };
    });
  }

  const BUSY_TEXT = "The server is busy making other files.";
  const trusted = { env: { TRUST_PROXY: "true", RATE_LIMIT_PER_MIN: "0" } };
  const untrusted = { env: { RATE_LIMIT_PER_MIN: "0" } };

  /** Four links: one of the first client, then three of the second. Their status afterwards, with room for three. */
  const evicted = (folder: TestFolder) =>
    Effect.gen(function* () {
      const { link, head } = yield* setup(folder, { maxFiles: 3 });
      const paths = [yield* link("10.0.0.2"), yield* link("10.0.0.1"), yield* link("10.0.0.1"), yield* link("10.0.0.1")];
      return yield* Effect.forEach(paths, head);
    });

  test("one that makes many files loses its own, not the one file of another", () =>
    withFolder((folder) => run(Effect.map(evicted(folder), (statuses) => expect(statuses).toEqual([200, 404, 200, 200])), trusted)));

  test("behind one address the oldest goes", () =>
    withFolder((folder) => run(Effect.map(evicted(folder), (statuses) => expect(statuses).toEqual([404, 200, 200, 200])), untrusted)));

  /** Two calls of one client that wait on their maker, then a third of it and one of another. */
  const places = (folder: TestFolder, refused: readonly boolean[]) =>
    Effect.gen(function* () {
      const { state, call } = yield* setup(folder);
      const first = yield* Effect.forkChild(call("10.0.0.1", "fake_slow"));
      const second = yield* Effect.forkChild(call("10.0.0.1", "fake_slow"));
      yield* settled(() => state.asked === 2);
      const third = yield* Effect.forkChild(call("10.0.0.1", "fake_slow"));
      yield* settled(() => state.asked === 3);
      const other = yield* Effect.forkChild(call("10.0.0.2", "fake_slow"));
      yield* settled(() => state.asked === 4);
      state.release();
      const answers = yield* Effect.forEach([first, second, third, other], (fiber) => Fiber.join(fiber));
      expect(answers.map((text) => text.includes(BUSY_TEXT))).toEqual([...refused]);
    });

  test("one client has two places, and another still gets one", () => withFolder((folder) => run(places(folder, [false, false, true, false]), trusted)));

  test("behind one address there are two places for all", () => withFolder((folder) => run(places(folder, [false, false, true, true]), untrusted)));
});
