/**
 * dutch-data — Dutch public data for LLM agents.
 *
 *   dutch-data mcp [--toon|--json]         stdio MCP server
 *   dutch-data serve [--toon|--json]       HTTP MCP server (Streamable HTTP)
 *   dutch-data sources                     list sources (alias for the dutch_data_sources tool; --details)
 *   dutch-data <source> <command> …        run a tool from the shell
 *   dutch-data cache stats|clear [source]|query <source> <sql>
 *   dutch-data --version | --help
 *
 * The router lives in cli.ts (`cliMain`); this file only runs it under the runtime's `runMain`, which maps the
 * exit: 0 done (stdin closed included), CliExit's code (1 error, 2 configuration or usage), 130 SIGINT, 143 SIGTERM.
 * Only here may the CLI start its wetten index child (`SpawnChild`): the child is this entry point again.
 * A platform that fails to load is one line on stderr and exit 1.
 */
import { Effect } from "effect";
import { loadPlatform, startFailed } from "./runtime/index.ts";
import { cliMain } from "./app/cli.ts";
import { processSpawner, SpawnChild } from "./sources/wetten/spawn.ts";

loadPlatform()
  .then((platform) => platform.runMain(cliMain(process.argv.slice(2), process.env).pipe(Effect.provideService(SpawnChild, processSpawner(process.env)))))
  .catch(startFailed);
