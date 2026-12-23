#!/usr/bin/env node
// Smoke test for the built bundle: plain JS, no dependencies. Offline (no data-source calls).
//   node test/smoke.mjs node|bun [path/to/dutch-data.js]
// 1. --version   2. cache via the runtime's SQLite driver (write, json_extract, stats, clear one source, clear all
//    leaves foreign files alone)
// 3. stdio MCP: initialize + tools/list + tools/call, stdout carries JSON-RPC only   4. serve: /healthz, MCP session
//    (initialize, then tools/list: the request body read by the server and again by the MCP handler), 413 over 4 MiB
// 5. the built-in PDF reader next to the bundle (dist/pdf.js) extracts text from a fixture
// 6. wetten against a fake BWB upstream in this process (still offline): CLI one-shot (answers, exits at once, one
//    detached index child), stdio and HTTP wetten_text (the build forked in-process), SIGTERM mid-build (143, nothing
//    switched in), `cache clear wetten`
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const runtime = process.argv[2];
const bundle = process.argv[3] ?? join(root, "dist", "dutch-data.js");
if (runtime !== "node" && runtime !== "bun") {
  console.error("usage: node test/smoke.mjs node|bun [bundle]");
  process.exit(2);
}
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const cacheDir = mkdtempSync(join(tmpdir(), "dutch-data-smoke-"));
const env = { ...process.env, CACHE_DIR: cacheDir, LOG_LEVEL: "info" };
delete env.AUTH_TOKEN;
let failures = 0;

function check(cond, message) {
  if (cond) console.error(`  ok   ${message}`);
  else {
    failures++;
    console.error(`  FAIL ${message}`);
  }
}

function run(args, extraEnv = {}) {
  const r = spawnSync(runtime, [bundle, ...args], { env: { ...env, ...extraEnv }, encoding: "utf8", timeout: 30_000 });
  if (r.error) throw r.error;
  return r;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function stdioMcp() {
  const child = spawn(runtime, [bundle, "mcp"], { env, stdio: ["pipe", "pipe", "pipe"] });
  const lines = [];
  let buf = "";
  const waiters = new Map();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      lines.push(line);
      const msg = parseJson(line);
      if (msg?.id !== undefined && waiters.has(msg.id)) waiters.get(msg.id)(msg);
    }
  });
  function send(msg) {
    child.stdin.write(`${JSON.stringify(msg)}\n`);
    if (msg.id === undefined) return undefined;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout waiting for id ${msg.id}`)), 15_000);
      waiters.set(msg.id, (m) => {
        clearTimeout(t);
        resolve(m);
      });
    });
  }
  const init = await send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } },
  });
  check(init.result?.serverInfo?.name === "dutch-data", "stdio: initialize");
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const list = await send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const names = (list.result?.tools ?? []).map((t) => t.name);
  check(names.includes("dutch_data_sources"), `stdio: tools/list (${names.length} tools)`);
  const call = await send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "dutch_data_sources", arguments: {} } });
  check(!call.result?.isError && call.result?.content?.[0]?.text?.includes("sources["), "stdio: tools/call dutch_data_sources (TOON)");
  const exited = new Promise((resolve) => child.once("close", resolve));
  child.stdin.end();
  const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r("timeout"), 5_000))]);
  if (code === "timeout") child.kill("SIGKILL");
  check(code !== "timeout", "stdio: exits when stdin closes");
  const bad = lines.filter((l) => l.trim() && parseJson(l) === undefined);
  check(bad.length === 0, `stdio: stdout is JSON-RPC only${bad.length ? ` (got: ${bad[0].slice(0, 80)})` : ""}`);
}

async function httpServer() {
  const child = spawn(runtime, [bundle, "serve"], { env: { ...env, PORT: "0", HOST: "127.0.0.1" }, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  const port = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`server did not start: ${stderr}`)), 15_000);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => {
      stderr += d;
      const m = /url=http:\/\/[^:\s]+:(\d+)/.exec(stderr);
      if (m) {
        clearTimeout(t);
        resolve(Number(m[1]));
      }
    });
    child.once("exit", (c) => reject(new Error(`server exited ${c}: ${stderr}`)));
  });
  try {
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    check(health.status === 200 && (await health.text()) === "ok", "serve: /healthz");
    const mcp = `http://127.0.0.1:${port}/mcp`;
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" };
    const initialize = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } };
    const init = await fetch(mcp, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: initialize }) });
    const session = init.headers.get("mcp-session-id");
    await init.text();
    check(init.status === 200 && Boolean(session), "serve: initialize gives an Mcp-Session-Id");
    const res = await fetch(mcp, { method: "POST", headers: { ...headers, "mcp-session-id": session ?? "" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) });
    const body = await res.text();
    check(res.status === 200 && body.includes("dutch_data_sources"), "serve: tools/list over HTTP");
    const big = "x".repeat(4 * 1024 * 1024 + 1);
    const declared = await fetch(mcp, { method: "POST", headers, body: big });
    check(declared.status === 413, `serve: 413 for a body over 4 MiB (got ${declared.status})`);
    const chunks = new ReadableStream({
      start(c) {
        for (let i = 0; i < 5; i++) c.enqueue(new TextEncoder().encode("x".repeat(1024 * 1024)));
        c.close();
      },
    });
    const streamed = await fetch(mcp, { method: "POST", headers, body: chunks, duplex: "half" }).catch((e) => ({ status: `error ${e?.cause?.code ?? e}` }));
    check(streamed.status === 413, `serve: 413 for a streamed body over 4 MiB (got ${streamed.status})`);
  } finally {
    child.kill("SIGTERM");
  }
}

