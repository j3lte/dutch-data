# @j3lte/dutch-data

## 0.4.1

### Patch Changes

- [#24](https://github.com/j3lte/dutch-data/pull/24) [`c0e5d69`](https://github.com/j3lte/dutch-data/commit/c0e5d69e9a99b29a9b449dace6e96f9fef9ff8a6) - Fix `bij` lookups: a street without a house number ("Coolsingel, Rotterdam") now resolves to the street, and a town to its woonplaats instead of the gemeente centroid, which for Rotterdam lies in the port ([#23](https://github.com/j3lte/dutch-data/issues/23)).

## 0.4.0

### Minor Changes

- [#10](https://github.com/j3lte/dutch-data/pull/10) [`4502339`](https://github.com/j3lte/dutch-data/commit/4502339d4d123e38990d8719cc1400907a0116fc) - `cbs_query`: a result with one numeric measure over several periods now carries trend columns per row:
  `vorige_periode`, `vorige_waarde`, `verschil` and `verschil_pct`, against the previous period of the same series
  (same codes on every other dimension). Years, half years, quarters and months are separate sequences; wide results
  (several measures), `top` rankings and a single period stay unchanged.

- [#22](https://github.com/j3lte/dutch-data/pull/22) [`1b65e4b`](https://github.com/j3lte/dutch-data/commit/1b65e4bb670ae3dd097147522849b6b3122e59aa) - ndw: `ndw_matrix_signs` shows what the signs above the lanes say now. Two CLI-only commands read NDW's big feeds as a stream: `dutch-data ndw roadworks-planned` (planned roadworks and events) and `dutch-data ndw travel-times` (travel times and delays per segment).

- [#21](https://github.com/j3lte/dutch-data/pull/21) [`0fc109a`](https://github.com/j3lte/dutch-data/commit/0fc109adf453ba6f798e832651e8711f762c71ab) - New source `ndw` (Nationaal Dataportaal Wegverkeer), keyless, with an `ndw` skill:
  - `ndw_traffic_now`: traffic jams, accidents and roadworks now, by road, provincie or place
  - `ndw_bridge_openings`: bridge openings now and planned, named from FIS
  - `ndw_raw`: raw DATEX II situations

- [#14](https://github.com/j3lte/dutch-data/pull/14) [`7e91de0`](https://github.com/j3lte/dutch-data/commit/7e91de0c1fc3996803c02bed92fd8ec5e8e6ddd7) - `overheid_query` takes `gebied`: a gemeente, woonplaats, wijk, buurt or provincie name limits OGC API, ArcGIS and WFS
  results to that area's exact boundary. Fixed: a WFS `bbox` without a filter matched nothing, and a `bbox` next to a
  `filter` was dropped.

- [#15](https://github.com/j3lte/dutch-data/pull/15) [`cc512d1`](https://github.com/j3lte/dutch-data/commit/cc512d1f076ecbf5cac59098b93ffb41618bda49) - `overheid_get` takes `body`: the URL is then POSTed, for query APIs that take their parameters in the body
  (Rijkswaterstaat's WaterWebservices). The CLI takes `--full` on raw tools to get the whole reply instead of the
  capped one, meant for writing to a file.

- [#17](https://github.com/j3lte/dutch-data/pull/17) [`371d202`](https://github.com/j3lte/dutch-data/commit/371d2023b1a7f122030901154ea8287164e9fa07) - New source `rws` (Rijkswaterstaat) with the `rws` skill:
  
  - `rws_water_now`, `rws_water_series`, `rws_locations`: water levels, discharge, temperature, waves and wind; series,
    forecasts and tide.
  - `rws_accident_count`, `rws_accidents`: registered road accidents (BRON) 2022-2024; the skill covers older years.
  - `rws_raw`: other WaterWebservices (DD-API) services.

- [#20](https://github.com/j3lte/dutch-data/pull/20) [`4b5f040`](https://github.com/j3lte/dutch-data/commit/4b5f0401d9b3f470f096ff50e632cd92976f9188) - Rijkswaterstaat roads and waterways: `rws_road` (road managers, km posts, speed limits), `rws_assets` (bridges, tunnels, viaducts, locks), `rws_waterway_objects` (waterway bridges, locks and berths with operating hours) and the experimental `rws_closures` (Notices to Skippers).

- [#13](https://github.com/j3lte/dutch-data/pull/13) [`0b1ecf7`](https://github.com/j3lte/dutch-data/commit/0b1ecf7dee153d84552d8637e6f00216e33cb800) - New source `wetten` (Basiswettenbestand, wetten.overheid.nl) with the `wetten` skill:
  
  - `wetten_search`: find regelingen by title, afkorting or subject.
  - `wetten_text`: an artikel, a law's inhoud or every artikel with a word, as in force on any date.
  - `wetten_raw`: a CQL query to the BWB SRU.
  
  Search uses a local index that builds itself in the background (`WETTEN_INDEX=off` stops that).

### Patch Changes

- [#9](https://github.com/j3lte/dutch-data/pull/9) [`87ad0d0`](https://github.com/j3lte/dutch-data/commit/87ad0d03278d18ae671f92e4363fc58d20b9f71c) - Claude Code keeps `dutch_data_sources` loaded when it defers MCP tools behind tool search. The server instructions
  now say how to read a result: `isError` is a failure to act on, zero results without an error is a real empty
  answer, and a `fout` field marks the one part that failed.

- [#11](https://github.com/j3lte/dutch-data/pull/11) [`ff7f681`](https://github.com/j3lte/dutch-data/commit/ff7f6810a962ccd1191207a1d60606bb77efac98) - Every tool refuses a string argument over 2 000 characters before it runs, with an error naming the argument and the
  limit. Arguments that take long expressions (the raw tools, `overheid_query` `where`, `tk_count` and `tk_group_by`
  `filter`) allow 3 000 to 8 000.

- [#16](https://github.com/j3lte/dutch-data/pull/16) [`99d5f48`](https://github.com/j3lte/dutch-data/commit/99d5f48007567dfa0dc264d1cfbf405051205194) - Two processes opening a new cache file at the same moment no longer trip over each other. The one that judged the
  file could see the other's half-finished setup and either refuse the file ("not a dutch-data cache file") or reset
  it, deleting the other's live file (which then failed with "disk I/O error"). The stamp, version and tables are now
  read in one consistent snapshot.

- [#19](https://github.com/j3lte/dutch-data/pull/19) [`acd7a29`](https://github.com/j3lte/dutch-data/commit/acd7a29bc58a0ffe9355f8098884f1f5302a898b) - The package and plugin descriptions now name all sources, wetten and Rijkswaterstaat included.

## 0.3.0

### Minor Changes

- [#6](https://github.com/j3lte/dutch-data/pull/6) [`fc09837`](https://github.com/j3lte/dutch-data/commit/fc0983744580ca1b25dbf56773be3a043a750d31) - Steadier answers when a source is down, and output flags for the servers.
  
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

## 0.2.0

### Minor Changes

- [#2](https://github.com/j3lte/dutch-data/pull/2) [`0fd2675`](https://github.com/j3lte/dutch-data/commit/0fd2675cd8e5f42cfa5b30f69b5df401497a5513) - New `tk_video` tool: watch and clip links for Tweede Kamer debates on Debat Direct. Give an activiteit number
  (`2026A00692`) and get the Debat Direct page and an HLS URL per debate segment (plays in VLC or Safari, downloads with
  yt-dlp or ffmpeg); `speaker` adds clips of one person's turns, and without an activity it lists a day's filmed
  debates. `tk_transcript` gets `video: true`: every speech gets a link that jumps to it on Debat Direct and an HLS clip
  of exactly that speech. Debat Direct's API is undocumented, so this is experimental. Each video result links the
  Tweede Kamer's licence terms for the footage.

## 0.1.0

### Minor Changes

- Initial release. Dutch public data for LLM agents from CBS StatLine, Politie, Tweede Kamer, Rechtspraak and
  data.overheid.nl, shipped three ways: a Claude Code plugin (skills plus a bundled stdio MCP server), the npm package
  `@j3lte/dutch-data` (CLI and stdio MCP server for other MCP clients) and a self-hostable Streamable HTTP MCP server
  (Docker image `ghcr.io/j3lte/dutch-data`).
