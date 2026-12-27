import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { formatLogLine, loggerLayer } from "../../src/core/log.ts";

const NOW = new Date("2026-12-17T10:00:00.000Z");

describe("formatLogLine", () => {
  test("one line per event: field values with whitespace, quotes or control chars are quoted and escaped", () => {
    const out = formatLogLine(
      "info",
      "http",
      {
        plain: "GET",
        spaced: "a b",
        newline: "x\nINFO forged",
        quote: 'say "hi"',
        tab: "a\tb",
        esc: "\u001b[31mred",
        sep: "a\u2028b",
        n: 42,
        obj: { k: "v w" },
        gone: undefined,
      },
      NOW,
    );
    expect(out).not.toContain("\n");
    expect(out.startsWith("2026-12-17T10:00:00.000Z INFO http")).toBe(true);
    expect(out).toContain(" plain=GET");
    expect(out).toContain(' spaced="a b"');
    expect(out).toContain(' newline="x\\nINFO forged"');
    expect(out).toContain(' quote="say \\"hi\\""');
    expect(out).toContain(' tab="a\\tb"');
    expect(out).toContain(' esc="\\u001b[31mred"');
    expect(out).toContain(' sep="a\\u2028b"');
    expect(out).toContain(" n=42");
    expect(out).toContain(' obj={"k":"v w"}');
    expect(out).not.toContain("gone=");
  });

  test("half an emoji in the message or an unquoted field becomes U+FFFD", () => {
    const out = formatLogLine("info", "cut\ud83d", { q: "ab\ude00", whole: "\ud83d\ude00" }, NOW);
    expect(out).toBe("2026-12-17T10:00:00.000Z INFO cut\ufffd q=ab\ufffd whole=\ud83d\ude00");
  });

  test("control characters in the message are escaped too", () => {
    const out = formatLogLine("debug", "sdk said\nERROR fake", {}, NOW);
    expect(out).not.toContain("\n");
    expect(out).toContain("DEBUG sdk said\\nERROR fake");
  });
});

describe("loggerLayer", () => {
  test("annotations become fields; warning maps to WARN", async () => {
    const lines: string[] = [];
    await Effect.runPromise(
      Effect.logWarning("breaker open").pipe(Effect.annotateLogs({ source: "tk" }), Effect.provide(loggerLayer("info", (l) => lines.push(l)))),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\S+Z WARN breaker open source=tk$/);
  });

  test("levels below the threshold are dropped", async () => {
    const lines: string[] = [];
    await Effect.runPromise(
      Effect.logDebug("quiet").pipe(Effect.andThen(Effect.logInfo("loud")), Effect.provide(loggerLayer("info", (l) => lines.push(l)))),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("INFO loud");
  });

  test("default writer: one line on stderr, nothing on stdout", async () => {
    const out0 = process.stdout.write.bind(process.stdout);
    const err0 = process.stderr.write.bind(process.stderr);
    let out = "";
    let err = "";
    const grab = (sink: (s: string) => void) =>
      ((c: string | Uint8Array) => {
        sink(typeof c === "string" ? c : Buffer.from(c).toString("utf8"));
        return true;
      }) as typeof process.stdout.write;
    process.stdout.write = grab((s) => (out += s));
    process.stderr.write = grab((s) => (err += s));
    try {
      await Effect.runPromise(Effect.logError("boom").pipe(Effect.provide(loggerLayer("debug"))));
    } finally {
      process.stdout.write = out0;
      process.stderr.write = err0;
    }
    expect(out).toBe("");
    expect(err).toMatch(/^\S+Z ERROR boom\n$/);
  });
});
