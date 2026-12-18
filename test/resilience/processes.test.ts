/**
 * SLOW (spawned processes, ~10 s in all): the real entry point (`main.ts mcp` / `main.ts serve`) in a child process,
 * its fetches sent to a fake upstream in this process (test/support/fake-upstream-preload.ts), with a temp CACHE_DIR.
 * Covers what only a real process shows: exit codes, signals, stdin closing mid-call, DB handles closed (no `-wal`
 * left), what reaches stdout and stderr, and an unusable cache directory.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_UPSTREAM_PRELOAD, idIs, INIT_2025_06, INITIALIZED, spawnMain, type Spawned } from "../support/spawn.ts";

const PARTY = { Id: "p1", Afkorting: "ABC", NaamNL: "Partij ABC", AantalZetels: 3, DatumActief: "2020-01-01T00:00:00", DatumInactief: null };
const FEED = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><subtitle type="text">Aantal gevonden ECLI's: 42</subtitle></feed>`;

interface Seen {
  path: string;
  /** The client went away before an answer. */
  aborted: boolean;
}

/** The fake upstream: answers, or hangs while `hang` is set; records every request and whether it was aborted. */
const upstream = { hang: false, seen: [] as Seen[], url: "", server: undefined as Server | undefined };

function answer(req: IncomingMessage, res: ServerResponse): void {
  const seen: Seen = { path: req.url ?? "", aborted: false };
  upstream.seen.push(seen);
  res.on("close", () => {
    if (!res.writableEnded) seen.aborted = true;
  });
  if (upstream.hang) return;
  if (seen.path.startsWith("/data.rechtspraak.nl/")) {
    res.writeHead(200, { "content-type": "application/xml" }).end(FEED);
    return;
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ value: seen.path.includes("/Fractie") ? [PARTY] : [] }));
}

beforeAll(async () => {
  const server = createServer(answer);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  upstream.server = server;
  upstream.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(() => {
  upstream.server?.closeAllConnections();
  upstream.server?.close();
});

function reset(hang: boolean): void {
  upstream.hang = hang;
  upstream.seen = [];
}

function mcp(env: Record<string, string> = {}): Spawned {
  return spawnMain(["mcp"], { FAKE_UPSTREAM: upstream.url, ...env }, ["--preload", FAKE_UPSTREAM_PRELOAD]);
}

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function toolCall(id: number, name: string, args: Record<string, unknown> = {}): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
}

async function ready(s: Spawned): Promise<void> {
  s.send(INIT_2025_06);
  await s.waitLine(idIs(1));
  s.send(INITIALIZED);
}

function result(line: string): { isError: boolean; content: Array<{ text: string }> } {
  return (JSON.parse(line) as { result: { isError: boolean; content: Array<{ text: string }> } }).result;
}

/**
 * `-wal` files still holding pages: a handle that was never closed. An empty one is fine: Apple's system SQLite (Bun
 * on macOS) keeps the WAL file after the last close (persistent WAL), checkpointed and truncated to 0 bytes.
 */
function walFiles(dir: string): string[] {
  return readdirSync(dir).filter((f) => f.endsWith("-wal") && statSync(join(dir, f)).size > 0);
}

describe("stdio server process", () => {
  test("stdin closing during a slow in-flight tool call: exit 0 promptly, upstream request aborted, nothing more on stdout", async () => {
    reset(true);
    const s = mcp();
    try {
      await ready(s);
      s.send(toolCall(2, "tk_parties"));
      await until(() => upstream.seen.length > 0);
      const lines = s.lines().length;
      const started = Date.now();
      s.proc.stdin.end();
      expect(await s.exited).toBe(0);
      expect(Date.now() - started).toBeLessThan(2000);
      await until(() => upstream.seen[0]?.aborted === true);
      expect(s.lines()).toHaveLength(lines);
      expect(s.stdout().endsWith("\n") || s.stdout() === "").toBe(true);
      expect(walFiles(s.cacheDir)).toEqual([]);
    } finally {
      s.cleanup();
    }
  }, 15_000);

  for (const [signal, code] of [
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ] as const) {
    test(`${signal} while a call is in flight: exit ${code}, upstream request aborted, no -wal left`, async () => {
      reset(false);
      const s = mcp();
      try {
        await ready(s);
        s.send(toolCall(2, "tk_parties")); // opens and writes tk.db
        await s.waitLine(idIs(2));
        reset(true);
        s.send(toolCall(3, "rechtspraak_count"));
        await until(() => upstream.seen.length > 0);
        s.proc.kill(signal);
        expect(await s.exited).toBe(code);
        await until(() => upstream.seen[0]?.aborted === true);
        expect(s.lines().some(idIs(3))).toBe(false);
        expect(walFiles(s.cacheDir)).toEqual([]);
        expect(readdirSync(s.cacheDir)).toContain("tk.db");
      } finally {
        s.cleanup();
      }
    }, 15_000);
  }

  test("garbage on stdin (oversized line, non-objects, unknown method, bad params) never ends the server", async () => {
    reset(false);
    const s = mcp();
    try {
      await ready(s);
      s.send(`{"jsonrpc":"2.0","id":90,"method":"tools/list","params":{"x":"${"a".repeat(8 * 1024 * 1024)}"`);
      for (const line of ["42", "null", "[]", '"text"', "{}", '{"jsonrpc":"2.0","id":91,"method":"no/such"}', toolCall(92, "cbs_codes", { table: 5 })]) s.send(line);
      s.send(toolCall(2, "tk_parties"));
      const r = result(await s.waitLine(idIs(2), 10_000));
      expect(r.isError).toBe(false);
      expect(s.proc.exitCode).toBeNull();
      const errors = s.lines().map((l) => (JSON.parse(l) as { id?: number; error?: { code: number } }));
      expect(errors.find((m) => m.id === 91)?.error?.code).toBe(-32601);
      expect(errors.find((m) => m.id === 92)?.error?.code).toBe(-32602);
      expect(s.stderr()).not.toContain("    at ");
    } finally {
      s.cleanup();
    }
  }, 20_000);
});

describe("unusable cache directory", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) {
      chmodSync(d, 0o700);
      rmSync(d, { recursive: true, force: true });
    }
  });

  function tempDir(): string {
    const d = mkdtempSync(join(tmpdir(), "dutch-data-ro-"));
    dirs.push(d);
    return d;
  }

  /** Two calls each to tk and rechtspraak: all answer (uncached: every call fetches), at most one warning per source. */
  async function callsAnswer(env: Record<string, string>): Promise<string> {
    reset(false);
    const s = mcp(env);
    try {
      await ready(s);
      const names = ["tk_parties", "tk_parties", "rechtspraak_count", "rechtspraak_count"];
      for (const [i, name] of names.entries()) {
        s.send(toolCall(10 + i, name));
        expect(result(await s.waitLine(idIs(10 + i))).isError).toBe(false);
      }
      s.proc.stdin.end();
      expect(await s.exited).toBe(0);
      return s.stderr();
    } finally {
      s.cleanup();
    }
  }

  function warnings(stderr: string, source: string): string[] {
    return stderr.split("\n").filter((l) => / WARN /.test(l) && l.includes(source));
  }

  test("read-only CACHE_DIR: tools answer uncached, one warning per source", async () => {
    const dir = tempDir();
    chmodSync(dir, 0o500);
    const stderr = await callsAnswer({ CACHE_DIR: dir });
    expect(upstream.seen).toHaveLength(4);
    expect(warnings(stderr, "tk")).toHaveLength(1);
    expect(warnings(stderr, "rechtspraak")).toHaveLength(1);
  }, 15_000);

  test("CACHE_DIR that cannot be created: tools answer uncached, one warning per source", async () => {
    const parent = tempDir();
    chmodSync(parent, 0o500);
    const stderr = await callsAnswer({ CACHE_DIR: join(parent, "sub", "cache") });
    expect(upstream.seen).toHaveLength(4);
    expect(warnings(stderr, "tk")).toHaveLength(1);
    expect(warnings(stderr, "rechtspraak")).toHaveLength(1);
  }, 15_000);

  test("a damaged cache file: tools answer, at most one warning for that source", async () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "tk.db"), `SQLite format 3\u0000${"\u00ff".repeat(4096)}`);
    const stderr = await callsAnswer({ CACHE_DIR: dir });
    expect(warnings(stderr, "tk").length).toBeLessThanOrEqual(1);
  }, 15_000);
});

