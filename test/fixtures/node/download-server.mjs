// Run by test/app/http-downloads-server.test.ts: `runHttp` on port 0 against a `node:http` source on loopback, with
// real sockets. Bun imports `scenarios` and runs it in-process; node runs this file and reads the JSON it prints.
// Every wait is for an event, never for a guessed time.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Fiber, Schema } from "effect";

const { runHttp } = await import("../../../src/app/http/server.ts");
const { servicesLayer } = await import("../../../src/app/cli.ts");
const { loadConfig } = await import("../../../src/core/config.ts");
const { Downloads, wholeDocument } = await import("../../../src/core/downloads.ts");
const { loggerLayer } = await import("../../../src/core/log.ts");
const { str } = await import("../../../src/core/schema.ts");
const { defineTool } = await import("../../../src/core/tool.ts");

const KEY = "test-key-1234567890";
const MB = 1024 * 1024;
const PIECE = Buffer.alloc(64 * 1024, "a");

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

/** `count` pieces, as fast as the socket takes them; `onWait` hears when it stops taking them, `onDrain` when it goes on. */
function writePieces(res, count, done, progress) {
  let left = count;
  const next = () => {
    while (left > 0 && !res.destroyed) {
      left--;
      progress.sent += PIECE.length;
      if (!res.write(PIECE)) {
        progress.onWait?.();
        res.once("drain", () => {
          progress.onDrain?.();
          next();
        });
        return;
      }
    }
    if (left === 0) done();
  };
  next();
}

/** The source. `?declared` sends a content-length, else the body is chunked. */
function sourceServer(state) {
  return http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const declared = url.searchParams.has("declared");
    const head = (bytes) => res.writeHead(200, { "content-type": "application/json", ...(declared ? { "content-length": bytes } : {}) });
    res.on("error", () => {});
    if (url.pathname === "/big") {
      head(8 * MB);
      writePieces(res, (8 * MB) / PIECE.length, () => res.end(), { sent: 0 });
    } else if (url.pathname === "/cut") {
      head(8 * MB);
      writePieces(res, (4 * MB) / PIECE.length, () => res.write("x", () => res.destroy()), { sent: 0 });
    } else if (url.pathname === "/hang") {
      head(8 * MB);
      res.on("close", () => state.hangClosed.resolve("source closed"));
      res.write(PIECE);
    } else if (url.pathname === "/silent") {
      res.on("close", () => state.silentClosed.resolve("source closed"));
      state.silentAsked.resolve();
    } else {
      head(64 * MB);
      res.on("close", () => state.floodClosed.resolve("source closed"));
      writePieces(res, (64 * MB) / PIECE.length, () => state.flood.stalled.resolve("sent everything"), state.flood.progress);
    }
  });
}

function fakeSource(port) {
  const doc = defineTool({
    name: "fake_doc",
    description: "Fake.",
    parameters: Schema.Struct({ path: str("Path.") }),
    readOnly: true,
    handler: (input) =>
      Effect.gen(function* () {
        const downloads = yield* Downloads;
        const d = {
          request: { source: "fake", url: `http://127.0.0.1:${port}/${input.path}`, headers: { "x-api-key": KEY }, retries: 0, throttle: { key: "fake", perSecond: 1000 } },
          filename: "doc.json",
          licence: "Bron: Fake, CC0",
        };
        return wholeDocument(yield* downloads.offer(d), d, { parts: "", cli: "" });
      }),
  });
  return { id: "fake", name: "Fake", homepage: "https://example.org", description: "Fake.", defaultTtlSeconds: 60, tools: [doc] };
}

/** One JSON-RPC message to the MCP path; the answer's JSON-RPC message (JSON or SSE). */
async function rpc(base, body, headers) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const data = text.split("\n").find((l) => l.startsWith("data: "));
  return { session: res.headers.get("mcp-session-id"), message: text ? JSON.parse(data ? data.slice(6) : text) : undefined };
}

async function linker(base) {
  const version = "2025-06-18";
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: version, capabilities: {}, clientInfo: { name: "test", version: "1" } } };
  const { session } = await rpc(base, init, {});
  const headers = { "mcp-session-id": session, "mcp-protocol-version": version };
  await rpc(base, { jsonrpc: "2.0", method: "notifications/initialized" }, headers);
  return async (path) => {
    const { message } = await rpc(base, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "fake_doc", arguments: { path } } }, headers);
    const found = /https:\/\/mcp\.example\.org(\/download\/[A-Za-z0-9_-]{43})/.exec(message.result.content[0].text);
    return found[1];
  };
}

