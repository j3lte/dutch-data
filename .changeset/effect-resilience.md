---
"@j3lte/dutch-data": minor
---

Steadier answers when a source is down, and output flags for the servers.

- **Stale answers instead of errors.** When an upstream API fails (network error, timeout, 5xx, 429 after retries), or
  too many calls to one source are already queued (the server's own rate limit for that source), a tool answers from the newest cached copy if it is recent enough, with a second text block naming the source, when
  the data was fetched, how old it is and why the live call failed. Limits: 1 hour for live data and anything about
  people (wanted and missing persons), 24 hours for searches and listings, 30 days for statistics, documents, rulings
  and metadata. A 4xx never falls back. The CLI prints these lines on stderr.
- **Faster failures.** Per source (and per extra host: PDOK, the Politie open data server, Tweede Kamer full-text
  search, Debat Direct, and each host of a URL passed to the data.overheid.nl tools), 5 failed calls within 60 s stop
  calls to it for 30 s, so tools answer stale data or fail at
  once instead of running into timeouts. A tool call ends after 60 s (180 s for tools that query CBS or Politie
  observation tables and the data.overheid.nl CSV/Socrata tools), answering stale data when it has some.
- **Cancellation stops upstream work.** A cancelled MCP call, an HTTP client that goes away or a closed stdin now
  stops the call's requests, retries, waits and `pdftotext` process.
- **`--toon` / `--json`** on `dutch-data mcp` and `dutch-data serve` set the result encoding for that process. A
  tool's own format (GeoJSON) wins, then the flag, then `OUTPUT_FORMAT`. Both flags at once is a usage error (exit 2).
- **Cache wiped once.** The cache format is versioned; the first start after this upgrade empties the old cache files.
  Older versions sharing the same `CACHE_DIR` keep working. `cache query` reads table `entries`.
- **HTTP sessions for 2025-era clients.** `serve` now gives clients on protocol 2025-11-25 and older a session in
  memory (at most 1 000 per process; at capacity the least recently used idle one is evicted). Behind several
  replicas those clients need sticky sessions on `Mcp-Session-Id`. Without `AUTH_TOKEN`, anyone who reaches the
  server can evict other clients' idle sessions. 2026-07-28 clients stay sessionless.
- **Invalid parameters** come back as an `isError` result naming the field on protocol 2025-11-25 and later, and as
  JSON-RPC error `-32602` on older protocols. Generic validation messages are worded differently; the custom hints
  (date formats, ECLIs, …) are unchanged.
- **Safer URL fetching.** The data.overheid.nl tools that fetch a URL you pass now connect only to the addresses
  they checked as public, so a DNS server that changes its answer between the check and the request (DNS rebinding)
  can no longer point them at a private or local address. Through an HTTP(S) proxy (`NODE_USE_ENV_PROXY=1`) the
  proxy resolves the host; see SECURITY.md.
- **Other changes:** piping CLI output into a reader that stops early (`dutch-data … | head`) ends quietly with exit
  code 0 instead of a stack trace (other stdout write errors: one line on stderr, exit 1); the CLI honours a tool's own JSON format also with `--toon` (`politie_geojson`); an invalid
  JSON body over HTTP gets `200` with JSON-RPC error `-32700` (was `400`); `serve` stops at once on SIGTERM/SIGINT,
  interrupting calls in flight (they get `503`) instead of waiting up to 20 s; on Bun, `serve` closes idle connections
  after 255 s.
