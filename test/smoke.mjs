#!/usr/bin/env node
// Smoke test for the built bundle: plain JS, no dependencies. Offline (no data-source calls).
//   node test/smoke.mjs node|bun [path/to/dutch-data.js]
// 1. --version   2. cache via the runtime's SQLite driver (write, json_extract, stats, clear one source, clear all
//    leaves foreign files alone)
// 3. stdio MCP: initialize + tools/list + tools/call, stdout carries JSON-RPC only   4. serve: /healthz, MCP session
//    (initialize, then tools/list: the request body read by the server and again by the MCP handler), 413 over 4 MiB
// 5. the built-in PDF reader next to the bundle (dist/pdf.js) extracts text from a fixture
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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

  // cache through the runtime's driver: two sources, json_extract, stats, clear one, clear all. stats and clear-all
  // only cover registered source ids, so use real ones
  for (const src of ["cbs", "tk"]) {
    const ins = run(["cache", "query", src, `INSERT INTO entries (key, body, fetched_at, fresh_until, stale_until, bytes) VALUES ('k', '{"a":42}', 1, 9999999999999, 9999999999999, 8) RETURNING key`]);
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
