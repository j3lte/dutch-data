/**
 * dutch-data — Dutch public data for LLM agents.
 *
 *   dutch-data mcp [--toon|--json]         stdio MCP server
 *   dutch-data serve [--toon|--json]       HTTP MCP server (Streamable HTTP)
 *   dutch-data sources                     list sources (alias for the dutch_data_sources tool)
 *   dutch-data <source> <command> …        run a tool from the shell
 *   dutch-data cache stats|clear [source]|query <source> <sql>
 *   dutch-data --version | --help
 *
 * The router lives in cli.ts (`cliMain`); this file only runs it under the runtime's `runMain`, which maps the
 * exit: 0 done (stdin closed included), CliExit's code (1 error, 2 configuration or usage), 130 SIGINT, 143 SIGTERM.
 */
import { loadPlatform } from "./runtime/index.ts";
import { cliMain } from "./app/cli.ts";

void loadPlatform().then((platform) => platform.runMain(cliMain(process.argv.slice(2), process.env)));