async function main() {
  console.error(`smoke: ${runtime} ${bundle}`);
  if (!existsSync(bundle)) throw new Error(`${bundle} not found: run bun run build`);

  const v = run(["--version"]);
  check(v.status === 0 && v.stdout.trim() === version, `--version prints ${version}`);
  const mapHelp = run(["map", "--help"]);
  check(mapHelp.status === 0 && mapHelp.stdout.includes("dutch-data map list [word]"), "map --help prints the usage (no network)");

  // cache through the runtime's driver: two sources, json_extract, stats, clear one, clear all. stats and clear-all
  // only cover registered source ids, so use real ones
  for (const src of ["cbs", "tk"]) {
    const ins = run(["cache", "query", src, `INSERT INTO entries (key, body, kind, codec, raw_bytes, fetched_at, fresh_until, stale_until, bytes) VALUES ('k', '{"a":42}', 'json', 'none', 8, 1, 9999999999999, 9999999999999, 8) RETURNING key`]);
    check(ins.status === 0, `cache: insert into ${src}.db${ins.status ? `: ${ins.stderr}` : ""}`);
  }
  const stamp = parseJson(run(["cache", "query", "cbs", "PRAGMA application_id"]).stdout)?.[0]?.application_id;
  check(stamp === 0x64646361, "cache: new files carry the application_id stamp");
  const q = run(["cache", "query", "cbs", "SELECT json_extract(body, '$.a') AS a FROM entries WHERE key = 'k'"]);
  check(parseJson(q.stdout)?.[0]?.a === 42, "cache: json_extract");
  const notes = "not a cache file, keep me";
  writeFileSync(join(cacheDir, "notes.db"), notes);
  const st = parseJson(run(["cache", "stats"]).stdout);
  check(st?.sources?.length === 2 && st.sources.every((s) => s.entries === 1), "cache: stats per registered source");
  run(["cache", "clear", "cbs"]);
  const files = readdirSync(cacheDir);
  check(!files.some((f) => f.startsWith("cbs.db")) && files.includes("tk.db"), "cache: clear cbs removes only cbs.db*");
  run(["cache", "clear"]);
  const left = readdirSync(cacheDir);
  check(
    !left.some((f) => f.startsWith("tk.db")) && readFileSync(join(cacheDir, "notes.db"), "utf8") === notes,
    "cache: clear all removes cache files and leaves notes.db alone",
  );

  await stdioMcp();
  await httpServer();
  pdfReader();
  await wetten();
}

function pdfReader() {
  const reader = join(dirname(bundle), "pdf.js");
  const fixture = join(root, "test", "fixtures", "tk", "motie.pdf");
  const script =
    `const m = await import(${JSON.stringify(new URL(`file://${reader}`).href)});` +
    `const fs = await import("node:fs");` +
    `process.stderr.write(JSON.stringify(await m.pdfTextJs(new Uint8Array(fs.readFileSync(${JSON.stringify(fixture)})))));`;
  const args = runtime === "node" ? ["--input-type=module", "-e", script] : ["-e", script];
  const r = spawnSync(runtime, args, { encoding: "utf8", timeout: 30_000 });
  check(
    r.status === 0 && r.stdout === "" && r.stderr.includes("Motie van het lid Ten Hove"),
    `pdf.js: built-in PDF reader extracts text, stdout untouched${r.status ? `: ${r.stderr.slice(0, 300)}` : ""}`,
  );
}

