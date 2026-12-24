/**
 * The download route on real servers and sockets: what only the platform's HTTP server can show (a cut body, a client
 * that leaves or stops reading). The scenarios are in test/fixtures/node/download-server.mjs, run under Bun in-process
 * and under node as a child.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

const FIXTURE = join(import.meta.dir, "..", "fixtures", "node", "download-server.mjs");

interface Answer {
  status: number;
  headers: Record<string, string>;
  body: string;
  /** Nothing tells the client that the document is not all there. */
  looksWhole: boolean;
}

interface Result {
  limit?: { dropped: string; reused: string; openBefore: boolean; destroyed: boolean; stalled: Answer };
  unparsed: Answer[];
  old: Answer;
  oldDeclared: Answer;
  shutdown: { waiting: Answer; streaming: Answer; sources: string[]; lines: string[] };
  stderr: string;
  big: { sha: string; length: string | null };
  bigDeclared: { sha: string; length: string | null };
  head: { status: number; headers: Record<string, string> };
  cut: Answer;
  cutDeclared: Answer;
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

/** A child per runtime, so that what the server itself prints can be seen; not `spawnSync`: other tests go on. */
const children = new Set<ChildProcess>();
// a fixture that hangs would outlive the test run
afterAll(() => {
  for (const child of children) child.kill("SIGKILL");
});

function under(command: string): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [FIXTURE], { stdio: ["ignore", "pipe", "pipe"] });
    children.add(child);
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.on("error", reject);
    child.on("close", (code) => {
      children.delete(child);
      const stderr = Buffer.concat(err).toString();
      if (code !== 0) return reject(new Error(`fixture exit ${code}: ${stderr}`));
      resolve({ ...(JSON.parse(Buffer.concat(out).toString()) as Result), stderr });
    });
  });
}

interface Runtime {
  /** Whether the fixture runs the time-limit scenario. */
  timeLimit: boolean;
  /** The Content-Length of a download whose source declared one. */
  declared: string | null;
  /** How an HTTP/1.0 client is answered when the source gave no length. */
  http10: { status: number; results: string[] };
}

const MB = 1024 * 1024;
/** Of the source's 64 MB: well short of all, and above what either runtime itself buffers. */
const BUFFERED = 32 * MB;

