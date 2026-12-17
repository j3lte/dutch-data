import { McpServer } from "@modelcontextprotocol/server";
import { getConfig, type Config } from "../config.ts";
import { enabledSources, enabledTools, metaSource } from "../sources/index.ts";
import { VERSION } from "../version.ts";
import { registerTools } from "./tools.ts";

/** How the instructions name a source; a source missing here is named by its `name`. */
const SOURCE_PHRASE: Record<string, string> = {
  cbs: "CBS StatLine statistics",
  politie: "Politie crime data",
  tk: "Tweede Kamer (parliament)",
  rechtspraak: "Rechtspraak (court rulings)",
  overheid: "data.overheid.nl",
};

function list(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** createServer runs per HTTP request: the instructions are built once per config. */
const instructionsByConfig = new WeakMap<Config, string>();

/**
 * Server instructions naming only what this config enables: a model told about a source or raw tool it can't call
 * wastes turns looking for it.
 */
function instructions(): string {
  const config = getConfig();
  const cached = instructionsByConfig.get(config);
  if (cached !== undefined) return cached;
  const names = enabledSources()
    .filter((s) => s !== metaSource)
    .map((s) => SOURCE_PHRASE[s.id] ?? s.name);
  const raw = enabledTools()
    .filter((t) => t.raw)
    .map((t) => t.name);
  let text =
    `Dutch public data: ${list(names)}. Never quote figures from memory: query them and cite the table id, ECLI or ` +
    "document id the tools return. Results are TOON unless configured as JSON; long texts follow under a `--- path ---` header.";
  if (raw.length) text += ` The raw passthroughs (${raw.join(", ")}) are only for queries the specific tools don't cover.`;
  instructionsByConfig.set(config, text);
  return text;
}

/** A fresh server with every enabled tool registered. */
export function createServer(): McpServer {
  const server = new McpServer({ name: "dutch-data", version: VERSION }, { instructions: instructions() });
  registerTools(server);
  return server;
}
