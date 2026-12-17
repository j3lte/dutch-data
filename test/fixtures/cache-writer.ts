// Spawned by cache.test.ts: writes 200 entries to the `shared` source as fast as possible.
import { closeAll, query, store } from "../../src/cache.ts";

const tag = process.argv[2] ?? "x";
for (let i = 0; i < 200; i++) await store("shared", `${tag}-${i}`, 60, { tag, i });
const [row] = await query<{ n: number }>("shared", "SELECT COUNT(*) AS n FROM cache WHERE key LIKE ?", [`${tag}-%`]);
closeAll();
if (row?.n !== 200) {
  process.stderr.write(`expected 200 rows for ${tag}, got ${row?.n}\n`);
  process.exit(1);
}
