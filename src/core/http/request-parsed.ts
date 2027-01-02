/**
 * One JSON request inside a caller's own `Cache.cached` (the shaped value is stored, not the raw body), where some
 * statuses are bad input rather than a failure. `refuse` turns those into the error to fail with (it gets the status,
 * the body and the response headers, names in lower case); because that happens inside the fetch, a refusal is never
 * cached.
 */
import { Effect } from "effect";
import type { SourceUnavailable, ToolInputError, UpstreamError } from "../errors.ts";
import { parse } from "./odata.ts";
import { Upstream, type RequestSpec } from "./upstream.ts";

type Refusal = ToolInputError | UpstreamError;

/** Request `spec` (list the statuses `refuse` handles in `allowStatus`), read the body and parse it as JSON. */
export const requestParsed = Effect.fn("core.requestParsed")(function* <T>(
  spec: RequestSpec,
  refuse?: (status: number, body: string, headers: Readonly<Record<string, string>>) => Refusal | undefined,
): Effect.fn.Return<T, Refusal | SourceUnavailable, Upstream> {
  const up = yield* Upstream;
  const { status, headers, body } = yield* up.reply(spec);
  const refusal = refuse?.(status, body, headers);
  if (refusal) return yield* Effect.fail(refusal);
  return yield* parse<T>(body, spec.url, spec.source, status);
});
