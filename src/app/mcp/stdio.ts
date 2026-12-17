/**
 * The stdio MCP server as one Effect program. stdout carries JSON-RPC only; logs go to stderr. When the client
 * closes stdin, in-flight calls are interrupted (their fetches aborted, finalizers run) and the program ends, so
 * the process exits 0 promptly instead of waiting for a slow tool (Review Focus 2).
 */
import { Effect, Layer } from "effect";
import type { Stdio } from "effect";
import { McpServer } from "effect/ai";
import type { Config } from "../../core/config.ts";
import type { Source, ToolServices } from "../../core/tool.ts";
import { VERSION } from "../../version.ts";
import { sources } from "../registry.ts";
import { instructions, PROTOCOLS, toolRegistrations } from "./toolkit.ts";

export function stdioProgram(config: Config, list: readonly Source[] = sources): Effect.Effect<void, never, Stdio.Stdio | ToolServices> {
  return Effect.gen(function* () {
    yield* Effect.logInfo("dutch-data MCP server on stdio").pipe(Effect.annotateLogs({ version: VERSION }));
    const server = McpServer.layerStdio({
      name: "dutch-data",
      version: VERSION,
      instructions: instructions(config, list),
      protocols: PROTOCOLS,
      registrations: toolRegistrations(config, list),
      onStdinEnd: "interrupt",
    });
    // a bad protocol list is a bug, not a runtime condition
    return yield* Layer.launch(server).pipe(Effect.orDie);
  });
}
