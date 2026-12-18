/**
 * The enabled tools as an Effect `Toolkit`, registered with `McpServer.toolkit` (spec "MCP server"): one `Tool` per
 * `ToolDef`, the shared runner as handler, and a content mapper that writes the result text plus, when the call
 * served stale data, a second text block with the stale lines. No `structuredContent`, no `outputSchema`.
 */
import { Context, Effect, Layer, Schema } from "effect";
import { McpProtocol, McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import { runTool } from "../../core/runner.ts";
import type { Config } from "../../core/config.ts";
import type { Source, ToolDef, ToolServices } from "../../core/tool.ts";
import { enabledSources, enabledTools, sources } from "../registry.ts";

export const PROTOCOLS = [
  McpProtocol.v2026_07_28,
  McpProtocol.v2025_11_25,
  McpProtocol.v2025_06_18,
  McpProtocol.v2025_03_26,
  McpProtocol.v2024_11_05,
] as const;

/**
 * A failed call, already turned into its client message by the runner. An `Error` with a non-empty message, so
 * McpServer answers `isError: true` with exactly that text.
 */
export class ToolCallFailed extends Schema.TaggedError<ToolCallFailed>()("ToolCallFailed", { message: Schema.String }) {}

const Success = Schema.Struct({ text: Schema.String, stale: Schema.Array(Schema.String) });

type Content = Array<{ type: "text"; text: string }>;

/** How the instructions name a source; a source missing here is named by its `name`. */
const SOURCE_PHRASE: Record<string, string> = {
  cbs: "CBS StatLine statistics",
  politie: "Politie crime data",
  tk: "Tweede Kamer (parliament)",
  rechtspraak: "Rechtspraak (court rulings)",
  overheid: "data.overheid.nl",
};

const META_ID = "dutch-data";

/**
 * How to read a result, so a model neither retries a real empty answer nor trusts a failed one. Claude Code cuts
 * instructions at 4,096 characters (2,048 before v2.1.296): a test keeps the whole text under 2,048.
 */
const READING =
  " A result with isError true is a failure: its message says what went wrong and, for bad input, what to change. " +
  "Zero results without isError is a real empty answer, not a failure. A `fout` field marks one part that failed " +
  "(a bijlage, a video, an unknown ECLI); the rest of that result is valid.";

function joinList(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * Server instructions naming only what this config enables: a model told about a source or raw tool it can't call
 * wastes turns looking for it.
 */
export function instructions(config: Config, list: readonly Source[] = sources): string {
  const names = enabledSources(config, list)
    .filter((s) => s.id !== META_ID)
    .map((s) => SOURCE_PHRASE[s.id] ?? s.name);
  const raw = enabledTools(config, list)
    .filter((t) => t.raw)
    .map((t) => t.name);
  let text =
    `Dutch public data: ${joinList(names)}. Never quote figures from memory: query them and cite the table id, ECLI or ` +
    "document id the tools return. Results are TOON unless configured as JSON; long texts follow under a `--- path ---` header.";
  if (raw.length) text += ` The raw passthroughs (${raw.join(", ")}) are only for queries the specific tools don't cover.`;
  return text + READING;
}

/**
 * McpServer needs an object root, and an empty `Schema.Struct` encodes as "anything but null": a tool without
 * parameters takes any object (`{"type":"object"}`), its keys ignored like unknown properties elsewhere.
 */
const NoParams = Schema.Record(Schema.String, Schema.Unknown);

function makeTool(def: ToolDef) {
  const parameters = Object.keys(def.parameters.fields).length === 0 ? NoParams : def.parameters;
  const tool = Tool.make(def.name, { description: def.description, parameters, success: Success, failure: ToolCallFailed })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.OpenWorld, true);
  const loaded = def.alwaysLoad ? tool.annotate(Tool.Meta, { "anthropic/alwaysLoad": true }) : tool;
  return def.title === undefined ? loaded : loaded.annotate(Tool.Title, def.title);
}

/**
 * The tool without `annotations.title`: McpServer copies `Tool.Title` there and to the top-level `title`, which is
 * all clients read; the copy cost every tools/list a second title per tool. The hints stay as they are: McpSchema's
 * ToolAnnotations constructor puts destructiveHint and idempotentHint back (with their spec defaults) when they are
 * left out, so they cannot be dropped through the public API.
 */
export function withoutAnnotationTitle(tool: McpSchema.Tool): McpSchema.Tool {
  if (tool.annotations?.title === undefined) return tool;
  const { title: _title, ...hints } = tool.annotations;
  return new McpSchema.Tool({ ...tool, annotations: hints });
}

/**
 * McpServer with `addTool` wrapped, which is the documented way to change what a Toolkit registers (McpServer's own
 * docs: wrap the service with object spread to override `addTool`; toolkit registration calls it).
 */
const leanToolServer = Layer.effect(
  McpServer.McpServer,
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return McpServer.McpServer.of({ ...server, addTool: (o) => server.addTool({ ...o, tool: withoutAnnotationTitle(o.tool) }) });
  }),
);

function content(result: { readonly text: string; readonly stale: readonly string[] }): Content {
  const blocks: Content = [{ type: "text", text: result.text }];
  if (result.stale.length) blocks.push({ type: "text", text: result.stale.join("\n") });
  return blocks;
}

function handlerFor(def: ToolDef, config: Config, services: Context.Context<ToolServices>) {
  return (input: unknown) =>
    runTool(def, input, { decode: false, deadline: true, format: config.outputFormat }).pipe(
      Effect.flatMap((o) => (o.isError ? Effect.fail(new ToolCallFailed({ message: o.text })) : Effect.succeed({ text: o.text, stale: o.stale }))),
      Effect.provide(services),
    );
}

/** Every enabled tool registered on the McpServer, handled by the shared runner with the MCP deadline. */
export function toolRegistrations(config: Config, list: readonly Source[] = sources): Layer.Layer<never, never, ToolServices | McpServer.McpServer> {
  const defs = enabledTools(config, list);
  const kit = Toolkit.make(...defs.map(makeTool));
  // the toolkit's names are only known at runtime: the record types below cannot be checked statically
  const handlers = kit.toLayer(
    Effect.gen(function* () {
      const services = yield* Effect.context<ToolServices>();
      return Object.fromEntries(defs.map((d) => [d.name, handlerFor(d, config, services)])) as never;
    }),
  );
  const mappers = Object.fromEntries(defs.map((d) => [d.name, content]));
  return McpServer.toolkit(kit, { content: mappers } as never).pipe(Layer.provide(handlers), Layer.provide(leanToolServer)) as Layer.Layer<never, never, ToolServices | McpServer.McpServer>;
}
