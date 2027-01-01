/**
 * The enabled tools as an Effect `Toolkit`, registered with `McpServer.toolkit` (spec "MCP server"): one `Tool` per
 * `ToolDef`, the shared runner as handler, and a content mapper that writes the result text plus, when the call
 * served stale data, a second text block with the stale lines. No `structuredContent`, no `outputSchema`.
 */
import { Context, Effect, Layer, Schema } from "effect";
import { McpProtocol, McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import { normalizeArgs } from "../../core/param-alias.ts";
import { commaLists } from "../../core/schema.ts";
import { inputHints, MAX_ISSUES, moreIssues, runTool } from "../../core/runner.ts";
import type { Config } from "../../core/config.ts";
import { usableTools } from "../../core/keys.ts";
import type { Source, ToolDef, ToolServices } from "../../core/tool.ts";
import { enabledSources, enabledTools, keysNotSet, sources } from "../registry.ts";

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

/**
 * One line per source: what it covers, in a few words. A client without skills has only this to route by; the
 * distinction that went wrong is named (registered road accidents are Rijkswaterstaat BRON, not CBS). A source missing
 * here is named by its `name`.
 */
const SOURCE_PHRASE: Record<string, string> = {
  cbs: "CBS StatLine: official statistics (population, economy, income, housing, neighbourhoods).",
  politie: "Politie: registered crime and nuisance per area, wanted/missing persons, police news.",
  tk: "Tweede Kamer: MPs, parties, votes, motions, documents, debates.",
  rechtspraak: "Rechtspraak: court rulings (ECLI) and judges.",
  wetten: "wetten.overheid.nl: law text in force, per artikel and date.",
  rws: "Rijkswaterstaat: water levels, registered road accidents (BRON, not CBS), roads, bridges, locks.",
  ndw: "NDW: traffic jams, roadworks, matrix signs and EV charging points now.",
  rdw: "RDW: vehicles by kenteken, fleet counts, APK, recalls, parking garages and free spaces now, paid and permit zones (betaald parkeren, vergunninghouders).",
  pdok: "PDOK/Kadaster: addresses, buildings (BAG), parcels, gemeente/wijk/buurt of a point.",
  lucht: "Luchtmeetnet: air quality now (NO2, PM, O3, LKI), forecast.",
  knmi: "KNMI: weather history (temperature, sun, wind, rain), since 1901.",
  tenderned: "TenderNed: public tenders, buyers.",
  bekendmakingen: "Bekendmakingen: permits, besluiten (Gemeenteblad).",
  raad: "Raadsinformatie: council papers, moties.",
  algoritmes: "Algoritmeregister: government algorithms.",
  rijksfin: "Rijksfinanciën: rijksbegroting, subsidy recipients.",
  woo: "Woo: government documents.",
  duo: "DUO: schools, exams, students.",
  rivm: "RIVM: health, vaccination, deaths, care costs.",
  kiesraad: "Kiesraad: election results.",
  rce: "RCE: rijksmonumenten.",
  roo: "ROO: government organisations, their codes, addresses, mergers.",
  cbg: "CBG: geneesmiddelen/medicijnen (werkzame stof, hulpstoffen, zonder recept, firma), bijsluiter; list them from it, not memory.",
  dso: "DSO: building and planning rules at an address (omgevingsplan, bestemmingsplan).",
  kadaster: "Kadaster: what an address or building was before.",
  bodem: "BRO: soil, groundwater, drillings, CPTs, GeoTOP, NAP height of ground, building, tree; AHN LAZ.",
  overheid: "data.overheid.nl: other government datasets and APIs.",
};

const META_ID = "dutch-data";

/** The map tool is in the meta source, so it has no source line: one line of its own, while the tool is enabled. */
const MAP_TOOL = "dutch_data_map";
const MAP_LINE = `- Boundary maps (GeoJSON/TopoJSON URL) of gemeenten, provincies, wijken, buurten and 32 other region types: ${MAP_TOOL}.`;

/**
 * How to read a result, so a model neither retries a real empty answer nor trusts a failed one, and to call the
 * source's own tool first. Claude Code cuts instructions at 4,096 characters (2,048 before v2.1.296), so the rules come
 * before the source lines: an old client loses only the last of those. A test keeps the rules and the first ten lines
 * under 2,048, the whole under 3,000 with every combination of the keys a server can have.
 */
const READING =
  " A result with isError true is a failure: its message says what went wrong and, for bad input, the fix. " +
  "Zero results without isError is a real empty answer, not a failure: this source holds no match, which is no proof that nothing exists. A `fout` field marks one part that failed " +
  "(a bijlage, a video, an unknown ECLI); the rest of that result is valid. " +
  "Go straight to the fitting source's tool, without an overview; a tool that takes an address needs no lookup first.";

/** The raw tools in one short list: `*_raw` stands for the sources' own, when there is more than one. */
function rawNames(tools: readonly ToolDef[]): string[] {
  const names = tools.filter((t) => t.raw).map((t) => t.name);
  const own = names.filter((name) => name.endsWith("_raw"));
  return own.length > 1 ? ["*_raw", ...names.filter((name) => !name.endsWith("_raw"))] : names;
}

/**
 * A source's entry in the key line: its name when no tool of it is left, else only the hidden tools. Their prefix says
 * which source they are of, and that source has a line of its own above.
 */
function hiddenByKey(config: Config, s: Source): { text: string; named: boolean }[] {
  const notSet = keysNotSet(config, s).filter((k) => k.tools);
  if (!notSet.length) return [];
  const keys = `(${notSet.map((k) => k.name).join(", ")})`;
  if (!usableTools(config, s).length) return [{ text: `${s.name} ${keys}`, named: false }];
  const hidden = new Set(notSet.flatMap((k) => k.tools ?? []));
  const names = s.tools.filter((t) => hidden.has(t.name)).map((t) => t.name);
  return [{ text: `${names.join(", ")} ${keys}`, named: true }];
}

/** Sources SOURCES selects that have tools a missing key keeps away: else a model cannot know they exist. */
function keyLine(config: Config, list: readonly Source[]): string {
  const missing = list.filter((s) => !config.sources || config.sources.includes(s.id)).flatMap((s) => hiddenByKey(config, s));
  if (!missing.length) return "";
  // tool names are comma-separated already: then the sources need another separator
  const separator = missing.some((m) => m.named) ? "; " : ", ";
  return `\nNot available here without an API key: ${missing.map((m) => m.text).join(separator)}. dutch_data_sources says what each unlocks and where to request it.`;
}

/**
 * Server instructions naming only what this config enables: a model told about a source or raw tool it can't call
 * wastes turns looking for it.
 */
export function instructions(config: Config, list: readonly Source[] = sources): string {
  const lines = enabledSources(config, list)
    .filter((s) => s.id !== META_ID)
    .map((s) => `- ${SOURCE_PHRASE[s.id] ?? s.name}`);
  if (enabledTools(config, list).some((t) => t.name === MAP_TOOL)) lines.push(MAP_LINE);
  const raw = rawNames(enabledTools(config, list));
  let rules =
    "Dutch public data.\nNever answer figures, law text, rulings or votes from memory: query " +
    "and cite the table id, ECLI, artikel or document id the tools return. Neither tool nor model guarantees the data: tell the user to check the source before a decision. Results are TOON unless set to JSON; long texts under a `--- path ---` header.";
  if (raw.length) rules += ` The raw passthroughs (${raw.join(", ")}) are only for what the specific tools don't cover.`;
  return `${rules}${READING}\nSources:\n${lines.join("\n")}${keyLine(config, list)}`;
}

/**
 * McpServer needs an object root, and an empty `Schema.Struct` encodes as "anything but null": a tool without
 * parameters takes any object (`{"type":"object"}`). A record accepts every key, so strict mode (below) leaves it open.
 */
const NoParams = Schema.Record(Schema.String, Schema.Unknown);

function makeTool(def: ToolDef) {
  const parameters = Object.keys(def.parameters.fields).length === 0 ? NoParams : def.parameters;
  const tool = Tool.make(def.name, { description: def.description, parameters, success: Success, failure: ToolCallFailed })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.OpenWorld, true)
    // strict: McpServer decodes with onExcessProperty "error", so a guessed parameter name is refused, not ignored
    .annotate(Tool.Strict, true);
  const loaded = def.alwaysLoad ? tool.annotate(Tool.Meta, { "anthropic/alwaysLoad": true }) : tool;
  return def.title === undefined ? loaded : loaded.annotate(Tool.Title, def.title);
}

