/** Bun.serve adapter for the runtime-agnostic HTTP handler. Loaded only on Bun (dynamic import). */
import type { HttpHandler } from "../mcp/http.ts";

interface BunServer {
  port: number;
  requestIP(req: Request): { address: string } | null;
  stop(closeActive?: boolean): Promise<void> | void;
}

interface BunServe {
  serve(options: {
    hostname: string;
    port: number;
    idleTimeout?: number;
    fetch(req: Request, server: BunServer): Promise<Response> | Response;
  }): BunServer;
}

export interface Listening {
  port: number;
  close(): Promise<void>;
}

export function listen(handler: HttpHandler, hostname: string, port: number): Listening {
  const bun = (globalThis as unknown as { Bun: BunServe }).Bun;
  const server = bun.serve({
    hostname,
    port,
    idleTimeout: 255, // seconds: SSE responses of slow upstream calls stay open
    fetch: (req, srv) => handler.handle(req, srv.requestIP(req)?.address ?? "unknown"),
  });
  return {
    port: server.port,
    async close() {
      await server.stop(true);
    },
  };
}
