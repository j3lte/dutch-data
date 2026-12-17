/**
 * node:http adapter: IncomingMessage → Request, Response → ServerResponse with a streamed body (SSE works).
 * Loaded only on Node (dynamic import).
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import type { HttpHandler } from "../mcp/http.ts";
import { log } from "../log.ts";

export interface Listening {
  port: number;
  close(): Promise<void>;
}

function toRequest(req: IncomingMessage, hostname: string): Request {
  const headers = new Headers();
  const raw = req.rawHeaders;
  for (let i = 0; i < raw.length; i += 2) headers.append(raw[i] as string, raw[i + 1] as string);
  const controller = new AbortController();
  req.once("close", () => {
    if (!req.complete) controller.abort();
  });
  const method = req.method ?? "GET";
  const init: RequestInit & { duplex?: "half" } = { method, headers, signal: controller.signal };
  if (method !== "GET" && method !== "HEAD") {
    init.body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
    init.duplex = "half";
  }
  return new Request(`http://${req.headers.host ?? hostname}${req.url ?? "/"}`, init);
}

/**
 * Resolves true on `drain`, false when the response closes or errors first: a client that disconnects while its
 * socket buffer is full never drains, and the writer must not wait for it forever.
 */
function drained(out: ServerResponse): Promise<boolean> {
  if (out.destroyed || out.writableEnded) return Promise.resolve(false);
  return new Promise((resolve) => {
    function finish(ok: boolean): void {
      out.off("drain", onDrain);
      out.off("close", onGone);
      out.off("error", onGone);
      resolve(ok);
    }
    function onDrain(): void {
      finish(true);
    }
    function onGone(): void {
      finish(false);
    }
    out.once("drain", onDrain);
    out.once("close", onGone);
    out.once("error", onGone);
  });
}

/** Stream a fetch Response into a node:http ServerResponse. Exported for tests. */
export async function send(res: Response, out: ServerResponse): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  res.headers.forEach((value, key) => {
    headers[key] = value;
  });
  const cookies = res.headers.getSetCookie();
  if (cookies.length) headers["set-cookie"] = cookies;
  out.writeHead(res.status, res.statusText, headers);
  if (!res.body) {
    out.end();
    return;
  }
  out.flushHeaders();
  const reader = res.body.getReader();
  out.once("close", () => void reader.cancel().catch(() => undefined));
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (out.destroyed) {
      await reader.cancel().catch(() => undefined);
      return;
    }
    if (!out.write(value) && !(await drained(out))) {
      await reader.cancel().catch(() => undefined);
      return;
    }
  }
  out.end();
}

export function listen(handler: HttpHandler, hostname: string, port: number): Promise<Listening> {
  const server = createServer((req, res) => {
    void (async () => {
      try {
        const response = await handler.handle(toRequest(req, hostname), req.socket.remoteAddress ?? "unknown");
        await send(response, res);
      } catch (err) {
        log.error("node adapter failed", { error: (err as Error).message });
        if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
        res.end("internal error");
      }
    })();
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, hostname, () => {
      server.off("error", reject);
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}
