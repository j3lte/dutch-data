// Run by test/core/public-url.test.ts under node: the undici dispatcher path of the SSRF pinning (Node fetch only),
// plain and with NODE_USE_ENV_PROXY=1 (the env decides; a NO_PROXY host connects directly and must be pinned).
import http from "node:http";
import { Effect } from "effect";
const m = await import("../../../src/core/http/public-url.ts");
let hits = 0, lookups = 0;
const srv = http.createServer((_q, r) => { hits++; r.end("x"); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const pin = await Effect.runPromise(m.detectPinning(async () => { lookups++; return [{ address: "127.0.0.1", family: 4 }]; }));
let refused = false;
try { await fetch(`http://rebind.test:${srv.address().port}/`, { dispatcher: pin.dispatcher }); } catch (e) { refused = m.isNotPublicRefusal(e); }
srv.close();
console.log(JSON.stringify({ tag: pin._tag, agent: pin.dispatcher?.constructor.name ?? null, refused, hits, lookups }));
