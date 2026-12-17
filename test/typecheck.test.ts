import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// `typescript` (6: compiler API for scripts/complexity.ts, tsserver for editors) and the `typescript-native` alias
// (7, the native compiler) both declare a `tsc` bin, and which one bun links into node_modules/.bin depends on install
// order. `bun run typecheck` therefore runs TypeScript 7 by path; these tests fail if that ever stops being TS 7.
const root = join(import.meta.dirname, "..");
const TSC = "node_modules/typescript-native/bin/tsc";

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(join(root, path), "utf8"));
}

describe("typecheck runs TypeScript 7", () => {
  test("the script calls typescript-native's tsc by path, not the shared `tsc` bin", () => {
    expect(readJson("package.json")).toMatchObject({ scripts: { typecheck: `bun ${TSC} --noEmit` } });
  });

  test("node_modules/typescript-native is TypeScript 7", () => {
    expect(readJson("node_modules/typescript-native/package.json")).toMatchObject({
      name: "typescript",
      version: expect.stringMatching(/^7\./),
    });
  });

  test("that tsc reports version 7", () => {
    const r = spawnSync(process.execPath, [TSC, "--version"], { cwd: root, encoding: "utf8", timeout: 30_000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^Version 7\./);
  });
});
