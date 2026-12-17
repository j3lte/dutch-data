/** Platform layers for Bun. Loaded only on Bun, through `loadPlatform()` (dynamic import). */
import { BunHttpServer, BunRuntime, BunStdio } from "@effect/platform-bun";
import { Cause, Effect, Layer } from "effect";
import { HttpServerError } from "effect/http";
import type { Platform } from "./index.ts";
import { signalTeardown } from "./teardown.ts";

/**
 * Bun.serve throws when it cannot bind (port in use), which BunHttpServer leaves as a defect; Node reports a
 * ServeError. Make both a ServeError so `serve` can print one clear line.
 */
function bindFailure<E>(cause: Cause.Cause<E>): Layer.Layer<unknown, HttpServerError.ServeError | E> {
  const failed: Effect.Effect<never, HttpServerError.ServeError | E> = Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.fail(new HttpServerError.ServeError({ cause: Cause.squash(cause) }));
  // never builds, so it provides nothing; `unknown` keeps the recovered layer's output type (catchCause intersects)
  return Layer.effectDiscard(failed) as Layer.Layer<unknown, HttpServerError.ServeError | E>;
}

/**
 * `Bun.serve` options. idleTimeout: the platform default 0 keeps idle keep-alive connections and clients that stopped
 * reading open forever; 255 s is Bun's maximum (and what 0.2.0 used). disablePreemptiveShutdown: on SIGTERM/SIGINT,
 * in-flight calls are interrupted at once (fetches aborted, cache handles closed) instead of the platform's 20 s
 * drain, which outlasts Docker's 10 s stop grace (then SIGKILL).
 */
export function serveOptions(o: { host: string; port: number }) {
  return { hostname: o.host, port: o.port, idleTimeout: 255, disablePreemptiveShutdown: true } as const;
}

export const platform: Platform = {
  stdio: BunStdio.layer,
  httpServer: (o) => BunHttpServer.layer(serveOptions(o)).pipe(Layer.catchCause(bindFailure)),
  runMain: (effect) => BunRuntime.runMain(effect, { teardown: signalTeardown() }),
};
