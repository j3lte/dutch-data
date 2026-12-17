import { afterEach, describe, expect, test } from "bun:test";
import { log, setLogLevel } from "../src/log.ts";

afterEach(() => setLogLevel("error"));

/** Run `fn` with process.stderr.write captured; returns everything written. */
function capture(fn: () => void): string {
  const original = process.stderr.write.bind(process.stderr);
  let out = "";
  process.stderr.write = ((chunk: string | Uint8Array) => {
    out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  try {
    fn();
  } finally {
    process.stderr.write = original;
  }
  return out;
}

describe("log", () => {
  test("one line per event: field values with whitespace, quotes or control chars are quoted and escaped", () => {
    setLogLevel("info");
    const out = capture(() =>
      log.info("http", {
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
      }),
    );
    expect(out.endsWith("\n")).toBe(true);
    expect(out.slice(0, -1)).not.toContain("\n");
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

  test("control characters in the message are escaped too", () => {
    setLogLevel("debug");
    const out = capture(() => log.debug("sdk said\nERROR fake"));
    expect(out.slice(0, -1)).not.toContain("\n");
    expect(out).toContain("sdk said\\nERROR fake");
  });

  test("levels below the threshold are dropped", () => {
    setLogLevel("warn");
    expect(capture(() => log.info("quiet"))).toBe("");
    expect(capture(() => log.warn("loud"))).toContain("WARN loud");
  });
});
