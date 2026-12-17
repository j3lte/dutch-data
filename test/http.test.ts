import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHttpHandler } from "../src/mcp/http.ts";
import { UpstreamError } from "../src/errors.ts";
import { clientMessage } from "../src/errors.ts";
import { fetchJson, fetchText, httpDefaults, httpStats, readBytes, request, Throttle } from "../src/http-client.ts";
import { assertPublicUrl } from "../src/net/public-url.ts";
import { cleanupTempDirs, json, mockFetch, restoreFetch, useTempConfig } from "./helpers.ts";

afterEach(() => restoreFetch());
afterAll(() => cleanupTempDirs());

const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
};

function post(body: unknown, headers: Record<string, string> = {}, path = "/mcp"): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
  });
}

/** Read a JSON or SSE MCP response into the JSON-RPC messages it carries. */
async function messages(res: Response): Promise<{ id?: number; result?: Record<string, unknown>; error?: unknown }[]> {
  const body = await res.text();
  if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    return body
      .split("\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => JSON.parse(l.slice(6)));
  }
  const parsed = JSON.parse(body);
  return Array.isArray(parsed) ? parsed : [parsed];
}

describe("HTTP MCP handler", () => {
  beforeEach(() => {
    useTempConfig();
  });

  test("healthz without auth", async () => {
    const h = createHttpHandler(useTempConfig({ AUTH_TOKEN: "secret" }));
    const res = await h.handle(new Request("http://localhost/healthz"), "1.2.3.4");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });

  test("404 on another path", async () => {
    const h = createHttpHandler(useTempConfig({ MCP_PATH: "/secret-path" }));
    expect((await h.handle(post(INIT), "ip")).status).toBe(404);
    expect((await h.handle(post(INIT, {}, "/secret-path"), "ip")).status).toBe(200);
  });

  test("bearer auth", async () => {
    const h = createHttpHandler(useTempConfig({ AUTH_TOKEN: "secret" }));
    const none = await h.handle(post(INIT), "ip");
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toContain("Bearer");
    expect((await h.handle(post(INIT, { authorization: "Bearer wrong" }), "ip")).status).toBe(401);
    expect((await h.handle(post(INIT, { authorization: "Bearer secret" }), "ip")).status).toBe(200);
  });

  test("origin allow-list", async () => {
    const h = createHttpHandler(useTempConfig({ ALLOWED_ORIGINS: "https://claude.ai" }));
    expect((await h.handle(post(INIT, { origin: "https://evil.example" }), "ip")).status).toBe(403);
    expect((await h.handle(post(INIT, { origin: "https://claude.ai" }), "ip")).status).toBe(200);
    expect((await h.handle(post(INIT), "ip")).status).toBe(200); // no Origin: non-browser client
  });

  test("rate limit per client IP", async () => {
    const h = createHttpHandler(useTempConfig({ RATE_LIMIT_PER_MIN: "2" }));
    expect((await h.handle(post(INIT), "a")).status).toBe(200);
    expect((await h.handle(post(INIT), "a")).status).toBe(200);
    const limited = await h.handle(post(INIT), "a");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await h.handle(post(INIT), "b")).status).toBe(200);
  });

  test("X-Forwarded-For only with TRUST_PROXY", async () => {
    const h = createHttpHandler(useTempConfig({ RATE_LIMIT_PER_MIN: "1", TRUST_PROXY: "true" }));
    expect((await h.handle(post(INIT, { "x-forwarded-for": "9.9.9.9" }), "proxy")).status).toBe(200);
    expect((await h.handle(post(INIT, { "x-forwarded-for": "8.8.8.8" }), "proxy")).status).toBe(200);
    expect((await h.handle(post(INIT, { "x-forwarded-for": "8.8.8.8" }), "proxy")).status).toBe(429);
  });

  test("initialize + tools/list + tools/call round trip", async () => {
    const h = createHttpHandler(useTempConfig());
    const init = await messages(await h.handle(post(INIT), "ip"));
    expect(init[0]?.result?.serverInfo).toMatchObject({ name: "dutch-data" });
    const list = await messages(await h.handle(post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { "mcp-protocol-version": "2025-06-18" }), "ip"));
    const names = (list[0]?.result?.tools as { name: string }[]).map((t) => t.name);
    expect(names).toContain("dutch_data_sources");
    const call = await messages(
      await h.handle(
        post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "dutch_data_sources", arguments: {} } }, { "mcp-protocol-version": "2025-06-18" }),
        "ip",
      ),
    );
    const content = call[0]?.result?.content as { type: string; text: string }[];
    expect(content[0]?.text).toContain("sources[");
  });
});