describe("HTTP server process", () => {
  async function port(s: Spawned): Promise<number> {
    await until(() => /127\.0\.0\.1:(\d+)/.test(s.stderr()));
    return Number(/127\.0\.0\.1:(\d+)/.exec(s.stderr())?.[1]);
  }

  for (const [signal, code] of [
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ] as const) {
    test(`serve: ${signal} while a call is in flight → exit ${code}, upstream aborted, no -wal left`, async () => {
      reset(false);
      const s = spawnMain(["serve"], { FAKE_UPSTREAM: upstream.url, PORT: "0", HOST: "127.0.0.1" }, ["--preload", FAKE_UPSTREAM_PRELOAD]);
      try {
        const url = `http://127.0.0.1:${await port(s)}/mcp`;
        const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
        const init = await fetch(url, { method: "POST", headers, body: INIT_2025_06 });
        await init.text();
        const session = { ...headers, "mcp-session-id": init.headers.get("mcp-session-id") ?? "", "mcp-protocol-version": "2025-06-18" };
        expect((await fetch(url, { method: "POST", headers: session, body: INITIALIZED })).status).toBe(202);
        const first = await fetch(url, { method: "POST", headers: session, body: toolCall(2, "tk_parties") });
        expect(await first.text()).toContain("ABC");
        reset(true);
        const pending = fetch(url, { method: "POST", headers: session, body: toolCall(3, "rechtspraak_count") }).then(
          (r) => r.text(),
          (e: unknown) => e,
        );
        await until(() => upstream.seen.length > 0);
        const killed = Date.now();
        s.proc.kill(signal);
        expect(await s.exited).toBe(code);
        // in-flight calls are interrupted, not drained (the platform default waits up to 20 s)
        expect(Date.now() - killed).toBeLessThan(2000);
        await pending;
        await until(() => upstream.seen[0]?.aborted === true);
        expect(walFiles(s.cacheDir)).toEqual([]);
        expect(readdirSync(s.cacheDir)).toContain("tk.db");
      } finally {
        s.cleanup();
      }
    }, 15_000);
  }
});

describe("CLI output into a closed pipe (dutch-data … | head)", () => {
  // ~1.4 MB of JSON: far more than a pipe buffer, offline
  const BIG = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 200000) SELECT x FROM c";

  test("EPIPE on stdout ends quietly: exit 0, nothing on stderr", async () => {
    const s = spawnMain(["cache", "query", "cbs", BIG]);
    s.proc.stdin.end();
    // the reader goes away before the result is written, like `head` after its lines
    s.proc.stdout.destroy();
    try {
      expect(await s.exited).toBe(0);
      expect(s.stderr()).toBe("");
    } finally {
      s.cleanup();
    }
  }, 20_000);
});
