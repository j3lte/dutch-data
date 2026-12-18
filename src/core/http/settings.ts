/** Upstream HTTP tunables (today's `httpDefaults`). A Reference, so a test or a route can override them locally. */
import { Context } from "effect";

export interface UpstreamSettingsShape {
  /** Per attempt, before the deadline cap. */
  timeoutMs: number;
  /** Retries after the first attempt. */
  retries: number;
  /** Backoff base: `backoffMs × 2^i × [0.75, 1.25)`. */
  backoffMs: number;
  /** A longer `Retry-After` fails instead of waiting. */
  maxRetryAfterMs: number;
  maxRedirects: number;
  /** Default response body cap. */
  maxBytes: number;
  /** A throttled request whose slot is further away than this fails instead of queueing. */
  maxQueueWaitMs: number;
}

export const UpstreamSettings = Context.Reference<UpstreamSettingsShape>("dutch-data/UpstreamSettings", {
  defaultValue: () => ({
    timeoutMs: 15_000,
    retries: 3,
    backoffMs: 500,
    maxRetryAfterMs: 30_000,
    maxRedirects: 5,
    maxBytes: 64 * 1024 * 1024,
    maxQueueWaitMs: 30_000,
  }),
});