/** Schema keys whose value is a map of property names to schemas: the names in it are not keywords. */
const PROPERTY_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions"]);

/**
 * Schema keys whose value is copied as is: data values (`const`, `default`, `enum`, `examples`), and `not`, where
 * dropping `minLength: 1` would turn "not a non-empty string" into "not anything".
 */
const VERBATIM = new Set(["const", "default", "enum", "examples", "not"]);

/**
 * True for a keyword that only restates what a client assumes anyway. `strict` also covers `additionalProperties:
 * false`, which strict mode adds to every object of a tool's schema.
 */
function restatesDefault(key: string, value: unknown, strict: boolean): boolean {
  return (
    (key === "additionalProperties" && (value === true || (strict && value === false))) ||
    (key === "minLength" && value === 1) ||
    (key === "maximum" && value === Number.MAX_SAFE_INTEGER)
  );
}

/**
 * The JSON Schema without keywords that cost bytes in every tools/list and tell a client nothing it acts on:
 * `additionalProperties: true` (JSON Schema's default), `minLength: 1` and `maximum: Number.MAX_SAFE_INTEGER`
 * (Schema's integer bound). McpServer still decodes every call with the tool's Effect Schema, so an empty string is
 * refused and an unknown key ignored exactly as before.
 */
export function slimSchema(schema: unknown): unknown {
  return slim(schema, false);
}

