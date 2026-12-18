/** The entry point's last resort (src/runtime/index.ts `startFailed`): the platform did not load. */
import { afterEach, describe, expect, test } from "bun:test";
import { startFailed } from "../../src/runtime/index.ts";

describe("startFailed", () => {
  afterEach(() => {
    process.exitCode = 0;
  });

  test("one short line on stderr and exit code 1; stdout stays clean", () => {
    const err: string[] = [];
    startFailed(new Error("Cannot find module './bun.ts'"), (s) => void err.push(s));
    expect(err).toEqual(["dutch-data: cannot start: Cannot find module './bun.ts'\n"]);
    expect(process.exitCode).toBe(1);
  });

  test("a non-Error rejection is printed as text", () => {
    const err: string[] = [];
    startFailed("nope", (s) => void err.push(s));
    expect(err).toEqual(["dutch-data: cannot start: nope\n"]);
  });
});
