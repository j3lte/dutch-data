/**
 * dutch-data — Dutch public data for LLM agents.
 *
 *   dutch-data mcp                         stdio MCP server
 *   dutch-data serve                       HTTP MCP server (stateless Streamable HTTP)
 *   dutch-data sources                     list sources (alias for the dutch_data_sources tool)
 *   dutch-data <source> <command> …        run a tool from the shell
 *   dutch-data cache stats|clear [source]|query <source> <sql>
 *   dutch-data --version | --help
 */
import { ConfigError, getConfig, type Config } from "./config.ts";
import { setLogLevel } from "./log.ts";
import { VERSION } from "./version.ts";

const HELP = `dutch-data ${VERSION} — Dutch public data (CBS, Politie, Tweede Kamer, Rechtspraak, data.overheid.nl) for LLM agents

Usage:
  dutch-data mcp                          stdio MCP server (for Claude Code, Cursor, Codex, …)
  dutch-data serve                        HTTP MCP server on HOST:PORT (default 127.0.0.1:3000, path /mcp)
  dutch-data sources                      list sources, enabled state and tools
  dutch-data <source> [<command> …]       run a tool; omit the command to list them
  dutch-data cache stats                  cache files per source
  dutch-data cache clear [source]         delete a source's cache file (all without argument)
  dutch-data cache query <source> <sql>   ad-hoc SQL on one source's cache (JSON bodies: json_extract)
  dutch-data --version | --help

Output: pretty JSON (default), --json (NDJSON), --toon (TOON).
Environment: see https://github.com/j3lte/dutch-data#configuration
`;

function out(text: string): void {
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

function fail(message: string, code = 1): never {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

async function cacheCommand(args: string[]): Promise<void> {
  const cache = await import("./cache.ts");
  // register every source's limits before stats/clear
  await import("./sources/index.ts");
  const [sub, ...rest] = args;
  switch (sub) {
    case undefined:
    case "stats": {
      const { formatResult } = await import("./format.ts");
      out(formatResult({ dir: getConfig().cacheDir, sources: await cache.stats() }, "pretty"));
      return;
    }
    case "clear": {
      const removed = await cache.clear(rest[0]);
      out(removed.length ? `removed: ${removed.join(", ")}` : "nothing to remove");
      return;
    }
    case "query": {
      const [source, sql] = rest;
      if (!source || !sql) fail("usage: dutch-data cache query <source> <sql>");
      const { formatResult } = await import("./format.ts");
      let rows: unknown[];
      try {
        rows = await cache.query(source, sql);
      } catch (err) {
        cache.closeAll();
        fail(`cache query failed: ${(err as Error).message}`);
      }
      out(formatResult(rows, "pretty"));
      cache.closeAll();
      return;
    }
    default:
      fail(`unknown cache command "${sub}" (stats, clear, query)`);
  }
}

/** Config from env; a bad value (or an unknown id in SOURCES) exits with code 2. */
async function startupConfig(): Promise<Config> {
  try {
    const config = getConfig();
    if (config.sources) (await import("./sources/index.ts")).checkSourceSelection();
    return config;
  } catch (err) {
    if (err instanceof ConfigError) fail(`configuration error: ${err.message}`, 2);
    throw err;
  }
}

async function printHelp(): Promise<void> {
  const { cliHelp } = await import("./cli/index.ts");
  out(`${HELP}\n${cliHelp()}`);
}

async function runMcp(): Promise<void> {
  return (await import("./mcp/stdio.ts")).runStdio();
}

async function runServe(): Promise<void> {
  return (await import("./mcp/serve.ts")).runHttp();
}

async function listSources(rest: string[]): Promise<void> {
  out(await (await import("./cli/index.ts")).runCli("dutch-data", ["sources", ...rest]));
}

/** `dutch-data <source> <command> …`: a CliError is the message and exit code 1, no stack. */
async function runTool(cmd: string, rest: string[]): Promise<void> {
  const { runCli, CliError } = await import("./cli/index.ts");
  try {
    out(await runCli(cmd, rest));
  } catch (err) {
    if (err instanceof CliError) fail(err.message);
    throw err;
  }
  (await import("./cache.ts")).closeAll();
}

const VERSION_FLAGS = new Set(["--version", "-V"]);
const HELP_FLAGS = new Set(["--help", "-h", "help"]);
const SERVER_COMMANDS = new Set(["mcp", "serve"]);
/** Commands besides `<source> …`; a Map, so an argument like "constructor" is never mistaken for one. */
const COMMANDS = new Map<string, (rest: string[]) => Promise<void>>([
  ["mcp", runMcp],
  ["serve", runServe],
  ["cache", cacheCommand],
  ["sources", listSources],
]);

async function main(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  if (cmd !== undefined && VERSION_FLAGS.has(cmd)) return out(VERSION);
  if (cmd === undefined || HELP_FLAGS.has(cmd)) return printHelp();
  const config = await startupConfig();
  // CLI runs stay quiet on stderr unless LOG_LEVEL asks otherwise
  setLogLevel(SERVER_COMMANDS.has(cmd) || config.logLevelSet ? config.logLevel : "warn");
  const command = COMMANDS.get(cmd);
  return command ? command(rest) : runTool(cmd, rest);
}

main(process.argv.slice(2)).catch((err: unknown) => {
  // serve checks AUTH_TOKEN at its own startup (checkServeConfig): same exit code as the other config errors
  if (err instanceof ConfigError) fail(`configuration error: ${err.message}`, 2);
  fail(`fatal: ${(err as Error)?.stack ?? String(err)}`);
});
