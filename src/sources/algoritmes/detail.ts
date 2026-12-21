/** algoritmes_detail: one register record by LARS code (GET), sections as plain text. */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { getOne, type AlgError } from "./client.ts";
import { detailOf, type Obj } from "./shape.ts";

export const LARS_PATTERN = /^\d{6,10}$/;

export const algorithmDetail = Effect.fn("algoritmes.detail")(function* (lars: string): Effect.fn.Return<Obj, AlgError, Upstream | Cache> {
  return yield* getOne(lars, detailOf);
});