describe("http-client", () => {
  beforeEach(() => {
    useTempConfig();
  });

  test("sends the User-Agent and parses JSON", async () => {
    const calls = mockFetch(() => json({ ok: true }));
    expect(await fetchJson("https://example.org/x", { source: "t" })).toEqual({ ok: true });
    expect(calls[0]?.headers["user-agent"]).toMatch(/^dutch-data\/\S+ \(\+https:\/\/github\.com\/j3lte\/dutch-data\)$/);
  });

  test("retries 5xx and 429, honouring Retry-After", async () => {
    let n = 0;
    mockFetch(() => {
      n++;
      if (n === 1) return new Response("busy", { status: 503 });
      if (n === 2) return new Response("slow down", { status: 429, headers: { "retry-after": "0" } });
      return json({ n });
    });
    expect(await fetchJson("https://example.org/x", { source: "t" })).toEqual({ n: 3 });
    expect(httpStats().t?.retries).toBe(2);
  });

  test("does not retry 4xx; throws UpstreamError with status", async () => {
    let n = 0;
    mockFetch(() => {
      n++;
      return new Response("nope", { status: 404 });
    });
    const err = await request("https://example.org/x", { source: "t" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).status).toBe(404);
    expect(n).toBe(1);
  });

  test("gives up after max retries", async () => {
    let n = 0;
    mockFetch(() => {
      n++;
      return new Response("down", { status: 500 });
    });
    await expect(request("https://example.org/x", { source: "t", retries: 2 })).rejects.toBeInstanceOf(UpstreamError);
    expect(n).toBe(3);
  });

  test("cache route serves the second call from disk", async () => {
    const calls = mockFetch(() => json({ v: 1 }));
    const o = { source: "t", cache: { key: "x", ttl: 60 } };
    await fetchJson("https://example.org/x", o);
    expect(await fetchJson("https://example.org/x", o)).toEqual({ v: 1 });
    expect(calls.length).toBe(1);
  });

  test("Throttle spaces request starts", async () => {
    const t = new Throttle(50); // 20 ms apart
    const starts: number[] = [];
    const t0 = performance.now();
    await Promise.all([0, 1, 2, 3].map(() => t.run(async () => void starts.push(performance.now() - t0))));
    expect(starts[3] ?? 0).toBeGreaterThanOrEqual(55);
  });

  test.each([
    "http://127.0.0.1/x",
    "http://169.254.169.254/latest",
    "http://[::1]/",
    "http://[::]/",
    "http://10.1.2.3/",
    "http://0.0.0.0/",
    "http://192.0.2.1/",
    "http://198.51.100.7/",
    "http://203.0.113.9/",
    "file:///etc/passwd",
    "http://localhost:3000/",
    "http://localhost./",
    "http://user:pw@example.org/",
    // WHATWG URL serialises the mapped form as hex ([::ffff:7f00:1]); fetch still reaches loopback
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:7f00:1]/",
    "http://[::ffff:a9fe:a9fe]/",
    "http://[::ffff:10.0.0.1]/",
    "http://[::7f00:1]/",
    "http://[::ffff:0:7f00:1]/",
    "http://[64:ff9b::a9fe:a9fe]/",
    "http://[64:ff9b:1::a00:1]/",
    "http://[2002:7f00:1::]/",
    "http://[2002:a9fe:a9fe::1]/",
    "http://[fec0::1]/",
    "http://[fe80::1]/",
    "http://[fd12:3456::1]/",
    "http://[ff02::1]/",
    "http://[100::1]/",
    "http://[2001::1]/",
    "http://[2001:db8::1]/",
    "http://[3fff::1]/",
  ])("assertPublicUrl refuses %s", async (url) => {
    await expect(assertPublicUrl(url)).rejects.toBeInstanceOf(UpstreamError);
  });

  // literals only: no DNS in the offline suite
  test.each([
    "http://8.8.8.8/",
    "https://93.184.215.14/x",
    "http://[2a00:1450:4001:80b::200e]/",
    "http://[2606:4700:4700::1111]/",
    "http://[::ffff:8.8.8.8]/",
    "http://[64:ff9b::808:808]/",
    "http://[2002:808:808::1]/",
  ])("assertPublicUrl accepts %s", async (url) => {
    expect((await assertPublicUrl(url)).href).toBe(new URL(url).href);
  });

  test("API-key headers never follow a redirect to another origin", async () => {
    const calls = mockFetch((url) => {
      if (url.hostname === "api.example.org" && url.pathname === "/a")
        return new Response(null, { status: 302, headers: { location: "/b" } }); // same origin
      if (url.hostname === "api.example.org" && url.pathname === "/b")
        return new Response(null, { status: 301, headers: { location: "https://cdn.other.example/c" } });
      return json({ ok: true });
    });
    await fetchJson("https://api.example.org/a", { source: "t", headers: { "x-api-key": "secret" } });
    expect(calls.map((c) => c.url)).toEqual(["https://api.example.org/a", "https://api.example.org/b", "https://cdn.other.example/c"]);
    expect(calls[1]?.headers["x-api-key"]).toBe("secret");
    expect(calls[2]?.headers["x-api-key"]).toBeUndefined();
    expect(calls[2]?.headers["user-agent"]).toContain("dutch-data/");
  });

  test("303 after POST continues as GET without body", async () => {
    const calls = mockFetch((url) => (url.pathname === "/post" ? new Response(null, { status: 303, headers: { location: "/result" } }) : json({ done: true })));
    expect(await fetchJson("https://example.org/post", { source: "t", method: "POST", body: "{}" })).toEqual({ done: true });
    expect(calls[1]?.method).toBe("GET");
    expect(calls[1]?.body).toBeUndefined();
  });

  test("bodies over maxBytes are refused", async () => {
    mockFetch(() => new Response("x".repeat(2048)));
    await expect(fetchText("https://example.org/big", { source: "t", maxBytes: 1024 })).rejects.toThrow("too large");
    mockFetch(() => new Response("x".repeat(512)));
    expect((await fetchText("https://example.org/ok", { source: "t", maxBytes: 1024 })).length).toBe(512);
  });

  test("publicOnly re-checks redirects", async () => {
    mockFetch((url) => (url.hostname === "93.184.215.14" ? new Response(null, { status: 302, headers: { location: "http://127.0.0.1/admin" } }) : json({})));
    await expect(request("http://93.184.215.14/", { source: "t", publicOnly: true })).rejects.toThrow("non-public");
  });
});

