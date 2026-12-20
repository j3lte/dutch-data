<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/j3lte/dutch-data/main/docs/assets/banner-dark.svg">
    <img src="https://raw.githubusercontent.com/j3lte/dutch-data/main/docs/assets/banner-light.svg" alt="dutch-data: Dutch public data for LLM agents" width="100%">
  </picture>
</h1>

Dutch public data for LLM agents: **CBS StatLine** statistics, **Politie** crime data, **Tweede Kamer**
(parliament), **Rechtspraak** (court rulings), **wetten** (laws in force), **Rijkswaterstaat** (water levels, road
accidents), **NDW** (road traffic now) and **data.overheid.nl** (every other government dataset and API), as MCP
tools, a CLI and Claude skills.

[![ci](https://github.com/j3lte/dutch-data/actions/workflows/ci.yml/badge.svg)](https://github.com/j3lte/dutch-data/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@j3lte/dutch-data)](https://www.npmjs.com/package/@j3lte/dutch-data)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

One codebase, three ways to use it:

1. **Claude Code plugin**: skills plus a bundled MCP server.
2. **npm package** `@j3lte/dutch-data`: a CLI and stdio MCP server for any MCP client (Claude Desktop, Cursor,
   Gemini CLI, Codex, …).
3. **Self-hosted HTTP MCP server**: a Docker image for web clients (claude.ai, ChatGPT, the xAI API) that only speak
   remote MCP.

Tool results are encoded as [TOON](https://toonformat.dev) by default: statistical tables cost far fewer tokens
than JSON. Set `OUTPUT_FORMAT=json`, or start the server with `--json`, for JSON (see [Output format](#output-format)).

## Quick start

### Claude Code

```
/plugin marketplace add j3lte/dutch-data
/plugin install dutch-data@dutch-data
```

The plugin starts the server with `bun`; install [Bun](https://bun.sh) ≥ 1.2. It asks for the output format,
whether to expose the raw tools and which sources to load.

### Other MCP clients (stdio)

```sh
bunx --bun @j3lte/dutch-data mcp     # recommended (note: --bun before the package name)
npx -y @j3lte/dutch-data mcp         # Node ≥ 24
```

Per-client config snippets: [docs/clients.md](docs/clients.md).

### Self-hosted (HTTP)

```sh
cd deploy && cp .env.example .env    # set AUTH_TOKEN, ALLOWED_ORIGINS
docker compose up -d                 # http://localhost:3000/mcp
```

See [docs/self-hosting.md](docs/self-hosting.md) for TLS, auth options, origins and rate limits. 2025-era MCP
clients get a session held in the server's memory (at most 1 000 per process; at capacity a new one evicts the least
recently used idle session). Behind several replicas they need sticky sessions on `Mcp-Session-Id`, and without
`AUTH_TOKEN` anyone who reaches the server can evict other clients' idle sessions. 2026-07-28 clients need no
session.

### CLI

```sh
bunx --bun @j3lte/dutch-data sources
bunx --bun @j3lte/dutch-data map list
bunx --bun @j3lte/dutch-data map get gemeente --year 2025 --download gemeenten.geojson
bunx --bun @j3lte/dutch-data cbs search-tables werkloosheid gemeente
bunx --bun @j3lte/dutch-data cbs population Utrecht,Amersfoort --period 2015..2025
bunx --bun @j3lte/dutch-data <source> <command> --help
```

Every MCP tool is a CLI command: `dutch-data <source> <tool name without prefix>`. Output is pretty JSON;
`--json` prints NDJSON, `--toon` prints TOON. A tool with its own format (`politie_geojson`) prints JSON even with
`--toon`.

A few commands exist only in the CLI, for feeds too big for an MCP tool call (listed per source below as "CLI
only"). They stream the feed, cache the rows, and are meant to be written to a file:

```sh
bunx --bun @j3lte/dutch-data ndw roadworks-planned --van 2027-01-09 --tot 2027-01-11 --weg A2 > werk.json
bunx --bun @j3lte/dutch-data ndw travel-times --bij Utrecht --json > reistijden.ndjson
```

## Requirements

Bun ≥ 1.2 **or** Node ≥ 24. Bun is recommended (faster start), preferably the latest; CI tests the bundle on Bun 1.2.0
and on the latest Bun. On Node, the current LTS (Node 26) is preferred.

## Sources

<!-- sources:start -->

### CBS StatLine (`cbs`)

Statistics Netherlands: any StatLine table, demographics, regions, neighbourhoods. https://opendata.cbs.nl/statline

| Tool | What it does |
|---|---|
| `cbs_search_tables` | Search CBS tables |
| `cbs_table_info` | Describe a CBS table |
| `cbs_codes` | List codes of a CBS table dimension |
| `cbs_methodology` | CBS table methodology |
| `cbs_query` | Query any CBS table |
| `cbs_raw` | Raw CBS OData request |
| `cbs_population` | Population by region, age and sex |
| `cbs_age_pyramid` | Age pyramid |
| `cbs_origin` | Population by origin (herkomst) |
| `cbs_migration` | Population change and migration |
| `cbs_migration_by_country` | Immigration and emigration by country |
| `cbs_neighbourhood` | Wijk and buurt figures |
| `cbs_region` | Regional classification of gemeenten |

### Politie open data (`politie`)

Registered crime, overlast, response times per region; wanted/missing persons, police news, wijkagenten. https://data.politie.nl

| Tool | What it does |
|---|---|
| `politie_tables` | List Politie open data tables |
| `politie_table_info` | Politie table dimensions and topics |
| `politie_methodology` | Politie table methodology text |
| `politie_find_region` | Find Politie region codes |
| `politie_crime_types` | Crime and overlast categories |
| `politie_area` | Region hierarchy and inhabitants |
| `politie_address` | Address to CBS codes |
| `politie_crimes` | Registered crime per region |
| `politie_nuisance` | Registered overlast per region |
| `politie_clearance` | Clearance rates (ophelderingen) |
| `politie_response_times` | Prio 1 response times |
| `politie_trend` | Yearly trend with % change |
| `politie_year_to_date` | Year to date vs a year earlier |
| `politie_breakdown` | Which crime types dominate |
| `politie_ranking` | Rank areas |
| `politie_geojson` | Choropleth GeoJSON |
| `politie_neighbourhood_profile` | Safety profile of an address or buurt |
| `politie_wanted` | Wanted persons and witness appeals |
| `politie_missing` | Missing persons |
| `politie_case` | One wanted/missing case |
| `politie_news` | Police news |
| `politie_community_officer` | Wijkagent for an address |
| `politie_stations` | Police stations near a place |
| `politie_urgent` | Urgent police message |
| `politie_raw` | Raw OData on a Politie table |

### Tweede Kamer open data (`tk`)

Dutch House of Representatives: members, parties, votes, motions, documents, debates, agenda. https://opendata.tweedekamer.nl

| Tool | What it does |
|---|---|
| `tk_members` | Current Kamerleden |
| `tk_person` | Find a person / profile |
| `tk_parties` | Fracties and seats |
| `tk_committees` | Commissies and their members |
| `tk_composition` | Composition on a date |
| `tk_register` | Nevenfuncties, reizen, geschenken |
| `tk_motions` | Moties / amendementen with outcome |
| `tk_vote` | One vote in detail |
| `tk_votes` | Everything voted on a day / period |
| `tk_voting_behaviour` | A fractie's vote counts / agreement with another |
| `tk_agreement_matrix` | Agreement matrix of all fracties |
| `tk_dissenters` | Members voting against their fractie |
| `tk_success_rate` | Adoption rate per fractie / member |
| `tk_ranking` | Most active members / fracties |
| `tk_case` | One zaak with everything around it |
| `tk_search` | Find zaken / documents by title |
| `tk_document` | Document metadata |
| `tk_dossier` | Kamerstukdossier overview |
| `tk_questions` | Schriftelijke vragen and answers |
| `tk_fulltext_search` | Full-text search in parliamentary publications |
| `tk_text` | Read a document's text |
| `tk_attachments` | Bijlagen of a document |
| `tk_agenda` | Kamer agenda |
| `tk_debate` | One debate: participants, ministers, zaken |
| `tk_transcript` | Stenogram (what was said in a debate) |
| `tk_commitments` | Toezeggingen (ministers' commitments) |
| `tk_speaking_stats` | Words spoken per fractie or lid |
| `tk_video` | Debate video (Debat Direct) |
| `tk_count` | Count rows (OData) |
| `tk_group_by` | Distribution / ranking (OData $apply) |
| `tk_changes` | What changed since |
| `tk_raw` | Raw OData query |

### Open Data van de Rechtspraak (`rechtspraak`)

Published Dutch court rulings: search, counts, full text, appeal chains, judges. https://data.rechtspraak.nl

| Tool | What it does |
|---|---|
| `rechtspraak_search` | Search Dutch court rulings |
| `rechtspraak_count` | Count Dutch court rulings |
| `rechtspraak_ruling` | Read a Dutch court ruling |
| `rechtspraak_chain` | Follow a ruling's appeal chain |
| `rechtspraak_judges` | Find Dutch judges |
| `rechtspraak_judge_rulings` | Rulings linked to a judge |
| `rechtspraak_values` | Rechtspraak value lists |
| `rechtspraak_info` | Rechtspraak open data: totals and limits |
| `rechtspraak_raw` | Raw XML from data.rechtspraak.nl |

### Basiswettenbestand (wetten.overheid.nl) (`wetten`)

Dutch national laws and regulations (BWB): find a law, read its artikelen as in force on a date. https://wetten.overheid.nl

| Tool | What it does |
|---|---|
| `wetten_search` | Find Dutch laws and regulations |
| `wetten_text` | Read a Dutch law |
| `wetten_raw` | Raw BWB SRU search |

CLI only (not MCP tools):

- `dutch-data wetten index`: Build or catch up the local wetten metadata index (runs in the background on its own)

### Rijkswaterstaat (`rws`)

Rijkswaterstaat: water levels, discharges and forecasts; road accidents (BRON); roads, assets, waterways and closures. https://rijkswaterstaatdata.nl

| Tool | What it does |
|---|---|
| `rws_water_now` | Latest Rijkswaterstaat water measurements |
| `rws_water_series` | Rijkswaterstaat water series and forecasts |
| `rws_locations` | Find Rijkswaterstaat measuring locations |
| `rws_accident_count` | Count road accidents (BRON) |
| `rws_accidents` | List road accidents (BRON) |
| `rws_road` | Dutch A or N road: managers, km range, what is at a km |
| `rws_assets` | Rijkswaterstaat bridges, tunnels, viaducts, locks |
| `rws_waterway_objects` | Bridges, locks and berths on Dutch waterways |
| `rws_closures` | Experimental: waterway closures (NtS) |
| `rws_raw` | Raw Rijkswaterstaat DD-API call |

### NDW (Nationaal Dataportaal Wegverkeer) (`ndw`)

NDW: traffic jams, accidents and roadworks on Dutch roads now; bridge openings; matrix signs. https://opendata.ndw.nu

| Tool | What it does |
|---|---|
| `ndw_traffic_now` | Traffic jams, accidents and roadworks now |
| `ndw_bridge_openings` | Bridge openings now and planned |
| `ndw_matrix_signs` | Matrix signs above the lanes now |
| `ndw_raw` | Raw NDW DATEX II situations |

CLI only (not MCP tools):

- `dutch-data ndw roadworks-planned`: Planned roadworks and events, from the 157 MB planning feed
- `dutch-data ndw travel-times`: Travel times and delays per road segment now, from the 56 MB measurement feed

### data.overheid.nl (`overheid`)

Which government source/API answers a data need; query Socrata/ArcGIS/OGC/WFS/CSV datasets. https://data.overheid.nl

| Tool | What it does |
|---|---|
| `overheid_route` | Which Dutch government source answers this data need |
| `overheid_search_datasets` | Search the data.overheid.nl catalog |
| `overheid_dataset` | One data.overheid.nl dataset in full |
| `overheid_sources` | Curated list of Dutch government data sources |
| `overheid_query` | Query a dataset through its own API |
| `overheid_catalog_overview` | data.overheid.nl catalog in numbers |
| `overheid_get` | GET or POST a government API URL |
| `overheid_ckan` | Raw data.overheid.nl CKAN action |

<!-- sources:end -->

Start with the `dutch_data_sources` tool (or `dutch-data sources`): it lists what is enabled, every tool, each
source's licence and the cache state.

### Boundary maps (`dutch_data_map`)

`dutch_data_map` returns the URL of a boundary map (GeoJSON or TopoJSON, WGS84 or RD) of one of 36 region types
(gemeenten, provincies, wijken, buurten, COROP, veiligheids-, GGD-, arbeidsmarktregio's, …) for a year, and says which
field (`statcode`) joins it to CBS and police figures. Without `regio` it lists the types. It never returns the file:
the CLI can save it (`dutch-data map get gemeente --download gemeenten.geojson`; `dutch-data map list [word]` lists).

The boundaries are CBS gebiedsindelingen (postcode4: CBS postcode statistics), published on PDOK under CC BY 4.0. The
files are made by [cartomap](https://github.com/cartomap/nl) and served from `cartomap.github.io`; that repository has
no licence file, so the tool only links to the files and never re-hosts them.

## Configuration

All settings are environment variables. Invalid values stop the server with a message naming the variable.

| Variable | Default | |
|---|---|---|
| `OUTPUT_FORMAT` | `toon` | Tool result encoding: `toon` or `json` |
| `SOURCES` | all | Comma-separated sources to load (`cbs,politie,tk,rechtspraak,wetten,rws,ndw,overheid`): fewer sources, fewer tool tokens |
| `RAW_TOOLS` | `true` | Register the raw passthrough tools (`cbs_raw`, `tk_raw`, …) for queries the other tools don't cover |
| `CACHE_DIR` | `$DUTCH_DATA_CACHE_DIR` → `$XDG_CACHE_HOME/dutch-data` → `~/.cache/dutch-data` | One SQLite file per source |
| `CACHE_DISABLED` | `false` | Fetch everything live |
| `CACHE_MAX_MB` | unset | Size budget in MB of every source's cache file, overriding the per-source defaults (cbs, tk, rechtspraak 100; politie 25; rws, overheid, ndw, wetten 50). A positive whole number |
| `WETTEN_INDEX` | `on` | Build the local legislation search index (`wetten-index.db` in `CACHE_DIR`) in the background; `off`, `false` or `0`: wetten tools answer live only |
| `LOG_LEVEL` | `info` (`warn` for CLI runs) | `error`, `warn`, `info`, `debug`; logs go to stderr |
| `HOST` | `127.0.0.1` | HTTP mode. The Docker image sets `0.0.0.0` |
| `PORT` | `3000` | HTTP mode |
| `MCP_PATH` | `/mcp` | HTTP endpoint path; a long random path doubles as a secret |
| `AUTH_TOKEN` | unset | HTTP mode: require `Authorization: Bearer <token>`; at least 16 characters (`openssl rand -hex 32`) |
| `ALLOWED_ORIGINS` | unset | Comma-separated browser origins allowed (others get 403) |
| `RATE_LIMIT_PER_MIN` | `60` | Per client IP, HTTP mode; `0` disables |
| `TRUST_PROXY` | `false` | Use `X-Forwarded-For` for the client IP |
| `TRUSTED_PROXY_HOPS` | `1` | With `TRUST_PROXY`: number of proxies in front of the server; the client IP is the Nth `X-Forwarded-For` entry from the right (1–10) |

### Output format

`dutch-data mcp` and `dutch-data serve` take `--toon` or `--json` to set the result encoding for that process.
Precedence: a tool's own format (`politie_geojson` is always JSON) > the flag > `OUTPUT_FORMAT` > TOON. Without a flag
nothing changes, so the plugin's output format setting keeps working. Both flags at once, or an unknown argument, is a
usage error (exit code 2).

### Errors

Tool failures come back as `isError: true` results with a message the model can act on (bad input with a hint, an
upstream error with its HTTP status, a source that is cut off, a call past its deadline). A parameter that fails the
input schema (wrong type, out of range) is an `isError` result naming the field on protocol 2025-11-25 and later, and
a JSON-RPC `-32602` error naming the field on older protocols.

No API keys are needed. APIs that require a personal key (KNMI Data Platform, KVK, DNB, the developer.overheid.nl
API register) are not supported yet: `overheid_route` and `overheid_sources` name them, say a key is needed and point
to keyless alternatives where there is one.

## Cache

Responses that rarely change (catalogs, table metadata, code lists, rulings) are cached on disk, one SQLite file
per source (`<CACHE_DIR>/<source>.db`), bounded in size and pruned automatically. Bodies of 4 KB and up are stored
compressed (zstd where the runtime has it, else gzip), so the files are several times smaller. Several processes can
share it. The cache format is versioned: the first start after an upgrade that changes it wipes the old files once
(only cached data is lost). Two versions with different cache formats on one `CACHE_DIR` wipe each other's files while
both run: give each its own directory.

Each source's file is bounded (cbs, tk, rechtspraak 100 MB; politie 25 MB; rws, overheid, ndw, wetten 50 MB, together
525 MB of stored bodies); `CACHE_MAX_MB=N` sets all eight to N MB. The `wetten` index is separate: up to 200 MB of law
text (`WETTEN_TEXT_MAX_MB`, not configurable, kept without a time limit; 29 large laws (BW, Sv, Sr, Awb, Wet IB 2001 and more) take 19 MB) is about
400 MB on disk, plus about 15 MB of metadata. Worst case on disk: about 0.95 GB by default, or 8 × N MB plus about
415 MB with `CACHE_MAX_MB=N`. CBS and Politie figures stay cached 30 days (their keys hold the table's `Modified`
stamp, so a corrected table is fetched again within a day for CBS, whose catalog is re-read every 24 h, and within
12 hours for Politie); the raw GET tools cache briefly (`cbs_raw`, `politie_raw` and
`rechtspraak_raw` 1 h, `tk_raw` 15 min).

```sh
dutch-data cache stats
dutch-data cache clear cbs      # one source
dutch-data cache clear          # everything
dutch-data cache query cbs "select key, bytes, raw_bytes from entries limit 5"   # ad-hoc SQL, table `entries`
```

**When a source is down.** A failed upstream call (network error, timeout, 5xx, 429 after retries) answers from the
newest stored copy if it is recent enough, and the result gets a second text block such as
`stale: tk data from 2026-12-17T14:02Z (6 h old); HTTP 503: …`, naming the source, when the data was fetched, its
age and why the live call failed. Limits: 1 hour for live data (politie urgent, news, wanted and missing persons,
the Kamer agenda, Debat Direct live) and for anything about people, whatever its cache time; 24 hours for searches
and listings; 30 days for statistics, documents, rulings and metadata. A 4xx (e.g. an unknown ECLI) never falls back.
The CLI prints the stale lines on stderr.

**Cutoff.** Per source (and per extra host inside a source: PDOK and the Politie open data server, the Tweede Kamer
full-text search and Debat Direct), 5 failed calls within 60 s stop calls to it for 30 s: those answer stale data
or fail at once instead of waiting for timeouts. Then one call tests the source again. A tool call ends after 60 s
(180 s for tools that query CBS or Politie observation tables and the data.overheid.nl CSV/Socrata tools); a call
that runs out of time answers stale data when it has some. A cancelled call (MCP cancellation, an HTTP client that
goes away) stops its upstream requests. CLI runs have no deadline: Ctrl-C stops them.

## Development

```sh
bun install
bun run dev -- cbs search-tables bevolking   # CLI from source
bun run dev:mcp                              # stdio server from source
bun run inspect                              # MCP Inspector
bun run typecheck && bun test                # offline tests
bun run test:live [source]                   # live API smoke tests
bun run build                                # dist/dutch-data.js (committed) + smoke tests on node and bun
```

[AGENTS.md](AGENTS.md) has the architecture and coding standards; [docs/adding-a-source.md](docs/adding-a-source.md)
the checklist for a new source.

Every change users notice comes with a changeset: run `bun run changeset`, pick patch, minor or major and write
one line for the changelog. CI fails a pull request that touches `src/`, `dist/`, `skills/`, the plugin manifests or
the `Dockerfile` without one (`bun run changeset --empty` when nothing changes for users). Releases are automatic:
merging changesets into `main` opens a "version packages" PR, and merging that PR publishes to npm, creates the
GitHub release with the skill zips and pushes the GHCR image. See [CHANGELOG.md](CHANGELOG.md) and
[docs/releasing.md](docs/releasing.md).

## Contributing

Bugs, changes to existing tools and skills, and new data sources start as an issue: read [SCOPE.md](SCOPE.md) and
[CONTRIBUTING.md](CONTRIBUTING.md) first. Report security problems privately, see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). Data comes from the respective publishers under their own terms (mostly CC0 / CC BY 4.0); cite
them.
