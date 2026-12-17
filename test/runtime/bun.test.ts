/** Bun platform layer options (src/runtime/bun.ts). */
import { describe, expect, test } from "bun:test";
import { serveOptions } from "../../src/runtime/bun.ts";

describe("Bun HTTP server options", () => {
  test("idle connections close after 255 s (Bun's maximum), in-flight calls are interrupted at shutdown", () => {
    expect(serveOptions({ host: "127.0.0.1", port: 3000 })).toEqual({ hostname: "127.0.0.1", port: 3000, idleTimeout: 255, disablePreemptiveShutdown: true });
  });
});