/** {@link slimSchema}, and with `strict` also without the `additionalProperties: false` that strict mode adds. */
function slim(schema: unknown, strict: boolean): unknown {
  if (Array.isArray(schema)) return schema.map((s) => slim(s, strict));
  if (typeof schema !== "object" || schema === null) return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (restatesDefault(key, value, strict)) continue;
    if (VERBATIM.has(key)) out[key] = value;
    else out[key] = PROPERTY_MAPS.has(key) && typeof value === "object" && value !== null
      ? Object.fromEntries(Object.entries(value).map(([name, s]) => [name, slim(s, strict)]))
      : slim(value, strict);
  }
  return out;
}

/**
 * The hints that differ from the MCP spec defaults, plus `destructiveHint: false` on a read-only tool: the spec
 * says it means nothing there, but a client that reads it without readOnlyHint would assume the default (true).
 */
function slimHints(a: McpSchema.Tool["annotations"]): Record<string, boolean> {
  if (!a) return {};
  const out: Record<string, boolean> = {};
  if (a.readOnlyHint) {
    out.readOnlyHint = true;
    out.destructiveHint = false;
  } else {
    if (a.destructiveHint === false) out.destructiveHint = false;
    if (a.idempotentHint === true) out.idempotentHint = true;
  }
  if (a.openWorldHint === false) out.openWorldHint = false;
  return out;
}

/**
 * The tool as tools/list sends it, minus bytes no client needs: no `annotations.title` (McpServer copies `Tool.Title`
 * there and to the top-level `title`, which is all clients read), only the hints that differ from the spec defaults
 * (a read-only tool sends `{ readOnlyHint: true, destructiveHint: false }`), and the input schema through {@link slimSchema}.
 *
 * McpSchema.ToolAnnotations fills the default hints back in on construction, and Tool is encoded as is (its
 * encoding passes optional keys through), so the result is a copy with Tool's prototype and the slim fields set
 * directly. A test reads the real tools/list, so an effect upgrade that changes this shows up there.
 */
export function slimTool(tool: McpSchema.Tool): McpSchema.Tool {
  const fields = { ...tool, annotations: slimHints(tool.annotations), inputSchema: slim(tool.inputSchema, true) };
  return Object.assign(Object.create(Object.getPrototypeOf(tool) as object) as McpSchema.Tool, fields);
}

const INVALID_PREFIX = "Invalid parameters for tool";

type Registration = Parameters<Context.Service.Shape<typeof McpServer.McpServer>["addTool"]>[0];
type Handle = Registration["handle"];
type Handled = Effect.Success<ReturnType<Handle>>;

/**
 * McpServer's decode message cut after `MAX_ISSUES` issues (it reports every one), with the hint lines added. Each
 * issue there ends with its `  at [path]` line.
 */