const sha = (buffer) => createHash("sha256").update(buffer).digest("hex");

/** The SHA-256 of what arrived, or "failed" when the client can tell that the answer broke off. */
async function read(url) {
  const res = await fetch(url);
  try {
    return { sha: sha(Buffer.from(await res.arrayBuffer())), length: res.headers.get("content-length") };
  } catch {
    return { sha: "failed", length: res.headers.get("content-length") };
  }
}

/** A raw client: the socket, after the first bytes of the answer arrived and reading stopped. */
function firstBytes(port, path) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`));
    socket.on("error", reject);
    socket.once("data", () => {
      socket.pause();
      resolve(socket);
    });
  });
}

/** A client that leaves before any answer: connect, ask, and give the socket back. */
function asks(port, path) {
  const socket = net.connect(port, "127.0.0.1", () => socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`));
  socket.on("error", () => {});
  return socket;
}

/** The flood is stalled once the source has waited this long for one `drain`: it only delays a passing run. */
const QUIET_MS = 1000;

function newState() {
  const flood = { stalled: deferred(), progress: { sent: 0 } };
  let quiet;
  flood.progress.onWait = () => (quiet = setTimeout(() => flood.stalled.resolve("waiting for drain"), QUIET_MS));
  flood.progress.onDrain = () => clearTimeout(quiet);
  return { flood, hangClosed: deferred(), silentClosed: deferred(), silentAsked: deferred(), floodClosed: deferred() };
}

/** `runHttp` in a fiber; resolves with the port once it listens. */
function serve(config, list, lines) {
  const listening = deferred();
  const write = (line) => {
    lines.push(line);
    const url = /url=http:\/\/127\.0\.0\.1:(\d+)/.exec(line);
    if (url) listening.resolve(Number(url[1]));
  };
  const fiber = Effect.runFork(runHttp(config, list).pipe(Effect.provide(servicesLayer(config)), Effect.provide(loggerLayer("debug", write))));
  return { fiber, port: listening.promise };
}

async function clients(port, base, state) {
  const link = await linker(base);
  const big = await read(`${base}${await link("big")}`);
  const bigDeclared = await read(`${base}${await link("big?declared")}`);
  const head = await fetch(`${base}${await link("big?declared")}`, { method: "HEAD" });
  const cut = await read(`${base}${await link("cut")}`);
  const cutDeclared = await read(`${base}${await link("cut?declared")}`);

  const leaving = await firstBytes(port, await link("hang"));
  leaving.destroy();
  const disconnect = await state.hangClosed.promise;

  const early = asks(port, await link("silent"));
  await state.silentAsked.promise;
  early.destroy();
  const leftEarly = await state.silentClosed.promise;

  const stopped = await firstBytes(port, await link("flood?declared"));
  const stalled = await state.flood.stalled.promise;
  const sent = state.flood.progress.sent;
  stopped.destroy();
  await state.floodClosed.promise;

  return { big, bigDeclared, head: { status: head.status, headers: Object.fromEntries(head.headers) }, cut: cut.sha, cutDeclared: cutDeclared.sha, disconnect, leftEarly, stalled, sent };
}

export async function scenarios() {
  const state = newState();
  const source = sourceServer(state);
  await new Promise((r) => source.listen(0, "127.0.0.1", r));
  const cacheDir = mkdtempSync(join(tmpdir(), "dutch-data-download-"));
  const config = loadConfig({ CACHE_DIR: cacheDir, HOST: "127.0.0.1", PORT: "0", PUBLIC_URL: "https://mcp.example.org", RATE_LIMIT_PER_MIN: "0" });
  const lines = [];
  const server = serve(config, [fakeSource(source.address().port)], lines);
  try {
    const port = await server.port;
    const result = await clients(port, `http://127.0.0.1:${port}`, state);
    return { ...result, expected: sha(Buffer.alloc(8 * MB, "a")), lines };
  } finally {
    await Effect.runPromise(Fiber.interrupt(server.fiber));
    source.closeAllConnections();
    source.close();
    rmSync(cacheDir, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.stdout.write(JSON.stringify(await scenarios()));