describe("http-client failure handling", () => {
  beforeEach(() => {
    useTempConfig();
  });

  const encoder = new TextEncoder();

  /** A fetch whose n-th call (1-based) answers with `respond(n, init)`; records the call count. */
  function fetchSequence(respond: (n: number, init: RequestInit | undefined) => Response): { calls: () => number } {
    let n = 0;
    globalThis.fetch = Object.assign(async (_input: string | URL | Request, init?: RequestInit) => respond(++n, init), {
      preconnect: () => undefined,
    }) as typeof fetch;
    return { calls: () => n };
  }

  /** Sends a partial JSON body, then fails the stream the way a socket reset does. */
  function resetMidBody(): Response {
    let pulls = 0;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(c) {
          if (pulls++ === 0) c.enqueue(encoder.encode('{"a":'));
          else c.error(new TypeError("terminated"));
        },
      }),
      { headers: { "content-type": "application/json" } },
    );
  }

  /** Sends a partial body, then stalls until the request's signal aborts (real fetch ties the body to it). */
  function stalledBody(init: RequestInit | undefined): Response {
    const signal = init?.signal;
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(encoder.encode('{"a":'));
          signal?.addEventListener("abort", () => c.error(signal.reason), { once: true });
        },
      }),
    );
  }

  test("a reset mid-body is an UpstreamError and fetchJson retries the whole request", async () => {
    const seq = fetchSequence((n) => (n === 1 ? resetMidBody() : json({ a: 1 })));
    expect(await fetchJson("https://example.org/x", { source: "t" })).toEqual({ a: 1 });
    expect(seq.calls()).toBe(2);
    expect(httpStats().t?.retries).toBe(1);
  });

  test("a stalled body times out as an UpstreamError and fetchText retries it", async () => {
    const seq = fetchSequence((n, init) => (n === 1 ? stalledBody(init) : new Response("done")));
    expect(await fetchText("https://example.org/x", { source: "t", timeoutMs: 50 })).toBe("done");
    expect(seq.calls()).toBe(2);
  });

  test("a body-read failure without retries left surfaces as UpstreamError (status 0), not an internal error", async () => {
    fetchSequence(() => resetMidBody());
    const err = await fetchJson("https://example.org/x", { source: "t", retries: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).status).toBe(0);
    expect(clientMessage(err).expected).toBe(true);
    fetchSequence((_n, init) => stalledBody(init));
    const timeout = await fetchText("https://example.org/x", { source: "t", retries: 0, timeoutMs: 30 }).catch((e: unknown) => e);
    expect(timeout).toBeInstanceOf(UpstreamError);
    expect((timeout as Error).message).toContain("timeout");
  });

  test("readBytes after request() wraps a reset as UpstreamError", async () => {
    fetchSequence(() => resetMidBody());
    const res = await request("https://example.org/x", { source: "t" });
    const err = await readBytes(res, { source: "t" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).status).toBe(0);
  });

  test("an oversized body is refused once, not retried", async () => {
    const seq = fetchSequence(() => new Response("x".repeat(4096)));
    await expect(fetchJson("https://example.org/x", { source: "t", maxBytes: 1024 })).rejects.toThrow("too large");
    expect(seq.calls()).toBe(1);
    const declared = fetchSequence(() => new Response("{}", { headers: { "content-length": "999999" } }));
    await expect(fetchText("https://example.org/x", { source: "t", maxBytes: 1024 })).rejects.toThrow("too large");
    expect(declared.calls()).toBe(1);
  });

  test("Retry-After above the cap fails fast instead of sleeping", async () => {
    const seq = fetchSequence(() => new Response("slow down", { status: 429, headers: { "retry-after": "120" } }));
    const err = await request("https://example.org/x", { source: "t" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).status).toBe(429);
    expect((err as Error).message).toContain("retry after 120 s");
    expect(seq.calls()).toBe(1);
  });

  test("an error body is read only up to a bound (an endless body does not hang)", async () => {
    let sent = 0;
    let cancelled = false;
    fetchSequence(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(c) {
              sent += 1024;
              c.enqueue(encoder.encode("e".repeat(1024)));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 404 },
        ),
    );
    const err = await request("https://example.org/x", { source: "t" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).status).toBe(404);
    expect(sent).toBeLessThanOrEqual(16 * 1024);
    expect(cancelled).toBe(true);
  });

  test("an invalid URL, a non-http scheme or a bad Location is not retried", async () => {
    const seq = fetchSequence(() => new Response(null, { status: 302, headers: { location: "http://[::1" } }));
    await expect(request("not a url", { source: "t" })).rejects.toBeInstanceOf(UpstreamError);
    await expect(request("ftp://example.org/x", { source: "t" })).rejects.toBeInstanceOf(UpstreamError);
    expect(seq.calls()).toBe(0);
    await expect(request("https://example.org/x", { source: "t" })).rejects.toBeInstanceOf(UpstreamError);
    expect(seq.calls()).toBe(1);
  });

  test("an SSRF refusal on a redirect hop is not retried", async () => {
    const seq = fetchSequence(() => new Response(null, { status: 302, headers: { location: "http://[::ffff:7f00:1]/admin" } }));
    await expect(request("http://93.184.215.14/", { source: "t", publicOnly: true })).rejects.toThrow("non-public");
    expect(seq.calls()).toBe(1);
  });

  test("network errors are still retried", async () => {
    const seq = fetchSequence((n) => {
      if (n === 1) throw new TypeError("fetch failed");
      return json({ ok: true });
    });
    expect(await fetchJson("https://example.org/x", { source: "t" })).toEqual({ ok: true });
    expect(seq.calls()).toBe(2);
  });

  test("Throttle fails fast with UpstreamError when the queue wait would exceed the cap", async () => {
    const saved = httpDefaults.maxQueueWaitMs;
    httpDefaults.maxQueueWaitMs = 150;
    try {
      const t = new Throttle(10); // 100 ms apart: the third start would wait 200 ms
      const results = await Promise.allSettled([0, 1, 2].map(() => t.run(async () => "ran", "t")));
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
      const reason = (results[2] as PromiseRejectedResult).reason;
      expect(reason).toBeInstanceOf(UpstreamError);
      expect((reason as UpstreamError).source).toBe("t");
      // a refusal reserves no slot: the next caller waits for the second slot only
      const started = performance.now();
      await t.run(async () => undefined, "t");
      expect(performance.now() - started).toBeLessThan(150);
    } finally {
      httpDefaults.maxQueueWaitMs = saved;
    }
  });
});

