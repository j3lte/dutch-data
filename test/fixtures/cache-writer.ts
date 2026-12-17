// Spawned by test/resilience/processes.test.ts: writes 200 entries to the `shared` source through the real CacheStore
// as fast as possible, then checks its own rows are all there. Warnings (a lock error, a reset) go to stderr.
import { Effect, Layer } from "effect";
import { CacheStore, cacheStoreLayer } from "../../src/core/cache/store.ts";
import { configFromEnv } from "../../src/core/config.ts";
import { sqliteFilesLayer } from "../../src/core/db.ts";
import { loggerLayer } from "../../src/core/log.ts";

const tag = process.argv[2] ?? "x";

const program = Effect.gen(function* () {
  const store = yield* CacheStore;
  const now = Date.now();
  for (let i = 0; i < 200; i++) {
    yield* store.put("shared", { key: `${tag}-${i}`, body: JSON.stringify({ tag, i }), fetchedAt: now, freshUntil: now + 60_000, staleUntil: now + 3_600_000 });
  }
  const rows = (yield* store.query("shared", `SELECT COUNT(*) AS n FROM entries WHERE key LIKE '${tag}-%'`)) as Array<{ n: number }>;
  return rows[0]?.n;
});

const layer = Layer.merge(cacheStoreLayer.pipe(Layer.provide(Layer.merge(Layer.orDie(configFromEnv(process.env)), sqliteFilesLayer))), loggerLayer("warn"));
const n = await Effect.runPromise(program.pipe(Effect.provide(layer)));
if (n !== 200) {
  process.stderr.write(`expected 200 rows for ${tag}, got ${n}\n`);
  process.exit(1);
}
