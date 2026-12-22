/**
 * The ONLY place that checks for Bun. Everything Bun-specific (bun:sqlite, Bun.serve, @effect/platform-bun) is loaded
 * through dynamic import() behind isBun(), so the Node path never touches it.
 */
import type { Effect, Layer, Stdio } from "effect";
import type { HttpServer, HttpServerError } from "effect/http";

export type RuntimeName = "bun" | "node";

interface BunGlobal {
  version: string;
}

function bunGlobal(): BunGlobal | undefined {
  return (globalThis as { Bun?: BunGlobal }).Bun;
}

export function isBun(): boolean {
  return bunGlobal() !== undefined;
}

export function runtimeName(): RuntimeName {
  return isBun() ? "bun" : "node";
}

export function runtimeVersion(): string {
  return bunGlobal()?.version ?? process.versions.node;
}

/** Collect now. Bun collects lazily, so a large parse would stay in memory next to what follows; Node needs no hint. */
export function collectGarbage(): void {
  (globalThis as { Bun?: { gc(force: boolean): void } }).Bun?.gc(true);
}

/** What the entry point needs from the runtime: stdio, an HTTP server, and a main runner with today's exit codes. */
export interface Platform {
  stdio: Layer.Layer<Stdio.Stdio>;
  httpServer(o: { host: string; port: number }): Layer.Layer<HttpServer.HttpServer, HttpServerError.ServeError>;
  /** Exit 0 on success (stdin closed included), 130 on SIGINT, 143 on SIGTERM, 1 on failure. */
  runMain<E, A>(effect: Effect.Effect<A, E>): void;
}

let platform: Promise<Platform> | undefined;

/** The platform for this runtime, imported once. */
export function loadPlatform(): Promise<Platform> {
  platform ??= isBun() ? import("./bun.ts").then((m) => m.platform) : import("./node.ts").then((m) => m.platform);
  return platform;
}

/**
 * The entry point's last resort when the platform cannot be loaded (nothing ran yet, so no logger): one short line on
 * stderr, exit code 1. stdout stays clean for the MCP stdio protocol.
 */
export function startFailed(e: unknown, write: (s: string) => void = (s) => void process.stderr.write(s)): void {
  write(`dutch-data: cannot start: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
}
