/**
 * Live smoke tests against the real APIs (network; not part of `bun test`).
 *   bun run test:live                 every source
 *   bun run test:live cbs             one source (file name prefix)
 *   bun run test:live cbs population  cases whose name contains "population"
 *
 * Each test/live/<source>.live.ts exports `cases: LiveCase[]`. A case calls tool handlers through `callTool`
 * (test/support/call-tool.ts, same path as the CLI: decode, handler) and throws on a wrong result. A case with
 * `needsKey` is skipped, and says so with what is missing, when the keys it names are not set.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { type Config, loadConfig, type SourceEnvName } from "../../src/core/config.ts";
import { ToolInputError } from "../../src/core/errors.ts";
import { keyUsable } from "../../src/core/keys.ts";
import { closeTools } from "../support/call-tool.ts";

export { callForFile, callTool } from "../support/call-tool.ts";

export interface LiveCase {
  name: string;
  /** The key the calls of this case need: one, all of several, or any one of several. */
  needsKey?: SourceEnvName | { all: readonly SourceEnvName[] } | { oneOf: readonly SourceEnvName[] };
  run(): Promise<void>;
}

/** Why the case cannot run here, or undefined. */
export function skipReason(c: Pick<LiveCase, "needsKey">, config: Config): string | undefined {
  const need = c.needsKey;
  if (need === undefined) return undefined;
  if (typeof need === "object" && "oneOf" in need) {
    return need.oneOf.some((name) => keyUsable(config, name)) ? undefined : `neither of ${need.oneOf.join(", ")} is set`;
  }
  const missing = (typeof need === "string" ? [need] : need.all).filter((name) => !keyUsable(config, name));
  return missing.length ? `${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} not set` : undefined;
}

export function summary(passed: number, failed: number, skipped: number): string {
  return `${passed} passed, ${failed} failed, ${skipped} skipped (no key)`;
}

export function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

/** The call fails with a ToolInputError whose message or hint matches `re`. */
export async function rejects(p: Promise<unknown>, re: RegExp): Promise<void> {
  try {
    await p;
  } catch (e) {
    assert(e instanceof ToolInputError && re.test(`${e.message} ${e.hint ?? ""}`), `wrong error: ${(e as Error).message}`);
    return;
  }
  throw new Error("expected a ToolInputError");
}

async function main(): Promise<void> {
  const [fileFilter, caseFilter] = process.argv.slice(2);
  const dir = import.meta.dirname;
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".live.ts") && (!fileFilter || f.startsWith(fileFilter)))
    .sort();
  const config = loadConfig(process.env);
  console.error(`cache: ${config.cacheDir}`);
  let failed = 0;
  let passed = 0;
  let skipped = 0;
  for (const f of files) {
    const mod = (await import(join(dir, f))) as { cases: LiveCase[] };
    for (const c of mod.cases) {
      if (caseFilter && !c.name.includes(caseFilter)) continue;
      const source = f.replace(".live.ts", "");
      const reason = skipReason(c, config);
      if (reason) {
        skipped++;
        console.error(`skip ${source} › ${c.name}: ${reason}`);
        continue;
      }
      const t0 = performance.now();
      try {
        await c.run();
        passed++;
        console.error(`ok   ${source} › ${c.name} (${Math.round(performance.now() - t0)} ms)`);
      } catch (err) {
        failed++;
        console.error(`FAIL ${source} › ${c.name}: ${(err as Error).message}`);
      }
    }
  }
  await closeTools();
  console.error(`\n${summary(passed, failed, skipped)}`);
  process.exit(failed ? 1 : 0);
}

if (import.meta.main) await main();