// ---------- wetten (offline: a fake BWB upstream) ----------

const WETTEN_FIXTURES = join(root, "test", "fixtures", "wetten");
/** The index build's page query: every regeling valid on one day, nothing else. */
const BUILD_QUERY = /^overheidbwb\.geldigheidsdatum=\d{4}-\d{2}-\d{2}$/;

/**
 * The SRU and the repository on a local port. Page 1 of an index build is answered (the fixture's 4529 records say
 * there is more), later pages are held open: a build that started stays "running" until the test ends it.
 */
async function bwbUpstream() {
  const sru = readFileSync(join(WETTEN_FIXTURES, "sru-awb.xml"), "utf8");
  const toestand = readFileSync(join(WETTEN_FIXTURES, "toestand-small.xml"), "utf8");
  const state = { builds: 0, held: 0, sru: 0, url: "" };
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://fake");
    if (u.pathname.startsWith("/zoekservice.overheid.nl/")) {
      if (BUILD_QUERY.test(u.searchParams.get("query") ?? "")) {
        if (u.searchParams.get("startRecord") !== "1") {
          state.held++;
          return;
        }
        state.builds++;
      } else state.sru++;
      res.writeHead(200, { "content-type": "application/xml" }).end(sru);
      return;
    }
    if (u.pathname.startsWith("/repository.officiele-overheidspublicaties.nl/")) {
      res.writeHead(200, { "content-type": "application/xml" }).end(toestand);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  state.url = `http://127.0.0.1:${server.address().port}`;
  state.reset = () => {
    state.builds = 0;
    state.held = 0;
    state.sru = 0;
  };
  state.close = () => {
    server.closeAllConnections();
    server.close();
  };
  return state;
}

/**
 * Sends every fetch to FAKE_UPSTREAM as `<FAKE_UPSTREAM>/<host><path><query>`. Loaded into the bundle and into the
 * index child it spawns: node through NODE_OPTIONS (inherited by the child), bun through a bunfig.toml in the working
 * directory (the child runs in the same one).
 */
const PRELOAD = `const base = process.env.FAKE_UPSTREAM;
if (base) {
  const real = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    return real(base + "/" + url.host + url.pathname + url.search, init);
  };
}
`;

function wettenWorld(upstream) {
  const work = mkdtempSync(join(tmpdir(), "dutch-data-smoke-wetten-"));
  const preload = join(work, "preload.mjs");
  writeFileSync(preload, PRELOAD);
  writeFileSync(join(work, "bunfig.toml"), `preload = [${JSON.stringify(preload)}]\n`);
  const cache = join(work, "cache");
  const wenv = { ...env, CACHE_DIR: cache, FAKE_UPSTREAM: upstream.url };
  if (runtime === "node") wenv.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --import=${preload}`.trim();
  return { work, cache, env: wenv };
}

/** Rows of a read-only query on a SQLite file, through the runtime's own driver; [] when the file cannot be read. */
function sqliteRows(file, sql) {
  const args = JSON.stringify([file, sql]);
  const code =
    runtime === "bun"
      ? `const [f, q] = ${args}; const { Database } = await import("bun:sqlite"); process.stdout.write(JSON.stringify(new Database(f, { readonly: true }).query(q).all()));`
      : `const [f, q] = ${args}; const { DatabaseSync } = require("node:sqlite"); process.stdout.write(JSON.stringify(new DatabaseSync(f, { readOnly: true }).prepare(q).all()));`;
  const r = spawnSync(runtime, ["-e", code], { encoding: "utf8", timeout: 15_000 });
  return (r.status === 0 && parseJson(r.stdout)) || [];
}

function leaseOwnerPid(cache) {
  const owner = sqliteRows(join(cache, "wetten-index.db"), "SELECT owner FROM lease WHERE id = 1")[0]?.owner;
  return owner ? Number(String(owner).split("-")[0]) : undefined;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(cond, ms = 10_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

/** `run`, without blocking this process: { status, stdout, stderr }; killed after 30 s. */
function runAsync(args, opts) {
  return new Promise((resolve) => {
    const child = spawn(runtime, [bundle, ...args], { ...opts, stdio: ["ignore", "pipe", "pipe"] });
    const out = { status: null, stdout: "", stderr: "" };
    child.stdout.setEncoding("utf8").on("data", (d) => (out.stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (out.stderr += d));
    const t = setTimeout(() => child.kill("SIGTERM"), 30_000);
    child.once("close", (code, signal) => {
      clearTimeout(t);
      resolve({ ...out, status: code ?? signal });
    });
  });
}

/** One-shot CLI: answers live and exits at once; one detached index child builds under the lease. */
async function wettenCli(upstream) {
  upstream.reset();
  const w = wettenWorld(upstream);
  let child;
  try {
    const started = Date.now();
    // async: spawnSync would block this process, and with it the fake upstream the CLI is waiting for
    const r = await runAsync(["wetten", "search", "awb"], { env: w.env, cwd: w.work });
    const took = Date.now() - started;
    const out = parseJson(r.stdout);
    check(r.status === 0 && out?.regelingen?.some((x) => x.bwb_id === "BWBR0005537"), `wetten CLI: search awb answers (exit ${r.status})${r.status ? `: ${r.stderr.slice(0, 300)}` : ""}`);
    check(took < 10_000, `wetten CLI: exits without waiting for the index build (${took} ms)`);
    const started2 = await waitFor(() => upstream.held > 0 && leaseOwnerPid(w.cache) !== undefined);
    child = leaseOwnerPid(w.cache);
    check(started2 && child !== undefined && alive(child), `wetten CLI: a detached index child holds the lease (pid ${child})`);
    await new Promise((r2) => setTimeout(r2, 500));
    check(upstream.builds === 1, `wetten CLI: exactly one index build started (${upstream.builds})`);
    writeFileSync(join(w.cache, "keep.db"), "not wetten");
    const rm = run(["cache", "clear", "wetten"], { CACHE_DIR: w.cache });
    const left = readdirSync(w.cache);
    // the child still has the index open: on POSIX the files go anyway (unlinked), which is what clear promises
    check(
      rm.status === 0 && left.length === 1 && left[0] === "keep.db",
      `wetten CLI: cache clear wetten removes wetten.db* and wetten-index.db*, nothing else (left: ${left.join(", ")})`,
    );
  } finally {
    if (child !== undefined && alive(child)) process.kill(child, "SIGKILL");
    rmSync(w.work, { recursive: true, force: true });
  }
}

function wettenText(id) {
  return { jsonrpc: "2.0", id, method: "tools/call", params: { name: "wetten_text", arguments: { wet: "Awb", artikel: "3:4" } } };
}

function wettenRaw(id) {
  return { jsonrpc: "2.0", id, method: "tools/call", params: { name: "wetten_raw", arguments: { query: "dcterms.identifier=BWBR0005537" } } };
}

/** stdio server: wetten_text answers; the build runs in this process (its pid holds the lease), no child. */
async function wettenStdio(upstream) {
  upstream.reset();
  const w = wettenWorld(upstream);
  const child = spawn(runtime, [bundle, "mcp"], { env: w.env, cwd: w.work, stdio: ["pipe", "pipe", "pipe"] });
  try {
    const waiters = new Map();
    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const msg = parseJson(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (msg?.id !== undefined) waiters.get(msg.id)?.(msg);
      }
    });
    const send = (msg) =>
      new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`timeout waiting for id ${msg.id}`)), 15_000);
        waiters.set(msg.id, (m) => {
          clearTimeout(t);
          resolve(m);
        });
        child.stdin.write(`${JSON.stringify(msg)}\n`);
      });
    await send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const call = await send(wettenText(2));
    const text = call.result?.content?.[0]?.text ?? "";
    check(!call.result?.isError && text.includes("belangen"), `wetten stdio: tools/call wetten_text Awb 3:4${call.result?.isError ? `: ${text.slice(0, 200)}` : ""}`);
    // wetten_raw caches the SRU answer (6.6 KB) as it came (wetten_text keeps only the small version it picked from one):
    // stored compressed (written by this bundle on this runtime), shows as a blob, and the same call again is answered
    // from it, byte for byte: no second fetch. A repeated wetten_text is answered without a fetch too.
    const raw = await send(wettenRaw(3));
    const rawText = raw.result?.content?.[0]?.text ?? "";
    const stored = parseJson(
      run(["cache", "query", "wetten", "SELECT kind, codec, raw_bytes AS rawBytes, bytes, body FROM entries WHERE codec != 'none'"], { CACHE_DIR: w.cache }).stdout,
    );
    check(
      Array.isArray(stored) && stored.length > 0 && stored.every((r) => r.bytes < r.rawBytes && r.body === `<blob ${r.bytes} bytes>`),
      `wetten stdio: a large body is stored compressed (${JSON.stringify(stored?.map((r) => [r.kind, r.codec, r.rawBytes, r.bytes]))})`,
    );
    const fetches = upstream.sru;
    const rawAgain = await send(wettenRaw(4));
    check(!raw.result?.isError && rawAgain.result?.content?.[0]?.text === rawText && upstream.sru === fetches, "wetten stdio: the compressed row reads back equal, without a fetch");
    const again = await send(wettenText(5));
    check(again.result?.content?.[0]?.text === text && upstream.sru === fetches, "wetten stdio: wetten_text again gives the same answer, without a fetch");
    const forked = await waitFor(() => upstream.held > 0 && leaseOwnerPid(w.cache) === child.pid);
    check(forked && upstream.builds === 1, `wetten stdio: the index build runs in the server process (lease pid ${leaseOwnerPid(w.cache)}, server ${child.pid})`);
    const exited = new Promise((resolve) => child.once("close", resolve));
    child.stdin.end();
    const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r("timeout"), 5_000))]);
    check(code === 0, `wetten stdio: exits 0 when stdin closes during the build (${code})`);
  } finally {
    child.kill("SIGKILL");
    rmSync(w.work, { recursive: true, force: true });
  }
}

/** HTTP server: wetten_text over /mcp; SIGTERM during the forked build exits 143 and switches nothing in. */
async function wettenHttp(upstream) {
  upstream.reset();
  const w = wettenWorld(upstream);
  const child = spawn(runtime, [bundle, "serve"], { env: { ...w.env, PORT: "0", HOST: "127.0.0.1" }, cwd: w.work, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((resolve) => child.once("exit", (c, sig) => resolve(c ?? sig)));
  try {
    let stderr = "";
    const port = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`server did not start: ${stderr}`)), 15_000);
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (d) => {
        stderr += d;
        const m = /url=http:\/\/[^:\s]+:(\d+)/.exec(stderr);
        if (m) {
          clearTimeout(t);
          resolve(Number(m[1]));
        }
      });
    });
    const mcp = `http://127.0.0.1:${port}/mcp`;
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" };
    const initialize = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } };
    const init = await fetch(mcp, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: initialize }) });
    const session = init.headers.get("mcp-session-id") ?? "";
    await init.text();
    const res = await fetch(mcp, { method: "POST", headers: { ...headers, "mcp-session-id": session }, body: JSON.stringify(wettenText(2)) });
    const body = await res.text();
    check(res.status === 200 && body.includes("belangen") && !body.includes('"isError":true'), "wetten serve: tools/call wetten_text over HTTP");
    const building = await waitFor(() => upstream.held > 0);
    check(building && leaseOwnerPid(w.cache) === child.pid, "wetten serve: the index build runs in the server process");
    child.kill("SIGTERM");
    const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r("timeout"), 5_000))]);
    check(code === 143, `wetten serve: SIGTERM during the build exits 143 (${code})`);
    const index = join(w.cache, "wetten-index.db");
    const generation = sqliteRows(index, "SELECT value FROM meta WHERE key = 'generation'");
    const staged = sqliteRows(index, "SELECT count(*) AS n FROM versions")[0]?.n ?? 0;
    check(generation.length === 0 && staged > 0, `wetten serve: the half-built generation is not switched in (generation ${JSON.stringify(generation)}, staged rows ${staged})`);
  } finally {
    child.kill("SIGKILL");
    rmSync(w.work, { recursive: true, force: true });
  }
}

async function wetten() {
  const upstream = await bwbUpstream();
  try {
    await wettenCli(upstream);
    await wettenStdio(upstream);
    await wettenHttp(upstream);
  } finally {
    upstream.close();
  }
}

try {
  await main();
} catch (err) {
  failures++;
  console.error(`  FAIL ${err?.stack ?? err}`);
} finally {
  rmSync(cacheDir, { recursive: true, force: true });
}
console.error(failures ? `smoke ${runtime}: ${failures} failure(s)` : `smoke ${runtime}: all passed`);
process.exit(failures ? 1 : 0);
