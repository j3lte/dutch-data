/** Shared shutdown of the stdio and HTTP servers (src/mcp/shutdown.ts). */
import { afterEach, describe, expect, test } from "bun:test";
import { onShutdown } from "../src/mcp/shutdown.ts";

const before = { int: process.listenerCount("SIGINT"), term: process.listenerCount("SIGTERM") };
afterEach(() => {
  // drop the once-listeners a test left behind
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    const ls = process.listeners(sig);
    for (const l of ls.slice(sig === "SIGINT" ? before.int : before.term)) process.off(sig, l);
  }
});

describe("onShutdown", () => {
  test("closes once, then exits with the code of the first trigger", async () => {
    const events: string[] = [];
    const shutdown = onShutdown(
      async () => {
        events.push("close");
      },
      (code) => events.push(`exit ${code}`),
    );
    await Promise.all([shutdown(0), shutdown(143)]);
    await shutdown(130);
    expect(events).toEqual(["close", "exit 0"]);
  });
  test("SIGINT and SIGTERM get one listener each; SIGTERM exits 143", async () => {
    const codes: number[] = [];
    onShutdown(async () => undefined, (c) => codes.push(c));
    expect(process.listenerCount("SIGINT")).toBe(before.int + 1);
    expect(process.listenerCount("SIGTERM")).toBe(before.term + 1);
    // call our own listener only: emitting SIGTERM would also reach the test runner's handlers
    const term = process.listeners("SIGTERM").at(-1) as () => void;
    term();
    await Bun.sleep(0);
    expect(codes).toEqual([143]);
  });
});
