/**
 * Live smoke tests against the real APIs (network; not part of `bun test`).
 *   bun run test:live                 every source
 *   bun run test:live cbs             one source (file name prefix)
 *   bun run test:live cbs population  cases whose name contains "population"
 *
 * Each test/live/<source>.live.ts exports `cases: LiveCase[]`. A case calls tool handlers through `callTool`
 * (test/support/call-tool.ts, same path as the CLI: decode, handler) and throws on a wrong result.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { closeAll } from "../../src/cache.ts";
import { getConfig } from "../../src/config.ts";
import { ToolInputError as EffectToolInputError } from "../../src/core/errors.ts";
import { ToolInputError } from "../../src/errors.ts";
import { closeTools } from "../support/call-tool.ts";

export { callTool } from "../support/call-tool.ts";

export interface LiveCase {
  name: string;
  run(): Promise<void>;
}

export function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

/** The call fails with a ToolInputError whose message or hint matches `re`. */
export async function rejects(p: Promise<unknown>, re: RegExp): Promise<void> {
  try {
    await p;
  } catch (e) {
    // the old registry throws src/errors.ts's class, the Effect registry src/core/errors.ts's (until Task 24)
    const input = e instanceof ToolInputError || e instanceof EffectToolInputError;
    assert(input && re.test(`${e.message} ${e.hint ?? ""}`), `wrong error: ${(e as Error).message}`);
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
  console.error(`cache: ${getConfig().cacheDir}`);
  let failed = 0;
  let passed = 0;
  for (const f of files) {
    const mod = (await import(join(dir, f))) as { cases: LiveCase[] };
    for (const c of mod.cases) {
      if (caseFilter && !c.name.includes(caseFilter)) continue;
      const t0 = performance.now();
      try {
        await c.run();
        passed++;
        console.error(`ok   ${f.replace(".live.ts", "")} › ${c.name} (${Math.round(performance.now() - t0)} ms)`);
      } catch (err) {
        failed++;
        console.error(`FAIL ${f.replace(".live.ts", "")} › ${c.name}: ${(err as Error).message}`);
      }
    }
  }
  closeAll();
  await closeTools();
  console.error(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

if (import.meta.main) await main();
