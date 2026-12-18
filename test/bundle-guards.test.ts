import { describe, expect, test } from "bun:test";
import { bunPlatformLeaks, type BuildMeta } from "../scripts/bundle-guards.ts";

const PB = "node_modules/@effect/platform-bun/dist/index.js";

function meta(inputs: Record<string, { path: string; kind: string }[]>): BuildMeta {
  return { inputs: Object.fromEntries(Object.entries(inputs).map(([p, imports]) => [p, { imports }])) };
}

describe("bunPlatformLeaks", () => {
  test("none when only src/runtime/bun.ts imports @effect/platform-bun and it is loaded by import()", () => {
    const m = meta({
      "src/runtime/index.ts": [{ path: "src/runtime/bun.ts", kind: "dynamic-import" }],
      "src/runtime/bun.ts": [{ path: PB, kind: "import-statement" }],
      [PB]: [{ path: "node_modules/@effect/platform-bun/dist/BunRuntime.js", kind: "import-statement" }],
    });
    expect(bunPlatformLeaks(m)).toEqual([]);
  });

  test("a static import of src/runtime/bun.ts puts it on the Node path", () => {
    const m = meta({ "src/main.ts": [{ path: "src/runtime/bun.ts", kind: "import-statement" }] });
    expect(bunPlatformLeaks(m)).toEqual(["src/main.ts imports src/runtime/bun.ts statically"]);
  });

  test("@effect/platform-bun imported anywhere else, even dynamically", () => {
    const m = meta({
      "src/app/cli.ts": [{ path: PB, kind: "import-statement" }],
      "src/app/http/server.ts": [{ path: "node_modules/@effect/platform-bun/dist/BunHttpServer.js", kind: "dynamic-import" }],
    });
    expect(bunPlatformLeaks(m)).toEqual([
      `src/app/cli.ts imports ${PB} (only src/runtime/bun.ts may)`,
      "src/app/http/server.ts imports node_modules/@effect/platform-bun/dist/BunHttpServer.js (only src/runtime/bun.ts may)",
    ]);
  });

  test("paths relative to another working directory are recognised too", () => {
    const m = meta({ "../x/src/main.ts": [{ path: "../x/src/runtime/bun.ts", kind: "import-statement" }] });
    expect(bunPlatformLeaks(m)).toEqual(["../x/src/main.ts imports ../x/src/runtime/bun.ts statically"]);
  });
});
