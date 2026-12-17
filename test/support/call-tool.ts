/**
 * `callTool` for the live tests: run a tool by name with raw input, the CLI's way (decode, then the handler, no
 * deadline), returning the handler's data. A tool of the Effect registry (`src/app/registry.ts`) runs on the real
 * services (env config, cache, fetch) and throws its failure as is (ToolInputError, UpstreamError, ...); a tool still in
 * the old registry runs through its zod schema. Both registries until the old one is removed (Task 24).
 */
import { Cause, Effect, Exit, Layer, ManagedRuntime, Schema } from "effect";
import { servicesLayer } from "../../src/app/cli.ts";
import { registerLimits, sources as effectSources } from "../../src/app/registry.ts";
import { loadConfig } from "../../src/config.ts";
import { loggerLayer } from "../../src/core/log.ts";
import type { ToolDef, ToolServices } from "../../src/core/tool.ts";
import { sources as oldSources } from "../../src/sources/index.ts";
import { effectTools as tkEffectTools } from "../../src/sources/tk/index.ts";

// the tk Effect tools are in neither registry until Task 23
const effectTools = new Map<string, ToolDef>([...effectSources.flatMap((s) => s.tools), ...tkEffectTools].map((t) => [t.name, t] as const));

let runtime: ManagedRuntime.ManagedRuntime<ToolServices, never> | undefined;

/** One runtime per process: one set of DB handles, one throttle per source, as in the server. */
function services(): ManagedRuntime.ManagedRuntime<ToolServices, never> {
  if (!runtime) {
    const config = loadConfig(process.env);
    runtime = ManagedRuntime.make(Layer.merge(servicesLayer(config), loggerLayer(config.logLevelSet ? config.logLevel : "warn")));
  }
  return runtime;
}

function runEffectTool(t: ToolDef, input: Record<string, unknown>): Effect.Effect<unknown, unknown, ToolServices> {
  // the helpers in src/core/schema.ts build schemas without decoding services
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return registerLimits(effectSources).pipe(Effect.andThen(decoded), Effect.flatMap((i) => t.handler(i)));
}

/** Run a tool by name with raw input (validated by its schema), returning the handler's data. */
export async function callTool(name: string, input: Record<string, unknown> = {}): Promise<unknown> {
  const t = effectTools.get(name);
  if (t) {
    const exit = await services().runPromiseExit(runEffectTool(t, input));
    if (Exit.isSuccess(exit)) return exit.value;
    throw Cause.squash(exit.cause);
  }
  for (const s of oldSources)
    for (const old of s.tools)
      if (old.name === name) {
        const parsed = old.inputSchema.parse(input);
        return old.handler(parsed);
      }
  throw new Error(`no tool ${name}`);
}

/** Close the Effect services (DB handles). */
export async function closeTools(): Promise<void> {
  await runtime?.dispose();
  runtime = undefined;
}
