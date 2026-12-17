import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { isLoopbackHost } from "../src/mcp/serve.ts";
import { send } from "../src/runtime/serve-node.ts";

describe("isLoopbackHost", () => {
  test.each([
    ["127.0.0.1", true],
    ["127.1.2.3", true],
    ["::1", true],
    ["[::1]", true],
    ["localhost", true],
    ["LOCALHOST", true],
    ["0.0.0.0", false],
    ["::", false],
    ["192.168.1.10", false],
    ["example.org", false],
  ])("%s → %p", (host, expected) => {
    expect(isLoopbackHost(host)).toBe(expected);
  });
});

/** A ServerResponse stand-in whose socket buffer is always full (write() returns false). */
class StuckResponse extends EventEmitter {
  headersSent = false;
  destroyed = false;
  writableEnded = false;
  writes = 0;
  writeHead(): this {
    this.headersSent = true;
    return this;
  }
  flushHeaders(): void {}
  write(): boolean {
    this.writes++;
    return false;
  }
  end(): void {
    this.writableEnded = true;
  }
}

describe("node adapter send()", () => {
  test("a client that disconnects while the writer waits for drain does not hang it; the body is cancelled", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(new Uint8Array(64 * 1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    const out = new StuckResponse();
    const sending = send(new Response(body), out as unknown as ServerResponse);
    await new Promise((r) => setTimeout(r, 20));
    expect(out.writes).toBe(1); // waiting for drain
    out.destroyed = true;
    out.emit("close");
    const settled = await Promise.race([sending.then(() => "done"), new Promise((r) => setTimeout(() => r("hung"), 1000))]);
    expect(settled).toBe("done");
    expect(cancelled).toBe(true);
    expect(out.writes).toBe(1);
  });

  test("an error on the response also releases the writer", async () => {
    const out = new StuckResponse();
    const sending = send(new Response(new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(1024)) })), out as unknown as ServerResponse);
    await new Promise((r) => setTimeout(r, 20));
    out.emit("error", new Error("EPIPE"));
    const settled = await Promise.race([sending.then(() => "done"), new Promise((r) => setTimeout(() => r("hung"), 1000))]);
    expect(settled).toBe("done");
  });
});
