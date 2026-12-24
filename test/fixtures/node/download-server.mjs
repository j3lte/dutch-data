// Run by test/app/http-downloads-server.test.ts: `runHttp` on port 0 against a `node:http` source on loopback, with
// real sockets. Bun imports `scenarios` and runs it in-process; node runs this file and reads the JSON it prints.
// Every wait is for an event, never for a guessed time.
import { createHash } from "node:crypto";
import dc from "node:diagnostics_channel";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Clock, Duration, Effect, Fiber, Schema } from "effect";

const { runHttp } = await import("../../../src/app/http/server.ts");
const { servicesLayer } = await import("../../../src/app/cli.ts");
const { loadConfig } = await import("../../../src/core/config.ts");
const { Downloads, wholeDocument } = await import("../../../src/core/downloads.ts");
const { loggerLayer } = await import("../../../src/core/log.ts");
const { str } = await import("../../../src/core/schema.ts");
const { DOWNLOAD } = await import("../../../src/app/http/downloads.ts");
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
      res.write(PIECE);
      state.cut = () => res.destroy();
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

/** The SHA-256 of what arrived, and the announced length. */
async function read(url) {
  const res = await fetch(url);
  return { sha: sha(Buffer.from(await res.arrayBuffer())), length: res.headers.get("content-length") };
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

/** A raw client that reads everything: `started` with the first bytes, `done` with how the connection ended. */
function rawGet(port, path, version = "1.1") {
  const chunks = [];
  const started = deferred();
  const done = deferred();
  const caughtUp = deferred();
  let received = 0;
  const socket = net.connect(port, "127.0.0.1", () => socket.write(`GET ${path} HTTP/${version}\r\nHost: localhost\r\nConnection: close\r\n\r\n`));
  const finish = (how) => {
    started.resolve();
    done.resolve(answerOf(Buffer.concat(chunks), how));
  };
  socket.on("data", (d) => {
    chunks.push(d);
    started.resolve();
    if ((received += d.length) >= PIECE.length) caughtUp.resolve();
  });
  socket.on("end", () => finish("end"));
  socket.on("error", () => finish("reset"));
  return { started: started.promise, caughtUp: caughtUp.promise, done: done.promise };
}

/**
 * The source breaks off once the client has caught up: Bun.serve does close the connection when a body fails, but a
 * client with unread data may not notice the reset until it reads on.
 */
async function cutOff(port, path, state, version) {
  const answer = rawGet(port, path, version);
  await Promise.race([answer.caughtUp, answer.done]);
  state.cut();
  return answer.done;
}

/** What the client got, and whether it has any reason to think the document is not all there. */
function answerOf(bytes, how) {
  const end = bytes.indexOf("\r\n\r\n");
  if (end === -1) return { status: 0, headers: {}, body: "", looksWhole: false };
  const [first, ...rest] = bytes.subarray(0, end).toString("latin1").split("\r\n");
  const headers = Object.fromEntries(rest.map((l) => [l.slice(0, l.indexOf(":")).toLowerCase(), l.slice(l.indexOf(":") + 1).trim()]));
  const body = bytes.subarray(end + 4);
  const short = headers["content-length"] !== undefined && body.length < Number(headers["content-length"]);
  const unterminated = headers["transfer-encoding"] === "chunked" && !body.toString("latin1").endsWith("0\r\n\r\n");
  return { status: Number(first.split(" ")[1]), headers, body: body.subarray(0, 200).toString("latin1"), looksWhole: how === "end" && !short && !unterminated };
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

/**
 * The real clock, but the sleep that is a transfer's time limit ends only when the test says so: `limits` has one
 * entry per transfer that got its answer, with `fire` and `dropped` (resolves when the server gave the timer up).
 */
function limitClock(limits) {
  const real = Effect.runSync(Clock.clockWith((c) => Effect.succeed(c)));
  const clock = Object.create(real);
  clock.sleep = (duration) => {
    if (Duration.toMillis(duration) !== DOWNLOAD.transferMs) return real.sleep(duration);
    return Effect.callback((resume) => {
      const dropped = deferred();
      limits.push({ fire: () => resume(Effect.void), dropped: dropped.promise });
      return Effect.sync(() => dropped.resolve("timer dropped"));
    });
  };
  return clock;
}

/** `runHttp` in a fiber; resolves with the port once it listens. */
function serve(config, list, lines, limits) {
  const listening = deferred();
  const write = (line) => {
    lines.push(line);
    const url = /url=http:\/\/127\.0\.0\.1:(\d+)/.exec(line);
    if (url) listening.resolve(Number(url[1]));
  };
  const app = runHttp(config, list).pipe(Effect.provide(servicesLayer(config)), Effect.provide(loggerLayer("debug", write)));
  const fiber = Effect.runFork(limits ? Effect.provideService(app, Clock.Clock, limitClock(limits)) : app);
  return { fiber, port: listening.promise };
}

async function clients(port, base, state) {
  const link = await linker(base);
  const big = await read(`${base}${await link("big")}`);
  const bigDeclared = await read(`${base}${await link("big?declared")}`);
  const head = await fetch(`${base}${await link("big?declared")}`, { method: "HEAD" });
  const cut = await cutOff(port, await link("cut"), state);
  const cutDeclared = await cutOff(port, await link("cut?declared"), state);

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

  const old = await cutOff(port, await link("cut"), state, "1.0");
  const oldDeclared = await cutOff(port, await link("cut?declared"), state, "1.0");

  // `fetch` cannot send these
  const unparsed = [await rawGet(port, "//[").done, await rawGet(port, "http://[").done];

  return { unparsed, old, oldDeclared, big, bigDeclared, head: { status: head.status, headers: Object.fromEntries(head.headers) }, cut, cutDeclared, disconnect, leftEarly, stalled, sent };
}

/** A source and a `runHttp` in front of it, for the length of `run`. */
async function withServer(run, limits) {
  const state = newState();
  const source = sourceServer(state);
  await new Promise((r) => source.listen(0, "127.0.0.1", r));
  const cacheDir = mkdtempSync(join(tmpdir(), "dutch-data-download-"));
  const config = loadConfig({ CACHE_DIR: cacheDir, HOST: "127.0.0.1", PORT: "0", PUBLIC_URL: "https://mcp.example.org", RATE_LIMIT_PER_MIN: "0" });
  const lines = [];
  const server = serve(config, [fakeSource(source.address().port)], lines, limits);
  const stop = () => Effect.runPromise(Fiber.interrupt(server.fiber));
  try {
    const port = await server.port;
    return { ...(await run(port, `http://127.0.0.1:${port}`, state, stop)), lines };
  } finally {
    await stop();
    source.closeAllConnections();
    source.close();
    rmSync(cacheDir, { recursive: true, force: true });
  }
}

/** The server is interrupted with one transfer waiting for its source and one streaming. */
async function shutdown(port, base, state, stop) {
  const link = await linker(base);
  const waiting = rawGet(port, await link("silent"));
  await state.silentAsked.promise;
  const streaming = rawGet(port, await link("hang"));
  await streaming.started;
  await stop();
  return {
    waiting: await waiting.done,
    streaming: await streaming.done,
    sources: [await state.silentClosed.promise, await state.hangClosed.promise],
  };
}

/** A chunked answer is all there; the connection stays open. */
function answered(socket, end) {
  return new Promise((resolve) => {
    let tail = "";
    const onData = (d) => {
      tail = (tail + d.subarray(-64).toString("latin1")).slice(-64);
      if (!tail.endsWith(end)) return;
      socket.off("data", onData);
      resolve("answered");
    };
    socket.on("data", onData);
  });
}

/** A client that stops reading after the first bytes, and later reads to the end of the connection. */
function paused(port, path) {
  const chunks = [];
  const started = deferred();
  const done = deferred();
  const socket = net.connect(port, "127.0.0.1", () => socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`));
  socket.on("data", (d) => chunks.push(d));
  socket.once("data", () => {
    socket.pause();
    started.resolve();
  });
  socket.on("end", () => done.resolve(answerOf(Buffer.concat(chunks), "end")));
  socket.on("error", () => done.resolve(answerOf(Buffer.concat(chunks), "reset")));
  return { socket, started: started.promise, done: done.promise };
}

/** The time limit of one transfer, on the node server: what becomes of the client's connection. */
async function timeLimit(limits, port, base, state) {
  const link = await linker(base);
  // a download that completed, on a connection that stays
  const kept = net.connect(port, "127.0.0.1");
  const whole = answered(kept, "0\r\n\r\n");
  kept.write(`GET ${await link("big")} HTTP/1.1\r\nHost: localhost\r\n\r\n`);
  await whole;
  const dropped = await limits[0].dropped;
  limits[0].fire();
  const again = answered(kept, "\r\n\r\nok");
  kept.write("GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n");
  const reused = await again;
  kept.destroy();

  // a client that stopped reading: only the server's side of its socket can tell
  const sockets = [];
  const onRequest = ({ request, socket }) => request.url.startsWith("/download/") && sockets.push(socket);
  dc.subscribe("http.server.request.start", onRequest);
  const path = await link("flood?declared");
  const client = paused(port, path);
  await client.started;
  await state.flood.stalled.promise;
  dc.unsubscribe("http.server.request.start", onRequest);
  const openBefore = !sockets[0].destroyed;
  limits[1].fire();
  // the source is let go by the same step, and hears it later than a destroy() takes
  await state.floodClosed.promise;
  const destroyed = sockets[0].destroyed;
  client.socket.resume();
  return { dropped, reused, openBefore, destroyed, stalled: await client.done };
}

const SHUTDOWN = "-- shutdown --\n";

export async function scenarios() {
  const result = await withServer(clients);
  const limits = [];
  // Bun closes a stalled client's connection itself, and tells nobody about its sockets
  const limit = process.versions.bun ? undefined : await withServer((...args) => timeLimit(limits, ...args), limits);
  // what the server printed by itself before this line, and after it, are judged apart
  process.stderr.write(SHUTDOWN);
  return { ...result, limit, shutdown: await withServer(shutdown), expected: sha(Buffer.alloc(8 * MB, "a")) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.stdout.write(JSON.stringify(await scenarios()));
