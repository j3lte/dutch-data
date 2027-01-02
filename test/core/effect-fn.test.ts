// Every effectful function is an `Effect.fn("<area>.<name>")`: a tracing span and a named frame in error causes.
// The scan below keeps the names unique, so a span or a cause points at exactly one function.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { Cause, Effect, Exit } from "effect";

const ROOT = join(import.meta.dirname, "..", "..");

const probe = Effect.fn("core.probe")(function* (fail: boolean) {
  const span = yield* Effect.currentSpan;
  if (fail) return yield* Effect.fail(new Error("boom"));
  return span.name;
});

function tsFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) tsFiles(path, acc);
    else if (path.endsWith(".ts")) acc.push(path);
  }
  return acc;
}

/** Every `Effect.fn("…")` name in src/, with the files that use it. */
function spanNames(): Map<string, string[]> {
  const names = new Map<string, string[]>();
  for (const file of tsFiles(join(ROOT, "src"))) {
    for (const m of readFileSync(file, "utf8").matchAll(/Effect\.fn\(\s*"([^"]+)"/g)) {
      const name = m[1] ?? "";
      names.set(name, [...(names.get(name) ?? []), relative(ROOT, file)]);
    }
  }
  return names;
}

describe("Effect.fn", () => {
  test("runs inside a span named after the function", async () => {
    expect(await Effect.runPromise(probe(false))).toBe("core.probe");
  });

  test("a failure's cause names the function", async () => {
    const exit = await Effect.runPromiseExit(probe(true));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("core.probe");
  });

  test("span names in src/ are unique and <area>.<name>", () => {
    const names = spanNames();
    expect(names.size).toBeGreaterThan(250);
    const dupes = [...names].filter(([, files]) => files.length > 1);
    expect(dupes).toEqual([]);
    const bad = [...names.keys()].filter((n) => !/^(core|app|cbs|politie|tk|rechtspraak|overheid|wetten|rws|ndw|rdw|pdok|lucht|knmi|tenderned|bekendmakingen|raad|algoritmes|rijksfin|woo|kiesraad|duo|rivm|rce|cbg|roo|dso|bodem|kadaster|shared)\.[A-Za-z0-9_.]+$/.test(n));
    expect(bad).toEqual([]);
  });
});
