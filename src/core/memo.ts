/**
 * Memo: a value kept in memory per key for a short time, shared by every call of this process. For parsed data that
 * is expensive to rebuild on each call although `Cache` still holds it (the CBS catalog: ~6 000 entries, 2 MB of
 * JSON, resolved by nearly every cbs call). The value is shared, not copied: callers must not mutate it.
 *
 * Only successes are kept; a failure is not, so the next call loads again. Two calls that miss at once both load
 * (`Cache` behind the load shares the fetch itself). Time comes from `Clock`; every layer starts empty.
 */
import { Clock, Context, Effect, Layer } from "effect";

export class Memo extends Context.Service<
  Memo,
  {
    /** `load`'s value under `key`, reused for `ttlMs` after it was loaded. One key holds one kind of value. */
    get<A, E, R>(key: string, ttlMs: number, load: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
  }
>()("dutch-data/Memo") {}

interface Entry {
  at: number;
  value: unknown;
}

function make(): Context.Service.Shape<typeof Memo> {
  const entries = new Map<string, Entry>();
  return {
    get<A, E, R>(key: string, ttlMs: number, load: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
      return Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const hit = entries.get(key);
        // a key is only ever loaded by one kind of `load`, so its value is that load's A
        if (hit && now - hit.at < ttlMs) return hit.value as A;
        const value = yield* load;
        entries.set(key, { at: now, value });
        return value;
      });
    },
  };
}

export const memoLayer: Layer.Layer<Memo> = Layer.sync(Memo, make);