describe("HTTP MCP handler hardening", () => {
  beforeEach(() => {
    useTempConfig();
  });

  const V = { "mcp-protocol-version": "2025-03-26" };

  function call(id: number, name = "dutch_data_sources"): Record<string, unknown> {
    return { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } };
  }

  test("413 for a body over 4 MB, declared or streamed", async () => {
    const h = createHttpHandler(useTempConfig());
    const declared = new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(5 * 1024 * 1024) },
      body: "{}",
    });
    expect((await h.handle(declared, "ip")).status).toBe(413);
    const chunk = new Uint8Array(1024 * 1024).fill(0x20);
    let sent = 0;
    const streamed = new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new ReadableStream<Uint8Array>({
        pull(c) {
          if (sent++ < 6) c.enqueue(chunk);
          else c.close();
        },
      }),
      duplex: "half",
    } as RequestInit);
    expect((await h.handle(streamed, "ip")).status).toBe(413);
  });

  test("TRUST_PROXY keys on the rightmost X-Forwarded-For entry: spoofed leading entries share one bucket", async () => {
    const h = createHttpHandler(useTempConfig({ RATE_LIMIT_PER_MIN: "1", TRUST_PROXY: "true" }));
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) statuses.push((await h.handle(post(INIT, { "x-forwarded-for": `10.0.0.${i}, 203.0.113.7` }), "proxy")).status);
    expect(statuses).toEqual([200, 429, 429]);
    // another real client behind the same proxy has its own bucket
    expect((await h.handle(post(INIT, { "x-forwarded-for": "10.0.0.1, 198.51.100.4" }), "proxy")).status).toBe(200);
  });

  test("TRUSTED_PROXY_HOPS picks the Nth entry from the right", async () => {
    const h = createHttpHandler(useTempConfig({ RATE_LIMIT_PER_MIN: "1", TRUST_PROXY: "true", TRUSTED_PROXY_HOPS: "2" }));
    expect((await h.handle(post(INIT, { "x-forwarded-for": "1.1.1.1, 203.0.113.7, 10.0.0.2" }), "proxy")).status).toBe(200);
    expect((await h.handle(post(INIT, { "x-forwarded-for": "2.2.2.2, 203.0.113.7, 10.0.0.3" }), "proxy")).status).toBe(429);
    // fewer entries than hops: the leftmost entry was still written by a trusted proxy
    expect((await h.handle(post(INIT, { "x-forwarded-for": "198.51.100.9" }), "proxy")).status).toBe(200);
  });

  test("a JSON-RPC batch is charged one token per tools/call", async () => {
    const h = createHttpHandler(useTempConfig({ RATE_LIMIT_PER_MIN: "5" }));
    const first = await h.handle(post([call(1), call(2), call(3)], V), "a");
    expect(first.status).toBe(200);
    const results = await messages(first);
    expect(results.length).toBe(3);
    const second = await h.handle(post([call(4), call(5), call(6)], V), "a");
    expect(second.status).toBe(429);
    expect(Number(second.headers.get("retry-after"))).toBeGreaterThan(0);
    // a batch without tool calls still costs one token
    expect((await h.handle(post([{ jsonrpc: "2.0", id: 7, method: "ping" }], V), "b")).status).toBe(200);
  });

  test("a batch over the cap is refused with a JSON-RPC error", async () => {
    const h = createHttpHandler(useTempConfig({ RATE_LIMIT_PER_MIN: "0" }));
    const res = await h.handle(post(Array.from({ length: 21 }, (_, i) => call(i + 1)), V), "ip");
    expect(res.status).toBe(400);
    const body = (await res.json()) as { jsonrpc: string; id: null; error: { code: number; message: string } };
    expect(body.jsonrpc).toBe("2.0");
    expect(body.id).toBeNull();
    expect(body.error.code).toBe(-32600);
    expect(body.error.message).toContain("20");
  });

  test("failed bearer attempts are rate limited per client", async () => {
    const h = createHttpHandler(useTempConfig({ AUTH_TOKEN: "secret", RATE_LIMIT_PER_MIN: "0" }));
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await h.handle(post(INIT, { authorization: `Bearer guess-${i}` }), "attacker")).status);
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses[10]).toBe(429);
    expect((await h.handle(post(INIT), "attacker")).status).toBe(429); // no token is a failed attempt too
    expect((await h.handle(post(INIT, { authorization: "Bearer secret" }), "someone-else")).status).toBe(200);
  });

  test("the right token passes during a lockout caused by bad tokens from the same client key", async () => {
    // behind a proxy without TRUST_PROXY every client shares the proxy's address: guessers must not lock out the rest
    const h = createHttpHandler(useTempConfig({ AUTH_TOKEN: "secret", RATE_LIMIT_PER_MIN: "0" }));
    for (let i = 0; i < 12; i++) await h.handle(post(INIT, { authorization: `Bearer guess-${i}` }), "proxy");
    expect((await h.handle(post(INIT, { authorization: "Bearer wrong" }), "proxy")).status).toBe(429);
    expect((await h.handle(post(INIT, { authorization: "Bearer secret" }), "proxy")).status).toBe(200);
    expect((await h.handle(post(INIT, { authorization: "Bearer secret" }), "proxy")).status).toBe(200);
  });

  test("successful requests are not counted as failed attempts", async () => {
    const h = createHttpHandler(useTempConfig({ AUTH_TOKEN: "secret", RATE_LIMIT_PER_MIN: "0" }));
    for (let i = 0; i < 15; i++) await h.handle(post(INIT, { authorization: "Bearer secret" }), "ip");
    expect((await h.handle(post(INIT, { authorization: "Bearer wrong" }), "ip")).status).toBe(401);
  });

  test("tool names are logged only when they look like tool names", async () => {
    const h = createHttpHandler(useTempConfig({ LOG_LEVEL: "info" }));
    const lines = await captureStderr(async () => {
      await h.handle(post(call(1, "evil\nINFO forged line"), { "mcp-protocol-version": "2025-06-18" }), "ip");
      await h.handle(post(call(2), { "mcp-protocol-version": "2025-06-18" }), "ip");
    });
    const http = lines.filter((l) => l.includes(" http "));
    expect(http.length).toBe(2);
    expect(http[0]).toContain("tool=<invalid>");
    expect(http[0]).not.toContain("forged");
    expect(http[1]).toContain("tool=dutch_data_sources");
  });

  test("instructions name only the enabled sources and raw tools", async () => {
    const instructions = async (env: Record<string, string>): Promise<string> => {
      const init = await messages(await createHttpHandler(useTempConfig(env)).handle(post(INIT), "ip"));
      return String(init[0]?.result?.instructions ?? "");
    };
    // cbs (Task 21) is served by the Effect app: politie stands in for a single old-registry source
    const politieOnly = await instructions({ SOURCES: "politie" });
    expect(politieOnly).toContain("Politie");
    expect(politieOnly).not.toContain("Rechtspraak");
    expect(politieOnly).toContain("politie_raw");
    expect(politieOnly).not.toContain("tk_raw");
    const noRaw = await instructions({ SOURCES: "politie,tk", RAW_TOOLS: "false" });
    expect(noRaw).toContain("Tweede Kamer");
    expect(noRaw).not.toContain("_raw");
    const all = await instructions({});
    // rechtspraak_raw (Task 18), overheid_get/overheid_ckan (Task 19) and cbs_raw (Task 21) are served by the Effect app (test/app/mcp.test.ts)
    for (const name of ["tk_raw", "politie_raw"]) expect(all).toContain(name);
  });
});

