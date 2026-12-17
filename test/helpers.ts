/**
 * Test helpers: temp CACHE_DIR per test, a fetch mock with a route table, and response builders.
 * Usage:
 *   beforeEach(() => { useTempConfig(); });
 *   afterEach(() => { restoreFetch(); });
 *   const calls = mockFetch((url) => url.pathname.endsWith("/Tables") ? json({ value: [] }) : undefined);
 * A route returning undefined falls through to a 404, and the test fails loudly on unexpected URLs.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeAll } from "../src/cache.ts";
import { loadConfig, setConfig, type Config } from "../src/config.ts";
import { httpDefaults, resetHttpStats } from "../src/http-client.ts";
import { setLogLevel } from "../src/log.ts";

const tempDirs: string[] = [];

/** Fresh config with a temp CACHE_DIR (plus overrides). Returns the config. */
export function useTempConfig(env: Record<string, string> = {}): Config {
  closeAll();
  const dir = mkdtempSync(join(tmpdir(), "dutch-data-test-"));
  tempDirs.push(dir);
  const config = loadConfig({ CACHE_DIR: dir, ...env });
  setConfig(config);
  // expected tool errors log at info; keep test output quiet unless LOG_LEVEL asks otherwise
  setLogLevel(config.logLevelSet ? config.logLevel : "error");
  httpDefaults.backoffMs = 1;
  resetHttpStats();
  return config;
}

/** Remove all temp dirs (call in afterAll). */
export function cleanupTempDirs(): void {
  closeAll();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
}

export interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

type Route = (url: URL, call: FetchCall) => Response | Promise<Response> | undefined | Promise<Response | undefined>;

const realFetch = globalThis.fetch;

/** Replace global fetch. Every call is recorded in the returned array. */
export function mockFetch(route: Route): FetchCall[] {
  const calls: FetchCall[] = [];
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const call: FetchCall = { url, method: init?.method ?? "GET", headers, ...(typeof init?.body === "string" ? { body: init.body } : {}) };
    calls.push(call);
    const res = await route(new URL(url), call);
    return res ?? new Response(`no mock route for ${url}`, { status: 404 });
  };
  globalThis.fetch = Object.assign(fake, { preconnect: () => undefined }) as typeof fetch;
  return calls;
}

export function restoreFetch(): void {
  globalThis.fetch = realFetch;
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
}

export function text(body: string, status = 200, contentType = "text/plain"): Response {
  return new Response(body, { status, headers: { "content-type": contentType } });
}
