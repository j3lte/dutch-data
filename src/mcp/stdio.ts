import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { closeAll } from "../cache.ts";
import { log } from "../log.ts";
import { VERSION } from "../version.ts";
import { createServer } from "./server.ts";
import { onShutdown } from "./shutdown.ts";

/** stdio MCP server. stdout carries JSON-RPC only; logs go to stderr. */
export async function runStdio(): Promise<void> {
  const server = createServer();
  const transport = new StdioServerTransport();
  const shutdown = onShutdown(async () => {
    try {
      await server.close();
    } catch {
      // transport already gone
    }
    closeAll();
  });
  transport.onclose = () => void shutdown(0);
  await server.connect(transport);
  log.info("dutch-data MCP server on stdio", { version: VERSION });
}
