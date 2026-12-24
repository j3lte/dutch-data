// Offline: the PdfText service (pdftotext as a scoped child process, the built-in reader) and fileToText, with a fake
// `pdftotext` script on PATH; Debat Direct's route settings (20 s per attempt, its own breaker key).
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { ToolInputError } from "../../../src/core/errors.ts";
import { ddAgenda } from "../../../src/sources/tk/debatdirect.ts";
import { PdfText } from "../../../src/core/pdf-text.ts";
import { fileToText, makePdfTextLayer } from "../../../src/sources/tk/files.ts";
import { runTest, text, world } from "../../support/effect.ts";

const PDF_URL = "https://gegevensmagazijn.tweedekamer.nl/OData/v5/Document/d1/resource";
const dirs: string[] = [];
const PATH = process.env.PATH;

afterEach(() => {
  process.env.PATH = PATH;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * A directory with a fake `pdftotext`: `-v` appends a line to probes.log; a conversion writes its PID and the PDF's
 * path to run.log, then runs `body` (a shell snippet).
 */
function fakePdftotext(body: string): { dir: string; probes(): number; run(): { pid: number; pdf: string } | undefined } {
  const dir = mkdtempSync(join(tmpdir(), "dutch-data-fake-pdftotext-"));
  dirs.push(dir);
  const script = [
    "#!/bin/sh",
    `if [ "$1" = "-v" ]; then echo probe >> "${dir}/probes.log"; exit 0; fi`,
    // args: -enc UTF-8 -nopgbrk <file> -
    `echo "$$ $4" > "${dir}/run.log"`,
    body,
  ].join("\n");
  writeFileSync(join(dir, "pdftotext"), `${script}\n`);
  chmodSync(join(dir, "pdftotext"), 0o755);
  return {
    dir,
    probes: () => (existsSync(join(dir, "probes.log")) ? readFileSync(join(dir, "probes.log"), "utf8").trim().split("\n").length : 0),
    run() {
      if (!existsSync(join(dir, "run.log"))) return undefined;
      const [pid = "", pdf = ""] = readFileSync(join(dir, "run.log"), "utf8").trim().split(" ");
      return pid && pdf ? { pid: Number(pid), pdf } : undefined;
    },
  };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const PDF = new TextEncoder().encode("%PDF-1.7 fake");

describe("PdfText", () => {
  test("pdftotext output is normalised (no trailing spaces, at most one blank line)", async () => {
    const fake = fakePdftotext('printf "Motie  \\n\\n\\n\\nverzoekt de regering \\n"');
    process.env.PATH = `${fake.dir}:${PATH}`;
    const r = await runTest(Effect.flatMap(Effect.service(PdfText), (p) => p.text(PDF, PDF_URL)).pipe(Effect.provide(makePdfTextLayer())));
    expect(r).toEqual({ text: "Motie\n\nverzoekt de regering", bron: "pdf" });
    // the temp dir is gone once the call is done
    expect(existsSync(dirname(fake.run()?.pdf ?? "/nonexistent/x"))).toBe(false);
  });

  test("the child and the probe get no API key and no AUTH_TOKEN; PATH stays, so the command is found by name", async () => {
    const dump = fakePdftotext("env");
    writeFileSync(join(dump.dir, "pdftotext"), `#!/bin/sh\nif [ "$1" = "-v" ]; then env > "${dump.dir}/probe.env"; exit 0; fi\nenv\n`);
    process.env.PATH = `${dump.dir}:${PATH}`;
    const names = ["KEPT", "RDW_APP_TOKEN", "DUTCH_DATA_RDW_APP_TOKEN", "AUTH_TOKEN"];
    const before = names.map((n) => [n, process.env[n]] as const);
    for (const n of names) process.env[n] = n === "KEPT" ? "yes" : "fake-secret";
    try {
      const r = await runTest(Effect.flatMap(Effect.service(PdfText), (p) => p.text(PDF, PDF_URL)).pipe(Effect.provide(makePdfTextLayer())));
      for (const seen of [r.text, readFileSync(join(dump.dir, "probe.env"), "utf8")]) {
        expect(seen).toContain("KEPT=yes");
        expect(seen).not.toContain("fake-secret");
      }
    } finally {
      for (const [n, v] of before) v === undefined ? delete process.env[n] : (process.env[n] = v);
    }
  });

  test("the probe runs once per layer, lazily", async () => {
    const fake = fakePdftotext("echo tekst");
    process.env.PATH = `${fake.dir}:${PATH}`;
    const layer = makePdfTextLayer();
    await runTest(
      Effect.gen(function* () {
        const p = yield* PdfText;
        expect(fake.probes()).toBe(0); // building the layer starts nothing
        expect(yield* p.hasPdftotext).toBe(true);
        expect(yield* p.hasPdftotext).toBe(true);
        yield* p.text(PDF, PDF_URL);
      }).pipe(Effect.provide(layer)),
    );
    expect(fake.probes()).toBe(1);
  });

  test("no pdftotext on PATH: hasPdftotext is false", async () => {
    const empty = mkdtempSync(join(tmpdir(), "dutch-data-empty-path-"));
    dirs.push(empty);
    process.env.PATH = empty;
    expect(await runTest(Effect.flatMap(Effect.service(PdfText), (p) => p.hasPdftotext).pipe(Effect.provide(makePdfTextLayer())))).toBe(false);
  });

  test("interrupting fileToText while pdftotext runs kills the child and removes the temp dir", async () => {
    const fake = fakePdftotext("exec sleep 30");
    process.env.PATH = `${fake.dir}:${PATH}`;
    const seen = await runTest(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(fileToText(PDF_URL, "application/pdf"));
        yield* Effect.promise(() => until(() => fake.run() !== undefined));
        const run = fake.run();
        if (!run) throw new Error("pdftotext did not start");
        expect(alive(run.pid)).toBe(true);
        expect(existsSync(run.pdf)).toBe(true);
        yield* Fiber.interrupt(fiber);
        return run;
      }).pipe(Effect.provide(makePdfTextLayer({ pdfJs: null }))),
      { route: () => new Response(PDF, { headers: { "content-type": "application/pdf" } }) },
    );
    await until(() => !alive(seen.pid));
    expect(existsSync(dirname(seen.pdf))).toBe(false);
  });

  test("no reader at all: NoPdfTextError before any download", async () => {
    const err = await runTest(Effect.flip(fileToText(PDF_URL, "application/pdf")).pipe(Effect.provide(makePdfTextLayer({ pdftotext: false, pdfJs: null }))));
    expect(err).toBeInstanceOf(ToolInputError);
    expect(err.message).toContain("pdftotext");
    expect(world().calls).toHaveLength(0);
  });

  test("a .doc (old Word) file has no extractor: ToolInputError with the URL, nothing downloaded", async () => {
    const err = await runTest(Effect.flip(fileToText(PDF_URL, "application/msword")));
    expect(err).toBeInstanceOf(ToolInputError);
    expect((err as ToolInputError).hint).toContain(PDF_URL);
    expect(world().calls).toHaveLength(0);
  });

  test("a file over 64 MB is a ToolInputError pointing at the URL", async () => {
    const err = await runTest(Effect.flip(fileToText(PDF_URL, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")), {
      route: () => new Response("x", { headers: { "content-length": String(65 * 1024 * 1024) } }),
    });
    expect(err).toBeInstanceOf(ToolInputError);
    expect(err.message).toContain("too large");
    expect((err as ToolInputError).hint).toContain(PDF_URL);
  });
});

describe("Debat Direct route settings", () => {
  test("20 s per attempt: a hanging request is aborted at 20 s, not before", async () => {
    const aborted = await runTest(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(ddAgenda("2020-01-06").pipe(Effect.exit));
        const flush = Effect.promise(() => new Promise((r) => setTimeout(r, 20)));
        // a loaded CI runner can take longer than one flush to issue the request: wait for it (up to ~5 s real time)
        for (let i = 0; i < 250 && world().calls.length === 0; i++) yield* flush;
        const first = world().calls[0];
        if (!first?.signal) throw new Error("no request");
        yield* TestClock.adjust(19_900);
        yield* flush;
        const before = first.signal.aborted;
        yield* TestClock.adjust(200);
        yield* flush;
        const after = first.signal.aborted;
        yield* Fiber.interrupt(fiber);
        return { before, after };
      }),
      {
        clock: "test",
        route: (_, call) => new Promise<Response>((resolve) => call.signal?.addEventListener("abort", () => resolve(text("aborted", 504)), { once: true })),
      },
    );
    expect(aborted).toEqual({ before: false, after: true });
  });
  // its own breaker key (tk-debatdirect): debatdirect.test.ts, "its own breaker and staleness"
});