describe("HTTP MCP handler routing", () => {
  beforeEach(() => {
    useTempConfig();
  });

  const V = { "mcp-protocol-version": "2025-03-26" };

  function call(id: number): Record<string, unknown> {
    return { jsonrpc: "2.0", id, method: "tools/call", params: { name: "dutch_data_sources", arguments: {} } };
  }

  test("healthz answers GET and HEAD, refuses other methods", async () => {
    const h = createHttpHandler(useTempConfig());
    expect((await h.handle(new Request("http://localhost/healthz", { method: "HEAD" }), "ip")).status).toBe(200);
    const res = await h.handle(new Request("http://localhost/healthz", { method: "POST", body: "{}" }), "ip");
    expect(res.status).toBe(405);
    expect(await res.text()).toBe("method not allowed");
  });

  test("the origin check runs before auth, auth before the rate limit", async () => {
    const h = createHttpHandler(useTempConfig({ AUTH_TOKEN: "secret", ALLOWED_ORIGINS: "https://claude.ai", RATE_LIMIT_PER_MIN: "1" }));
    expect((await h.handle(post(INIT, { origin: "https://evil.example" }), "ip")).status).toBe(403);
    expect((await h.handle(post(INIT), "ip")).status).toBe(401);
    // neither refusal took a request token
    expect((await h.handle(post(INIT, { authorization: "Bearer secret" }), "ip")).status).toBe(200);
    expect((await h.handle(post(INIT, { authorization: "Bearer secret" }), "ip")).status).toBe(429);
  });

  test("a body that is not JSON is answered by the SDK as a JSON-RPC parse error", async () => {
    const h = createHttpHandler(useTempConfig());
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: "{not json",
    });
    const res = await h.handle(req, "ip");
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32700);
  });

  test("a batch with more tool calls than the per-minute limit is refused outright, as non-retryable", async () => {
    const h = createHttpHandler(useTempConfig({ RATE_LIMIT_PER_MIN: "2" }));
    const res = await h.handle(post([call(1), call(2), call(3)], V), "a");
    // it can never succeed, so no 429 + Retry-After that would invite a retry loop
    expect(res.status).toBe(400);
    expect(res.headers.get("retry-after")).toBeNull();
    const body = (await res.json()) as { id: null; error: { code: number; message: string } };
    expect(body.id).toBeNull();
    expect(body.error.code).toBe(-32600);
    expect(body.error.message).toBe("a batch of 3 tool calls exceeds the rate limit (RATE_LIMIT_PER_MIN=2): send fewer tool calls per batch");
    // the refused batch paid only the request's own token
    expect((await h.handle(post(call(4), V), "a")).status).toBe(200);
  });
});

/** Run `fn` with process.stderr.write captured; returns the written lines. */
async function captureStderr(fn: () => Promise<void>): Promise<string[]> {
  const original = process.stderr.write.bind(process.stderr);
  const chunks: string[] = [];
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  try {
    await fn();
  } finally {
    process.stderr.write = original;
  }
  return chunks.join("").split("\n").filter(Boolean);
}
