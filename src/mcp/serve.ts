import { isIP } from "node:net";
import { closeAll } from "../cache.ts";
import { checkServeConfig, getConfig } from "../config.ts";
import { log } from "../log.ts";
import { isBun, runtimeName } from "../runtime/index.ts";
import { VERSION } from "../version.ts";
import { createHttpHandler } from "./http.ts";
import { onShutdown } from "./shutdown.ts";

export interface RunningServer {
  port: number;
  close(): Promise<void>;
}

/** True for a HOST only this machine can reach (127.0.0.0/8, ::1, localhost). */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1") return true;
  return isIP(h) === 4 && h.startsWith("127.");
}

/** Start the HTTP MCP server on HOST:PORT with the runtime's native listener. Throws ConfigError before listening. */
export async function startHttpServer(): Promise<RunningServer> {
  const config = getConfig();
  checkServeConfig(config);
  const handler = createHttpHandler(config);
  const listening = isBun()
    ? (await import("../runtime/serve-bun.ts")).listen(handler, config.host, config.port)
    : await (await import("../runtime/serve-node.ts")).listen(handler, config.host, config.port);
  log.info("dutch-data MCP server on HTTP", {
    version: VERSION,
    runtime: runtimeName(),
    url: `http://${config.host}:${listening.port}`,
    auth: config.authToken ? "bearer" : "none",
    rateLimitPerMin: config.rateLimitPerMin,
  });
  if (!config.authToken && !isLoopbackHost(config.host))
    log.warn("no AUTH_TOKEN and HOST is not loopback: anyone who can reach this port can use the server", {
      host: config.host,
      hint: "set AUTH_TOKEN, a secret MCP_PATH, or an authenticating proxy",
    });
  return {
    port: listening.port,
    async close() {
      await listening.close();
      await handler.close();
      closeAll();
    },
  };
}

export async function runHttp(): Promise<void> {
  const server = await startHttpServer();
  onShutdown(async () => {
    log.info("shutting down");
    await server.close().catch(() => undefined);
  });
}