const resultsOf = (lines: string[]) =>
  lines
    .filter((l) => l.includes(" INFO download "))
    .map((l) => /result=("[^"]*"|\S+)/.exec(l)?.[1])
    .sort();

function serverTests(run: () => Promise<Result>, runtime: Runtime): void {
  let result: Result;
  beforeAll(async () => {
    result = await run();
  }, 60_000);

  // node only: Bun closes such a connection itself
  test.skipIf(!runtime.timeLimit)("at the time limit a client that stopped reading loses its connection", () => {
    const { openBefore, destroyed, stalled } = result.limit as NonNullable<Result["limit"]>;
    expect([openBefore, destroyed]).toEqual([true, true]);
    expect([stalled.status, stalled.looksWhole]).toEqual([200, false]);
  });

  test.skipIf(!runtime.timeLimit)("the time limit of a completed download goes with its request: the connection stays", () => {
    expect([result.limit?.dropped, result.limit?.reused]).toEqual(["timer dropped", "answered"]);
  });

  test("8 MB arrive whole, from a chunked source or one that declares the length", () => {
    expect(result.big).toEqual({ sha: result.expected, length: null });
    expect(result.bigDeclared).toEqual({ sha: result.expected, length: runtime.declared });
  });

  test("HEAD has the document's headers and no Content-Length", () => {
    expect(result.head.status).toBe(200);
    expect(result.head.headers["content-type"]).toBe("application/json");
    expect(result.head.headers["content-disposition"]).toBe('attachment; filename="doc.json"');
    expect(result.head.headers["content-length"]).toBeUndefined();
    expect(result.head.headers["referrer-policy"]).toBe("no-referrer");
  });

  test("a source that breaks off halfway cuts the client's connection", () => {
    expect([result.cut.status, result.cutDeclared.status]).toEqual([200, 200]);
    expect([result.cut.looksWhole, result.cutDeclared.looksWhole]).toEqual([false, false]);
  });

  test("a client that disconnects closes the source, before and after the source answered", () => {
    expect([result.disconnect, result.leftEarly]).toEqual(["source closed", "source closed"]);
  });

  test("a client that stops reading stops the source", () => {
    expect(result.stalled).toBe("waiting for drain");
    expect(result.sent).toBeLessThan(BUFFERED);
  });

  test("an HTTP/1.0 client never takes a cut document for a whole one", () => {
    expect(result.oldDeclared.looksWhole).toBe(false);
    expect(result.old.status).toBe(runtime.http10.status);
    // an error answer is whole; a document must not be
    if (runtime.http10.status !== 505) return expect(result.old.looksWhole).toBe(false);
    expect(result.old.body).toBe("This download needs HTTP/1.1.");
    expect(result.old.headers["x-content-type-options"]).toBe("nosniff");
    expect(result.old.headers["cache-control"]).toBe("no-store");
    expect(result.oldDeclared.status).toBe(200);
  });

  test("at shutdown the waiting client gets a 503, the streaming one a cut, and the source is let go", () => {
    const { waiting, streaming, sources, lines } = result.shutdown;
    expect([waiting.status, waiting.body]).toEqual([503, "The server is shutting down."]);
    expect(waiting.headers["x-content-type-options"]).toBe("nosniff");
    expect(waiting.headers["cache-control"]).toBe("no-store");
    expect(waiting.headers["x-robots-tag"]).toBe("noindex");
    expect([streaming.status, streaming.looksWhole]).toEqual([200, false]);
    expect(sources).toEqual(["source closed", "source closed"]);
    expect(resultsOf(lines)).toEqual(["interrupted", "interrupted"]);
  });

  // At shutdown Bun.serve prints Effect's "All fibers interrupted" for a body that was still streaming: the interrupt
  // comes from outside the stream, so the route cannot turn it into a silent failure
  test("the server prints nothing besides its log, and nothing of ours at shutdown", () => {
    const [serving, stopping] = result.stderr.split("-- shutdown --\n");
    expect(serving).toBe("");
    expect(stopping).not.toContain("test-key-1234567890");
    expect(stopping).not.toMatch(/https?:\/\/|download\/[A-Za-z0-9_-]{43}/);
  });

  test("a request target that does not parse is a plain 400, logged without a stack", () => {
    const [relative, absolute] = result.unparsed as [Answer, Answer];
    expect([relative.status, relative.body]).toEqual([400, "bad request"]);
    // Bun rewrites an absolute target that does not parse before we see it
    expect(absolute.status).toBeGreaterThanOrEqual(400);
    expect(absolute.status).toBeLessThan(500);
    expect(result.lines.filter((l) => l.includes("path=<invalid> status=400")).length).toBeGreaterThanOrEqual(1);
    expect(result.lines.filter((l) => l.includes(" ERROR "))).toEqual([]);
  });

  test("one download line per transfer; no key, code or source URL in any line", () => {
    expect(resultsOf(result.lines)).toEqual(["interrupted", "interrupted", "interrupted", "complete", "complete", "network", "network", ...runtime.http10.results].sort());
    const log = result.lines.join("\n");
    expect(log).not.toContain("test-key-1234567890");
    expect(log).not.toMatch(/[A-Za-z0-9_-]{43}/);
    expect(log).not.toMatch(/url=http:\/\/127\.0\.0\.1:\d+\/(big|cut|hang|silent|flood)/);
  });
}

// Bun drops the Content-Length of a body that arrives as it is read (the answer is chunked, so a cut still shows), and
// resets an HTTP/1.0 connection whose body failed
describe("download route on the Bun server", () => serverTests(() => under(process.execPath), { timeLimit: false, declared: null, http10: { status: 200, results: ["network", "network"] } }));

describe.skipIf(NODE_PROBLEM !== undefined)(`download route on the node server${NODE_PROBLEM ? `: skipped, ${NODE_PROBLEM}` : ""}`, () =>
  serverTests(() => under("node"), { timeLimit: true, declared: String(8 * MB), http10: { status: 505, results: ["http/1.0", "network"] } }),
);