function decodeMessage(message: string, schema: unknown, payload: unknown, lists?: ReadonlySet<string>): string {
  const lines = message.split("\n");
  const ends = lines.flatMap((line, i) => (line.startsWith("  at ") ? [i] : []));
  const last = ends[MAX_ISSUES - 1];
  const kept = last === undefined || ends.length === MAX_ISSUES ? lines : [...lines.slice(0, last + 1), moreIssues(ends.length)];
  // the issues and hints quote the input, which may hold half an emoji
  return [...kept, ...inputHints(schema, payload, lists)].join("\n").toWellFormed();
}

/**
 * A failed decode on the 2025-11-25 path: a CallToolResult with isError whose first text is McpServer's own
 * "Invalid parameters for tool" message. Our runner's failures never start with it, so they pass through.
 */
function withResultHint(result: Handled, schema: unknown, payload: unknown, lists?: ReadonlySet<string>): Handled {
  if (!(result instanceof McpSchema.CallToolResult) || !result.isError) return result;
  const [first, ...rest] = result.content;
  if (first?.type !== "text" || !first.text.startsWith(INVALID_PREFIX)) return result;
  const text = decodeMessage(first.text, schema, payload, lists);
  if (text === first.text) return result;
  return new McpSchema.CallToolResult({ ...result, content: [{ ...first, text }, ...rest] });
}

/** The 2025-06-18 path: McpServer answers the failed decode as a JSON-RPC InvalidParams error. */
function withErrorHint(error: McpSchema.InvalidParams, schema: unknown, payload: unknown, lists?: ReadonlySet<string>): McpSchema.InvalidParams {
  const message = decodeMessage(error.message, schema, payload, lists);
  if (message === error.message) return error;
  return new McpSchema.InvalidParams({ ...error, message });
}

/**
 * `handle` with the common parameter aliases applied before the decode, and hint lines added to a failed parameter
 * decode (on the normalized input, so a hint names what the decoder saw).
 */
function hintedHandle(handle: Handle, schema: unknown, lists: ReadonlySet<string> | undefined): Handle {
  return (payload) => {
    const normalized = normalizeArgs(schema, payload, lists) as typeof payload;
    return handle(normalized).pipe(
      Effect.map((result) => withResultHint(result, schema, normalized, lists)),
      Effect.mapError((error) => (error instanceof McpSchema.InvalidParams ? withErrorHint(error, schema, normalized, lists) : error)),
    );
  };
}

/**
 * McpServer with `addTool` wrapped, which is the documented way to change what a Toolkit registers (McpServer's own
 * docs: wrap the service with object spread to override `addTool`; toolkit registration calls it). The wrapper only
 * sees the wire tool, so it takes the tools' comma lists (schema.ts `commaLists`) by name.
 */
const leanToolServer = (lists: ReadonlyMap<string, ReadonlySet<string>>) => Layer.effect(
  McpServer.McpServer,
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return McpServer.McpServer.of({
      ...server,
      addTool: (o) => server.addTool({ ...o, tool: slimTool(o.tool), handle: hintedHandle(o.handle, o.tool.inputSchema, lists.get(o.tool.name)) }),
    });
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

/**
 * McpServer's "not found" quotes the client's tool name, and its own lookup cannot be wrapped: names with half an
 * emoji (never a tool of ours) get a source of their own with the same error, its text repaired. The middleware fails,
 * not `call`: only a middleware failure is a JSON-RPC error in every protocol version, like McpServer's own.
 */
const brokenNames = McpServer.toolSource({
  owns: (name) => !name.isWellFormed(),
  list: Effect.succeed([]),
  call: () => Effect.succeed(new McpSchema.CallToolResult({ content: [] })),
}).pipe(
  Layer.provide(
    McpServer.middleware((effect, { method, target }) =>
      method === "tools/call" ? Effect.fail(new McpSchema.InvalidParams({ message: `Tool '${target.toWellFormed()}' not found` })) : effect,
    ).layer,
  ),
);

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
  const lists = new Map(defs.map((d) => [d.name, commaLists(d.parameters)]));
  return Layer.merge(McpServer.toolkit(kit, { content: mappers } as never).pipe(Layer.provide(handlers), Layer.provide(leanToolServer(lists))), brokenNames) as Layer.Layer<never, never, ToolServices | McpServer.McpServer>;
}
