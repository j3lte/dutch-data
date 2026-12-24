/**
 * The download route on real servers and sockets: what only the platform's HTTP server can show (a cut body, a client
 * that leaves or stops reading). The scenarios are in test/fixtures/node/download-server.mjs, run under Bun in-process
 * and under node as a child.
 */
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { beforeAll, describe, expect, test } from "bun:test";

const FIXTURE = join(import.meta.dir, "..", "fixtures", "node", "download-server.mjs");

interface Result {
  big: { sha: string; length: string | null };
  bigDeclared: { sha: string; length: string | null };
  head: { status: number; headers: Record<string, string> };
  cut: string;
  cutDeclared: string;
  disconnect: string;
  leftEarly: string;
  stalled: string;
  sent: number;
  expected: string;
  lines: string[];
}

/** Why the node fixture can't run here (no `node` on PATH, or one older than 24 that can't import .ts), or undefined. */
function nodeProblem(): string | undefined {
  const node = Bun.which("node");
  if (!node) return "no node on PATH";
  const version = spawnSync(node, ["--version"], { encoding: "utf8" }).stdout.trim();
  const major = Number(/^v(\d+)/.exec(version)?.[1]);
  return major >= 24 ? undefined : `node ${version || "of unknown version"} on PATH, needs >= 24`;
}

const NODE_PROBLEM = nodeProblem();
// bun test lists skipped tests by count only: say why
if (NODE_PROBLEM) console.warn(`http-downloads-server.test.ts: skipping the node server tests: ${NODE_PROBLEM}`);

async function underBun(): Promise<Result> {
  const fixture = (await import(FIXTURE)) as { scenarios(): Promise<Result> };
  return fixture.scenarios();
}

/** A child, not `spawnSync`: the other tests of this run go on meanwhile. */
function underNode(): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn("node", [FIXTURE], { stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`node fixture exit ${code}: ${Buffer.concat(err).toString()}`));
      resolve(JSON.parse(Buffer.concat(out).toString()) as Result);
    });
  });
}

interface Runtime {
  /** The Content-Length of a download whose source declared one. */
  declared: string | null;
  /** The most a source may have sent to a client that stopped reading: what the runtime itself buffers. */
  buffered: number;
}

const MB = 1024 * 1024;

function serverTests(run: () => Promise<Result>, runtime: Runtime): void {
  let result: Result;
  beforeAll(async () => {
    result = await run();
  }, 60_000);

  test("8 MB arrive whole, from a chunked source or one that declares the length", () => {
    expect(result.big).toEqual({ sha: result.expected, length: null });
    expect(result.bigDeclared).toEqual({ sha: result.expected, length: runtime.declared });
  });

  test("HEAD has the document's headers and no Content-Length", () => {
    expect(result.head.status).toBe(200);
    expect(result.head.headers["content-type"]).toBe("application/json");
    expect(result.head.headers["content-disposition"]).toBe('attachment; filename="doc.json"');
    expect(result.head.headers["content-length"]).toBeUndefined();
  });

  test("a source that breaks off halfway makes the client's read fail", () => {
    expect([result.cut, result.cutDeclared]).toEqual(["failed", "failed"]);
  });

  test("a client that disconnects closes the source, before and after the source answered", () => {
    expect([result.disconnect, result.leftEarly]).toEqual(["source closed", "source closed"]);
  });

  test("a client that stops reading stops the source", () => {
    expect(result.stalled).toBe("waiting for drain");
    expect(result.sent).toBeLessThan(runtime.buffered);
  });

  test("one download line per transfer; no key, code or source URL in any line", () => {
    const downloads = result.lines.filter((l) => l.includes(" INFO download "));
    expect(downloads.map((l) => /result=("[^"]*"|\S+)/.exec(l)?.[1]).sort()).toEqual(
      ['"client gone"', '"client gone"', '"client gone"', "complete", "complete", "network", "network"].sort(),
    );
    const log = result.lines.join("\n");
    expect(log).not.toContain("test-key-1234567890");
    expect(log).not.toMatch(/[A-Za-z0-9_-]{43}/);
    expect(log).not.toMatch(/url=http:\/\/127\.0\.0\.1:\d+\/(big|cut|hang|silent|flood)/);
  });
}

// Bun drops the Content-Length of a body that arrives as it is read (the answer is chunked, so a cut still shows), and
// its fetch and server together hold 7 to 11 MB for a client that stopped reading, with or without this route
describe("download route on the Bun server", () => serverTests(underBun, { declared: null, buffered: 16 * MB }));

describe.skipIf(NODE_PROBLEM !== undefined)(`download route on the node server${NODE_PROBLEM ? `: skipped, ${NODE_PROBLEM}` : ""}`, () =>
  serverTests(underNode, { declared: String(8 * MB), buffered: 8 * MB }),
);
