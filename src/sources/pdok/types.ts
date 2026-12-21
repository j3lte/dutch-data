import type { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import type { SourceUnavailable, ToolInputError, UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";

export type PdokFn<A> = Effect.fn.Return<A, ToolInputError | UpstreamError | SourceUnavailable, Upstream | Cache>;
export type Pdok<A> = Effect.Effect<A, ToolInputError | UpstreamError | SourceUnavailable, Upstream | Cache>;
