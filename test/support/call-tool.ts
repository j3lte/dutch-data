/**
 * `callTool` for the live tests: run a tool by name with raw input, the CLI's way (decode, then the handler, no
 * deadline), returning the handler's data. A tool of the Effect registry (`src/app/registry.ts`) runs on the real
 * services (env config, cache, fetch) and throws its failure as is (ToolInputError, UpstreamError, ...).
 */
import { Cause, Effect, Exit, Layer, ManagedRuntime, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { servicesLayer } from "../../src/app/cli.ts";
import { registerLimits, sources as effectSources } from "../../src/app/registry.ts";
import { loadConfig } from "../../src/core/config.ts";
import { Downloads } from "../../src/core/downloads.ts";
import { loggerLayer } from "../../src/core/log.ts";
import type { ToolDef, ToolServices } from "../../src/core/tool.ts";
import { keepingDownloads } from "./keeping-downloads.ts";

const effectTools = new Map<string, ToolDef>(effectSources.flatMap((s) => s.tools).map((t) => [t.name, t] as const));

let runtime: ManagedRuntime.ManagedRuntime<ToolServices, never> | undefined;

type Runtime = ManagedRuntime.ManagedRuntime<ToolServices, never>;

function makeRuntime(env: NodeJS.ProcessEnv, fetch?: typeof globalThis.fetch): Runtime {
  const config = loadConfig(env);
  const layer = Layer.merge(servicesLayer(config), loggerLayer(config.logLevelSet ? config.logLevel : "warn"));
  return ManagedRuntime.make(fetch ? Layer.merge(layer, Layer.succeed(FetchHttpClient.Fetch, fetch)) : layer);
}

/** One runtime per process: one set of DB handles, one throttle per source, as in the server. */
function services(): Runtime {
  runtime ??= makeRuntime(process.env);
  return runtime;
}

function runEffectTool(t: ToolDef, input: Record<string, unknown>): Effect.Effect<unknown, unknown, ToolServices> {
  // the helpers in src/core/schema.ts build schemas without decoding services
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return registerLimits(effectSources).pipe(Effect.andThen(decoded), Effect.flatMap((i) => t.handler(i)));
}

async function callIn(on: Runtime, name: string, input: Record<string, unknown>, files?: string[]): Promise<unknown> {
  const t = effectTools.get(name);
  if (t) {
    const run = runEffectTool(t, input);
    const exit = await on.runPromiseExit(files ? Effect.provideService(run, Downloads, keepingDownloads(files)) : run);
    if (Exit.isSuccess(exit)) return exit.value;
    throw Cause.squash(exit.cause);
  }
  throw new Error(`no tool ${name}`);
}

/** Run a tool by name with raw input (validated by its schema), returning the handler's data. */
export function callTool(name: string, input: Record<string, unknown> = {}): Promise<unknown> {
  return callIn(services(), name, input);
}

/** `callTool` as on a server with links: what the tool offers as a file is added to `files`. */
export function callForFile(files: string[], name: string, input: Record<string, unknown>): Promise<unknown> {
  return callIn(services(), name, input, files);
}

/** `callTool` on services of its own: another environment, or a `fetch` that watches the requests. Close it after use. */
export function ownTools(env: NodeJS.ProcessEnv, fetch?: typeof globalThis.fetch) {
  const own = makeRuntime(env, fetch);
  return {
    call: (name: string, input: Record<string, unknown> = {}) => callIn(own, name, input),
    close: () => own.dispose(),
  };
}

/** Run a CLI-only source command (`Source.commands`) with raw arguments, returning its JSON output parsed. */
export async function callCommand(source: string, name: string, args: readonly string[] = []): Promise<unknown> {
  const c = effectSources.find((s) => s.id === source)?.commands?.get(name);
  if (!c) throw new Error(`no command ${source} ${name}`);
  const exit = await services().runPromiseExit(c.run(args, "json"));
  if (Exit.isSuccess(exit)) return JSON.parse(exit.value);
  throw Cause.squash(exit.cause);
}

/** Close the Effect services (DB handles). */
export async function closeTools(): Promise<void> {
  await runtime?.dispose();
  runtime = undefined;
}
