import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { INDEX_CHILD_ENV, processSpawner, SpawnChild, spawnIndexChild } from "../../../src/sources/wetten/spawn.ts";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dutch-data-spawn-unit-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Starts a shell that writes the marker it was given to a file; undefined when nothing was started. */
async function markerOfChild(env: Record<string, string | undefined>): Promise<{ started: boolean; marker: string | undefined }> {
  const out = join(dir, "marker");
  const started = await Effect.runPromise(processSpawner(env)("/bin/sh", ["-c", `printf '%s' "$${INDEX_CHILD_ENV}" > "$1.tmp" && mv "$1.tmp" "$1"`, "sh", out]));
  for (let i = 0; started && i < 500 && !existsSync(out); i++) await Bun.sleep(10);
  return { started, marker: existsSync(out) ? readFileSync(out, "utf8") : undefined };
}

describe("index child spawner", () => {
  test("the child gets no API key and no AUTH_TOKEN", async () => {
    const out = join(dir, "env");
    const env = { PATH: process.env.PATH, KEPT: "yes", RDW_APP_TOKEN: "fake-key-1", DUTCH_DATA_RDW_APP_TOKEN: "fake-key-2", AUTH_TOKEN: "fake-token" };
    expect(await Effect.runPromise(processSpawner(env)("/bin/sh", ["-c", 'env > "$1.tmp" && mv "$1.tmp" "$1"', "sh", out]))).toBe(true);
    for (let i = 0; i < 500 && !existsSync(out); i++) await Bun.sleep(10);
    const seen = readFileSync(out, "utf8");
    expect(seen).toContain("KEPT=yes");
    expect(seen).not.toContain("fake-");
  });

  test("starts nothing unless the entry point provides a spawner", async () => {
    // a script that imports the source is process.argv[1] itself: re-running it would start copies without end
    const spawner = await Effect.runPromise(SpawnChild.pipe(Effect.map((s) => s)));
    expect(await Effect.runPromise(spawner("/bin/sh", ["-c", `: > "${join(dir, "ran")}"`]))).toBe(false);
    expect(await Effect.runPromise(spawnIndexChild())).toBe(false);
    expect(existsSync(join(dir, "ran"))).toBe(false);
  });

  test("the process spawner marks its child", async () => {
    expect(await markerOfChild({ PATH: process.env.PATH })).toEqual({ started: true, marker: "1" });
  });

  test("a marked process starts nothing", async () => {
    expect(await markerOfChild({ PATH: process.env.PATH, [INDEX_CHILD_ENV]: "1" })).toEqual({ started: false, marker: undefined });
  });
});
