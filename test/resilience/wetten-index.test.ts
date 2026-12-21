/**
 * SLOW (spawned processes): `main.ts wetten index` as the detached index child runs it, its SRU requests sent to a fake
 * upstream in this process. Covers what only real processes show: the stdout/stderr split, exit codes, and two
 * processes on one CACHE_DIR (the second sees the lease and exits 0). WETTEN_INDEX=off: no automatic builds.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_UPSTREAM_PRELOAD, SPAWN_RECORDER_PRELOAD, spawnMain } from "../support/spawn.ts";

function record(id: string): string {
  return `<record><recordData><gzd><originalData><overheidbwb:meta>
    <dcterms:identifier>${id}</dcterms:identifier><dcterms:title>Regeling ${id}</dcterms:title><dcterms:type>wet</dcterms:type>
    <dcterms:modified>2026-12-17</dcterms:modified>
    <overheidbwb:geldigheidsperiode_startdatum>2020-01-01</overheidbwb:geldigheidsperiode_startdatum>
    <overheidbwb:geldigheidsperiode_einddatum>9999-12-31</overheidbwb:geldigheidsperiode_einddatum>
    <overheidbwb:zichtperiode_startdatum>2020-01-01</overheidbwb:zichtperiode_startdatum>
    <overheidbwb:locatie_toestand>https://repository.test/bwb/${id}/xml/${id}.xml</overheidbwb:locatie_toestand>
  </overheidbwb:meta></originalData></gzd></recordData></record>`;
}

function page(ids: readonly string[], total: number, next?: number): string {
  const nextTag = next === undefined ? "" : `<nextRecordPosition>${next}</nextRecordPosition>`;
  return `<?xml version="1.0"?><searchRetrieveResponse><numberOfRecords>${total}</numberOfRecords><records>${ids.map(record).join("")}</records>${nextTag}</searchRetrieveResponse>`;
}

/** Two SRU pages (3 regelingen); `gate` holds every answer back until it resolves, `seen` counts requests. */
const upstream = { gate: undefined as Promise<void> | undefined, seen: 0, url: "", server: undefined as Server | undefined };

function answer(req: IncomingMessage, res: ServerResponse): void {
  upstream.seen++;
  const u = new URL(req.url ?? "/", "http://x");
  const body = u.searchParams.get("startRecord") === "3" ? page(["BWBR0000003"], 3) : page(["BWBR0000001", "BWBR0000002"], 3, 3);
  void (upstream.gate ?? Promise.resolve()).then(() => res.writeHead(200, { "content-type": "application/xml" }).end(body));
}

beforeAll(async () => {
  const server = createServer(answer);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no port");
  upstream.server = server;
  upstream.url = `http://127.0.0.1:${addr.port}`;
});

afterAll(() => {
  upstream.server?.close();
});

function index(args: readonly string[], cacheDir: string) {
  const s = spawnMain(["wetten", "index", ...args], { FAKE_UPSTREAM: upstream.url, CACHE_DIR: cacheDir, WETTEN_INDEX: "off" }, ["--preload", FAKE_UPSTREAM_PRELOAD]);
  s.proc.stdin.end();
  return s;
}

async function finished(s: ReturnType<typeof index>) {
  try {
    const code = await s.exited;
    return { code, stdout: s.stdout(), stderr: s.stderr() };
  } finally {
    s.cleanup();
  }
}

/** `p`, or a rejection with `message` after `ms`. */
function withinMs<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

describe("dutch-data wetten index (process)", () => {
  test("builds: exit 0, the summary on stdout, progress on stderr; --quiet: nothing on stdout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dutch-data-wetten-"));
    try {
      const r = await finished(index([], dir));
      expect(r.code).toBe(0);
      expect(r.stdout).toMatch(/^index: 3 regelingen, generatie 1, \d+ s\n$/);
      expect(r.stderr).toContain("INFO wetten index page");
      const q = await finished(index(["--quiet"], dir));
      expect(q).toMatchObject({ code: 0, stdout: "" });
      expect(q.stderr).not.toContain("wetten index page");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("a second run while one builds: busy note on stderr, exit 0; the first finishes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dutch-data-wetten-"));
    let release = (): void => {};
    const children: ReturnType<typeof index>[] = [];
    try {
      upstream.gate = new Promise<void>((r) => (release = r));
      const before = upstream.seen;
      const first = index([], dir);
      children.push(first);
      for (let i = 0; i < 500 && upstream.seen === before; i++) await new Promise((r) => setTimeout(r, 10));
      expect(upstream.seen).toBeGreaterThan(before);
      const secondProc = index([], dir);
      children.push(secondProc);
      // the second must not wait for the gate: it sees the lease and exits at once
      const second = await withinMs(finished(secondProc), 10_000, "the second run did not exit while the first holds the lease");
      expect(second.code).toBe(0);
      expect(second.stdout).toBe("");
      expect(second.stderr).toContain("another process is building the index");
      release();
      const done = await withinMs(finished(first), 10_000, "the first run did not finish after the gate opened");
      expect(done.code).toBe(0);
      expect(done.stdout).toMatch(/^index: 3 regelingen, generatie 1, /);
    } finally {
      release();
      upstream.gate = undefined;
      for (const c of children) {
        c.proc.kill("SIGKILL");
        c.cleanup();
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("an unusable index file (a directory at its path): exit 1, nothing on stdout, not busy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dutch-data-wetten-"));
    try {
      mkdirSync(join(dir, "wetten-index.db"));
      const before = upstream.seen;
      const r = await finished(index([], dir));
      expect(r.code).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain(`wetten index unavailable: cannot use ${join(dir, "wetten-index.db")}`);
      expect(r.stderr).not.toContain("another process is building");
      expect(upstream.seen).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("a one-shot search starts one marked index child; a marked process starts none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dutch-data-wetten-"));
    const log = join(dir, "children.log");
    const recorder = join(dir, "recorder.sh");
    writeFileSync(recorder, `#!/bin/sh\nshift\necho "$DUTCH_DATA_INDEX_CHILD $*" >> "${log}"\n`, { mode: 0o755 });
    const search = (cache: string, env: Record<string, string> = {}) => {
      const s = spawnMain(["wetten", "search", "kinderopvang"], { FAKE_UPSTREAM: upstream.url, CACHE_DIR: join(dir, cache), SPAWN_RECORDER: recorder, ...env }, [
        "--preload",
        FAKE_UPSTREAM_PRELOAD,
        "--preload",
        SPAWN_RECORDER_PRELOAD,
      ]);
      s.proc.stdin.end();
      return finished(s);
    };
    try {
      expect((await search("marked", { DUTCH_DATA_INDEX_CHILD: "1" })).code).toBe(0);
      expect((await search("plain")).code).toBe(0);
      for (let i = 0; i < 500 && !existsSync(log); i++) await new Promise((r) => setTimeout(r, 10));
      expect(readFileSync(log, "utf8")).toBe("1 wetten index --quiet\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
