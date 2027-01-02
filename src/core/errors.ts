/**
 * Tagged errors a tool may fail with on purpose. The MCP layer turns the expected ones into `isError: true` results
 * with a short, LLM-readable message (`clientMessage`); anything else becomes a generic "internal error".
 */
import { Cause, Data, Effect } from "effect";

/**
 * Why an upstream call failed. `refused`: our own refusal (bad URL, SSRF, oversized body, …), never retried, counted
 * or answered from the cache. `overloaded`: our own throttle queue for the source is full, or a quota of ours (a day
 * limit of an API key) is used up; not the source's fault (not counted), but a stored value may answer it.
 */
export type UpstreamReason = "network" | "timeout" | "status" | "refused" | "deadline" | "overloaded";

/** Upstream API failure. `status` 0 = no response. */
export class UpstreamError extends Data.TaggedError("UpstreamError")<{
  source: string;
  status: number;
  message: string;
  url?: string;
  reason: UpstreamReason;
}> {}

/** `Upstream`'s refusal of a body over the route's `maxBytes`: a tool may answer that with a link instead. */
export function isTooLarge(e: unknown): boolean {
  return e instanceof UpstreamError && e.reason === "refused" && e.message.startsWith("response too large");
}

/** Bad or ambiguous input. `hint` tells the model how to fix the call. */
export class ToolInputError extends Data.TaggedError("ToolInputError")<{ message: string; hint?: string }> {}

/** A ToolInputError from today's positional `(message, hint)`, for code that builds many of them. */
export function inputError(message: string, hint?: string): ToolInputError {
  return new ToolInputError(hint === undefined ? { message } : { message, hint });
}

/** Circuit breaker open for `source` until the epoch-ms `until`. */
export class SourceUnavailable extends Data.TaggedError("SourceUnavailable")<{ source: string; until: number }> {}

/** Tool did not finish within its time budget. */
export class ToolTimeout extends Data.TaggedError("ToolTimeout")<{ tool: string; seconds: number }> {}

/** Invalid configuration at startup. */
export class ConfigError extends Data.TaggedError("ConfigError")<{ message: string }> {}

export type ToolError = UpstreamError | ToolInputError | SourceUnavailable | ToolTimeout;

/** Failure that counts toward the circuit breaker: network, timeout, 5xx or 429. */
export function isCounted(e: unknown): boolean {
  if (!(e instanceof UpstreamError)) return false;
  if (e.reason === "network" || e.reason === "timeout") return true;
  return e.reason === "status" && (e.status >= 500 || e.status === 429);
}

/** Failure after which a fallback source may be tried. */
export function isFallbackEligible(e: unknown): boolean {
  if (e instanceof UpstreamError && (e.reason === "deadline" || e.reason === "overloaded")) return true;
  return isCounted(e) || e instanceof SourceUnavailable;
}

/**
 * Run a pure, synchronous function that reports bad input by throwing (date ranges, ECLIs, name lookups: they stay plain
 * functions). A thrown `ToolInputError` or `UpstreamError` becomes the failure; anything else thrown is a defect.
 */
export function fromPure<A>(f: () => A): Effect.Effect<A, ToolInputError | UpstreamError> {
  return Effect.suspend(() => {
    try {
      return Effect.succeed(f());
    } catch (e) {
      return e instanceof ToolInputError || e instanceof UpstreamError ? Effect.fail(e) : Effect.die(e);
    }
  });
}

const GENERIC = { message: "Internal error while running the tool.", expected: false } as const;

/** The message of an expected error; undefined for anything else. */
function expectedMessage(err: unknown, now: number): string | undefined {
  if (err instanceof ToolInputError) return err.hint ? `${err.message}\n${err.hint}` : err.message;
  if (err instanceof UpstreamError) {
    const status = err.status && !err.message.includes(`(HTTP ${err.status}`) ? ` (HTTP ${err.status})` : "";
    return `${err.source} upstream error${status}: ${err.message}`;
  }
  if (err instanceof SourceUnavailable) {
    const secs = Math.max(1, Math.ceil((err.until - now) / 1000));
    return `${err.source} upstream unavailable: cut off after repeated failures, retry in ${secs} s`;
  }
  if (err instanceof ToolTimeout) return `${err.tool} did not finish within ${err.seconds} s`;
  return undefined;
}

/** Message for a client: expected errors verbatim, everything else generic. */
export function clientMessage(cause: Cause.Cause<unknown>, now: number): { message: string; expected: boolean } {
  for (const reason of cause.reasons) {
    if (!Cause.isFailReason(reason)) continue;
    const message = expectedMessage(reason.error, now);
    // a cut through an emoji leaves half of it, which clients may refuse
    if (message !== undefined) return { message: message.toWellFormed(), expected: true };
  }
  return { ...GENERIC };
}
