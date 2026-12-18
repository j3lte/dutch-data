/**
 * Background: work that outlives the tool call that started it (a long index build), for the server processes
 * (`mcp`, `serve`) only. The work runs in the layer's scope, not the caller's: the call's deadline or a cancelled
 * request does not stop it, closing the program's scope (SIGTERM/SIGINT, stdin closed) interrupts it. One fiber per
 * key at a time. A one-shot CLI run would exit before the work is done, so there `fork` runs nothing and answers
 * false: the caller takes its own route (a detached child process).
 *
 * The work runs with the caller's services (like `Memo.get`'s load): the forked fiber inherits the caller's context,
 * which a handler always has. What belongs to the one call is stripped (`isolate`): its deadline (every upstream
 * request of the work would fail "deadline" once the call's 60/180 s are up), its stale notes, its span and its log
 * annotations.
 */
import { Cause, Context, Effect, Layer, References } from "effect";
import { StaleNotes } from "./cache/stale.ts";
import { AppConfig } from "./config.ts";
import { Deadline } from "./deadline.ts";

export class Background extends Context.Service<
  Background,
  {
    /**
     * Start `work` under `key` unless one is already running: true when it started, false when the key was busy or
     * this is a one-shot CLI run (nothing started). Failures and defects of the work are logged, never surfaced.
     */
    fork<R>(key: string, work: Effect.Effect<void, never, R>): Effect.Effect<boolean, never, R>;
    /** Whether work under `key` is running in this process. */
    running(key: string): Effect.Effect<boolean>;
  }
>()("dutch-data/Background") {}

/** Log what ended the work, except an interrupt: that is the program shutting down. */
function logEnd(cause: Cause.Cause<unknown>): Effect.Effect<void> {
  if (Cause.hasInterruptsOnly(cause)) return Effect.void;
  return Effect.logWarning("background work failed").pipe(Effect.annotateLogs({ cause: Cause.pretty(cause) }));
}

/** `work` without the calling tool call's per-call context: no deadline, no stale notes, a root span, `key` logs. */
function isolate<R>(key: string, work: Effect.Effect<void, never, R>): Effect.Effect<void, never, R> {
  // omit's type drops StaleNotes from R; the work never needs it (Cache reads it with serviceOption)
  const withoutNotes = (ctx: Context.Context<R>) => Context.omit(StaleNotes)(ctx) as Context.Context<R>;
  return work.pipe(
    Effect.withSpan("core.background", { root: true, attributes: { key } }),
    Effect.provideService(References.CurrentLogAnnotations, { key }),
    Effect.provideService(Deadline, undefined),
    Effect.updateContext(withoutNotes),
  );
}

/** Scoped: the work forks into the layer's scope and is interrupted when that scope closes. */
export const backgroundLayer: Layer.Layer<Background, never, AppConfig> = Layer.effect(
  Background,
  Effect.gen(function* () {
    const server = (yield* AppConfig).processMode === "server";
    const scope = yield* Effect.scope;
    const keys = new Set<string>();
    function fork<R>(key: string, work: Effect.Effect<void, never, R>): Effect.Effect<boolean, never, R> {
      return Effect.suspend(() => {
        if (!server || keys.has(key)) return Effect.succeed(false);
        // claimed synchronously, before the fork: a second caller in between sees the key as busy
        keys.add(key);
        // the failure log runs inside isolate too: under the work's span and `key`, not the caller's
        const guarded = isolate(key, work.pipe(Effect.catchCause((cause) => logEnd(cause)))).pipe(
          Effect.ensuring(Effect.sync(() => void keys.delete(key))),
        );
        return Effect.forkIn(guarded, scope).pipe(Effect.as(true));
      });
    }
    return Background.of({ fork, running: (key) => Effect.sync(() => keys.has(key)) });
  }),
);
