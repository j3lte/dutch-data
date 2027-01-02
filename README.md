<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/j3lte/dutch-data/main/docs/assets/banner-dark.svg">
    <img src="https://raw.githubusercontent.com/j3lte/dutch-data/main/docs/assets/banner-light.svg" alt="dutch-data: Dutch public data for LLM agents" width="100%">
  </picture>
</h1>

Dutch public data for LLM agents: **CBS StatLine** statistics, **Politie** crime data, **Tweede Kamer**
(parliament), **Rechtspraak** (court rulings), **wetten** (laws in force), **Rijkswaterstaat** (water levels, road
accidents), **NDW** (road traffic now), **RDW** (vehicles, APK, parking), **PDOK** (addresses, buildings, kadastrale percelen), **Luchtmeetnet** (air quality), **KNMI** (weather history per station), **TenderNed** (public tenders), **Officiële bekendmakingen** (Gemeenteblad, Staatscourant, permits), **Raadsinformatie** (council documents, moties, votes), **Algoritmeregister** (government algorithms), **Rijksfinanciën** (rijksbegroting, subsidies), **Woo documents** (published government documents), **DUO** (schools, exam results, students), **RIVM** (health per neighbourhood, vaccination, causes of death), **Kiesraad** (election results), **Rijksmonumenten** (national monuments), **Register van Overheidsorganisaties** (government bodies, mergers), **CBG registered medicines** (substances, excipients, leaflets), **Omgevingswet** (building and planning rules per address), **Kadaster** (history of an address, building or street), **BRO (ondergrond)** (soil type, groundwater, height of the ground, a building or a tree, drillings, CPTs) and **data.overheid.nl** (every other government dataset and API), as MCP
tools, a CLI and Claude skills.

[![ci](https://github.com/j3lte/dutch-data/actions/workflows/ci.yml/badge.svg)](https://github.com/j3lte/dutch-data/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@j3lte/dutch-data)](https://www.npmjs.com/package/@j3lte/dutch-data)
[![license](https://img.shields.io/badge/license-MIT-blue)](https://github.com/j3lte/dutch-data/blob/main/LICENSE)

One codebase, three ways to use it:

1. **Claude Code plugin**: skills plus a bundled MCP server.
2. **npm package** `@j3lte/dutch-data`: a CLI and stdio MCP server for any MCP client (Claude Desktop, Cursor,
   Gemini CLI, Codex, …).
3. **Self-hosted HTTP MCP server**: a Docker image for web clients (claude.ai, ChatGPT, the xAI API) that only speak
   remote MCP.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/j3lte/dutch-data/main/docs/assets/overview-dark.svg">
    <img src="https://raw.githubusercontent.com/j3lte/dutch-data/main/docs/assets/overview-light.svg" alt="Claude Code, other MCP clients, web clients and the CLI reach the same tools; every call goes through the cache to the official APIs of the Dutch public sources" width="100%">
  </picture>
</p>

Tool results are encoded as [TOON](https://toonformat.dev) by default: statistical tables cost far fewer tokens
than JSON. Set `OUTPUT_FORMAT=json`, or start the server with `--json`, for JSON (see [Output format](#output-format)).

## Disclaimer

dutch-data tries to give you exactly the data that the source publishes. It cannot guarantee that an answer is
complete, correct or up to date: a source can be wrong or late, an API can change, this tool can have bugs, and an AI
model can misread a result.

- **Always cite the source** with the answer: the table id, ECLI, document id or link that the tool returns.
- **Check the source yourself** before you publish an answer or base a decision on it.

This is an independent project, not made or endorsed by the bodies that publish the data.

## Quick start

### Claude Code

```
/plugin marketplace add j3lte/dutch-data
/plugin install dutch-data@dutch-data
```

The plugin starts the server with `bun`; install [Bun](https://bun.sh) ≥ 1.2. It asks for the output format,
whether to expose the raw tools, which sources to load and for [API keys](#api-keys).

### Other MCP clients (stdio)

```sh
bunx --bun @j3lte/dutch-data mcp     # recommended (note: --bun before the package name)
npx -y @j3lte/dutch-data mcp         # Node ≥ 24
```

Per-client config snippets: [docs/clients.md](https://github.com/j3lte/dutch-data/blob/main/docs/clients.md).

### Self-hosted (HTTP)

```sh
cd deploy && cp .env.example .env    # set AUTH_TOKEN, ALLOWED_ORIGINS
docker compose up -d                 # http://localhost:3000/mcp
```

- Set `AUTH_TOKEN` on any server that others can reach.
- [docs/self-hosting.md](https://github.com/j3lte/dutch-data/blob/main/docs/self-hosting.md) covers TLS, auth options, origins, rate limits and sessions (older,
  2025-era MCP clients get one in memory).

### CLI

```sh
bunx --bun @j3lte/dutch-data sources
bunx --bun @j3lte/dutch-data map list
bunx --bun @j3lte/dutch-data map get gemeente --year 2025 --download gemeenten.geojson
bunx --bun @j3lte/dutch-data cbs search-tables werkloosheid gemeente
bunx --bun @j3lte/dutch-data cbs population Utrecht,Amersfoort --period 2015..2025
bunx --bun @j3lte/dutch-data <source> <command> --help
```

Every MCP tool is a CLI command: `dutch-data <source> <tool name without prefix>`.

- Output is pretty JSON.
- `--json` prints NDJSON, `--toon` prints TOON.
- A tool with its own format (`politie_geojson`) prints JSON even with `--toon`.

To get a table as a CSV file, send the rows through [jq](https://jqlang.org):

```sh
bunx --bun @j3lte/dutch-data cbs query 03759ned --level gemeente --period 1988..2025 --measures M000352 --max-rows 100000 \
  | jq -r '.rijen | (.[0] | keys_unsorted) as $k | $k, (.[] | [.[$k[]]]) | @csv' > inwoners.csv
```

Some commands exist only in the CLI (the page of the source lists them under "CLI only commands"). Most are for feeds
too big for an MCP tool call. Those stream the feed, cache the rows, and are meant to be written to a file:

```sh
bunx --bun @j3lte/dutch-data ndw roadworks-planned --van 2027-01-09 --tot 2027-01-11 --weg A2 > werk.json
bunx --bun @j3lte/dutch-data ndw travel-times --bij Utrecht --json > reistijden.ndjson
```

## Requirements

Bun ≥ 1.2 **or** Node ≥ 24.

- Bun is recommended (faster start), preferably the latest.
- CI tests the bundle on Bun 1.2.0 and on the latest Bun.
- On Node, the current LTS (Node 26) is preferred.

## Sources

Each source has a page with its tools, their parameters, the CLI commands, example questions and known limits.

<!-- sources:start -->

| Source | What it has | Tools | API key |
|---|---|---|---|
| <a id="cbs-statline-cbs"></a>[CBS StatLine](https://github.com/j3lte/dutch-data/blob/main/docs/sources/cbs.md) (`cbs`) | Statistics Netherlands: any StatLine table, demographics, regions, neighbourhoods. | 13 | no |
| <a id="politie-open-data-politie"></a>[Politie open data](https://github.com/j3lte/dutch-data/blob/main/docs/sources/politie.md) (`politie`) | Registered crime, overlast, response times per region; wanted/missing persons, police news, wijkagenten. | 25 | no |
| <a id="tweede-kamer-open-data-tk"></a>[Tweede Kamer open data](https://github.com/j3lte/dutch-data/blob/main/docs/sources/tk.md) (`tk`) | Dutch House of Representatives: members, parties, votes, motions, documents, debates, agenda. | 32 | no |
| <a id="open-data-van-de-rechtspraak-rechtspraak"></a>[Open Data van de Rechtspraak](https://github.com/j3lte/dutch-data/blob/main/docs/sources/rechtspraak.md) (`rechtspraak`) | Published Dutch court rulings: search, counts, full text, appeal chains, judges. | 9 | no |
| <a id="basiswettenbestand-wettenoverheidnl-wetten"></a>[Basiswettenbestand (wetten.overheid.nl)](https://github.com/j3lte/dutch-data/blob/main/docs/sources/wetten.md) (`wetten`) | Dutch national laws and regulations (BWB): find a law, read its artikelen as in force on a date. | 3 | no |
| <a id="rijkswaterstaat-rws"></a>[Rijkswaterstaat](https://github.com/j3lte/dutch-data/blob/main/docs/sources/rws.md) (`rws`) | Rijkswaterstaat: water levels, discharges and forecasts; road accidents (BRON); roads, assets, waterways and closures. | 10 | no |
| <a id="ndw-nationaal-dataportaal-wegverkeer-ndw"></a>[NDW (Nationaal Dataportaal Wegverkeer)](https://github.com/j3lte/dutch-data/blob/main/docs/sources/ndw.md) (`ndw`) | NDW: traffic jams, accidents and roadworks on Dutch roads now; bridge openings; matrix signs; EV charging points. | 5 | no |
| <a id="rdw-rdw"></a>[RDW](https://github.com/j3lte/dutch-data/blob/main/docs/sources/rdw.md) (`rdw`) | RDW: vehicles by kenteken, fleet counts, APK history and recalls, parking. | 5 | optional |
| <a id="pdok-kadaster-bag-addresses-and-buildings-kadastrale-percelen-pdok"></a>[PDOK (Kadaster: BAG addresses and buildings, kadastrale percelen)](https://github.com/j3lte/dutch-data/blob/main/docs/sources/pdok.md) (`pdok`) | PDOK: addresses and buildings (BAG: bouwjaar, oppervlakte), kadastrale percelen, which gemeente/wijk/buurt a point lies in. | 4 | no |
| <a id="luchtmeetnet-lucht"></a>[Luchtmeetnet](https://github.com/j3lte/dutch-data/blob/main/docs/sources/lucht.md) (`lucht`) | Luchtmeetnet: air quality now (NO2, PM10, PM2.5, O3, LKI), hourly series and forecast per station or place. | 4 | no |
| <a id="knmi-klimatologie-daggegevens-uurgegevens-neerslagstations-knmi"></a>[KNMI (klimatologie: daggegevens, uurgegevens, neerslagstations)](https://github.com/j3lte/dutch-data/blob/main/docs/sources/knmi.md) (`knmi`) | KNMI weather history: daily and hourly temperature, rain, sun, wind, pressure and more per weather station, daily rain of ~310 rain gauges, nearest station to a place. | 5 | no |
| <a id="tenderned-public-tenders-tenderned"></a>[TenderNed (public tenders)](https://github.com/j3lte/dutch-data/blob/main/docs/sources/tenderned.md) (`tenderned`) | TenderNed public tenders (aanbestedingen): search and count publications by buyer, CPV, type, procedure and period, one publication with documents and winners, buyer ids. | 4 | no |
| <a id="officiële-bekendmakingen-koop-bekendmakingen"></a>[Officiële bekendmakingen (KOOP)](https://github.com/j3lte/dutch-data/blob/main/docs/sources/bekendmakingen.md) (`bekendmakingen`) | Officiële bekendmakingen: permits, besluiten and regelingen in the seven bladen (Gemeenteblad, Provinciaal blad, Waterschapsblad, Staatscourant, Staatsblad, …), by place, organisatie and rubriek. | 2 | no |
| <a id="raadsinformatie-openbesluitvorming-raad"></a>[Raadsinformatie (OpenBesluitvorming)](https://github.com/j3lte/dutch-data/blob/main/docs/sources/raad.md) (`raad`) | Council documents of gemeenten, provincies and waterschappen: agendas, raadsvoorstellen, moties, minutes and transcripts, and which councils take part and how current they are. | 3 | no |
| <a id="algoritmeregister-government-algorithms-algoritmes"></a>[Algoritmeregister (government algorithms)](https://github.com/j3lte/dutch-data/blob/main/docs/sources/algoritmes.md) (`algoritmes`) | Algoritmeregister: algorithms and AI systems registered by Dutch government bodies, by organisation, type, ministry, policy area, impact assessment and supplier; one record with purpose, legal basis, risks and oversight. | 2 | no |
| <a id="rijksfinanciën-rijksbegroting-and-subsidies-rijksfin"></a>[Rijksfinanciën (rijksbegroting and subsidies)](https://github.com/j3lte/dutch-data/blob/main/docs/sources/rijksfin.md) (`rijksfin`) | Rijksbegroting per hoofdstuk and artikel (ontwerpbegroting vs jaarverslag, x € 1 000) and financiële instrumenten: who received how much (subsidies, bijdragen, leningen) per ontvanger, regeling, hoofdstuk, artikel. | 2 | no |
| <a id="woo-documents-openoverheidnl-woo"></a>[Woo documents (open.overheid.nl)](https://github.com/j3lte/dutch-data/blob/main/docs/sources/woo.md) (`woo`) | Documents government bodies published under the Wet open overheid: Woo decisions, reports, advice, covenants and letters, with their text. | 2 | no |
| <a id="duo-onderwijsdata-education-duo"></a>[DUO Onderwijsdata (education)](https://github.com/j3lte/dutch-data/blob/main/docs/sources/duo.md) (`duo`) | Dutch schools with addresses, pupil numbers, school advice and final tests, exam pass rates, mbo/hbo/wo students and graduates, and every DUO open education table. | 5 | no |
| <a id="rivm-statline-rivm"></a>[RIVM StatLine](https://github.com/j3lte/dutch-data/blob/main/docs/sources/rivm.md) (`rivm`) | RIVM health figures: health and lifestyle per neighbourhood, vaccination uptake, deaths and life expectancy, care costs. | 4 | no |
| <a id="kiesraad-election-results-kiesraad"></a>[Kiesraad (election results)](https://github.com/j3lte/dutch-data/blob/main/docs/sources/kiesraad.md) (`kiesraad`) | Dutch election and referendum results since 1918 per gemeente, provincie and waterschap, candidate votes, and votes per polling station. | 5 | no |
| <a id="rijksdienst-voor-het-cultureel-erfgoed-monuments-rce"></a>[Rijksdienst voor het Cultureel Erfgoed (monuments)](https://github.com/j3lte/dutch-data/blob/main/docs/sources/rce.md) (`rce`) | Rijksmonumenten (Dutch national monuments): what is listed at an address or number, search by place, function or architect, and counts. | 3 | no |
| <a id="register-van-overheidsorganisaties-roo"></a>[Register van Overheidsorganisaties](https://github.com/j3lte/dutch-data/blob/main/docs/sources/roo.md) (`roo`) | Dutch government organisations: names, codes (KvK, OIN), addresses, contact, Woo index, and mergers or renames. | 3 | no |
| <a id="cbg-registered-medicines-cbg"></a>[CBG (registered medicines)](https://github.com/j3lte/dutch-data/blob/main/docs/sources/cbg.md) (`cbg`) | Medicines registered in the Netherlands: substances, excipients, holder, prescription status, leaflet and SmPC links. | 2 | no |
| <a id="omgevingswet-dso-and-ruimtelijke-plannen-dso"></a>[Omgevingswet (DSO) and Ruimtelijke plannen](https://github.com/j3lte/dutch-data/blob/main/docs/sources/dso.md) (`dso`) | Building and planning rules at an address: omgevingsplan, verordeningen, drafts ter inzage and old bestemmingsplannen. | 4 | required |
| <a id="kadaster-bag-history-kadaster"></a>[Kadaster (BAG history)](https://github.com/j3lte/dutch-data/blob/main/docs/sources/kadaster.md) (`kadaster`) | History of addresses, buildings and streets in the BAG: earlier area, use, status and names, splits, demolitions. | 1 | required |
| <a id="bro-ondergrond-bodem"></a>[BRO (ondergrond)](https://github.com/j3lte/dutch-data/blob/main/docs/sources/bodem.md) (`bodem`) | BRO subsurface: soil map, groundwater depth and the height of the ground, a building or a tree at a point, CPTs (sonderingen) with cone resistance, friction and, where measured, electrical conductivity over depth, drillings with layers, groundwater levels, electrical resistance of the ground along wells, TNO's 3D model GeoTOP, hydraulic conductivity per layer (REGIS II), and download links of the AHN point cloud. | 9 | no |
| <a id="dataoverheidnl-overheid"></a>[data.overheid.nl](https://github.com/j3lte/dutch-data/blob/main/docs/sources/overheid.md) (`overheid`) | Which government source/API answers a data need; query Socrata/ArcGIS/OGC/WFS/CSV datasets. | 8 | no |
| <a id="boundary-maps-dutch_data_map"></a>[Boundary maps](https://github.com/j3lte/dutch-data/blob/main/docs/sources/map.md) (`dutch_data_map`) | Boundary map of the Netherlands (kaart, grenzen) as GeoJSON or TopoJSON: returns a direct download URL, never the file. | 1 | no |

<!-- sources:end -->

To see what this server offers, call the `dutch_data_sources` tool (or run `dutch-data sources`): it lists each
source with its tools, whether it is enabled and which API keys are missing, and with details also the licence and the
cache state. For a question about data, go straight to the source's own tool.

## Configuration

All settings are environment variables. Invalid values stop the server with a message naming the variable.

| Variable | Default | |
|---|---|---|
| `OUTPUT_FORMAT` | `toon` | Tool result encoding: `toon` or `json` |
| `SOURCES` | all | Comma-separated sources to load (`cbs,politie,tk,rechtspraak,wetten,rws,ndw,rdw,pdok,lucht,knmi,tenderned,bekendmakingen,raad,algoritmes,rijksfin,woo,duo,rivm,kiesraad,rce,roo,cbg,dso,kadaster,bodem,overheid`): fewer sources, fewer tool tokens |
| `RAW_TOOLS` | `true` | Register the raw passthrough tools (`cbs_raw`, `tk_raw`, …) for queries the other tools don't cover |
| `CACHE_DIR` | `$DUTCH_DATA_CACHE_DIR` → `$XDG_CACHE_HOME/dutch-data` → `~/.cache/dutch-data` | One SQLite file per source |
| `CACHE_DISABLED` | `false` | Fetch everything live |
| `CACHE_MAX_MB` | unset | Size budget in MB of every source's cache file, overriding the per-source defaults (cbs, tk, rechtspraak, knmi, kiesraad 100; politie 25; rws, overheid, ndw, rdw, pdok, wetten, bekendmakingen, raad, rijksfin, woo, duo, rivm, roo, bodem 50; lucht, algoritmes 20; tenderned, rce, cbg 30; dso 200; kadaster 10). A positive whole number |
| `RDW_APP_TOKEN` (or `DUTCH_DATA_RDW_APP_TOKEN`) | unset | Optional Socrata app token, higher rate limit for the `rdw_*` tools only (see [API keys](#api-keys)) |
| `DSO_API_KEY` (or `DUTCH_DATA_DSO_API_KEY`) | unset | Key for the `dso_*` tools on documents of the Omgevingswet (see [API keys](#api-keys)) |
| `DSO_PLANNEN_API_KEY` (or `DUTCH_DATA_DSO_PLANNEN_API_KEY`) | unset | Key for the `dso_*` tools on old bestemmingsplannen (see [API keys](#api-keys)) |
| `KADASTER_BAG_API_KEY` (or `DUTCH_DATA_KADASTER_BAG_API_KEY`) | unset | Key for `kadaster_history`, the history of addresses and buildings (see [API keys](#api-keys)) |
| `KEYS_FROM_PROXY` | unset | Comma-separated key variables that a proxy adds to the requests; their tools work without the variable (see [API keys](#api-keys)) |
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
| `PUBLIC_URL` | unset | HTTP mode: the `https` address users reach the server at. Set it to allow [temporary download links](https://github.com/j3lte/dutch-data/blob/main/docs/self-hosting.md#download-links) for documents too large for an answer |

### Output format

`dutch-data mcp` and `dutch-data serve` take `--toon` or `--json` to set the result encoding for that process.

Precedence, highest first:

1. A tool's own format (`politie_geojson` is always JSON).
2. The flag.
3. `OUTPUT_FORMAT`.
4. TOON.

- Without a flag nothing changes, so the plugin's output format setting keeps working.
- Both flags at once, or an unknown argument, is a usage error (exit code 2).

### Errors

Tool failures come back as `isError: true` results with a message the model can act on:

- bad input, with a hint
- an upstream error, with its HTTP status
- a source that is cut off
- a call past its deadline

A parameter that fails the input schema (wrong type, out of range) is reported by field name:

- Protocol 2025-11-25 and later: an `isError` result naming the field.
- Older protocols: a JSON-RPC `-32602` error naming the field.

## API keys

Two sources need a key, and all their keys are free. `dso` has two: one for the Omgevingswet API and one for the
Ruimtelijke plannen API. `kadaster` has one, for the history in the BAG.
Every other source works without one. The table lists the keys that the tools can use.

<!-- keys:start -->

| Variable | Unlocks | Required by | Request it |
|---|---|---|---|
| `RDW_APP_TOKEN` | a higher request limit for the rdw tools | optional | <https://dev.socrata.com/docs/app-tokens.html> |
| `DSO_API_KEY` | the documents of the Omgevingswet: omgevingsplan, verordeningen, drafts and their articles at a place | `dso_documents` (one of `DSO_API_KEY`, `DSO_PLANNEN_API_KEY`), `dso_rules`, `dso_text` (one of `DSO_API_KEY`, `DSO_PLANNEN_API_KEY`) | <https://developer.omgevingswet.overheid.nl/formulieren/api-key-aanvragen-0/> |
| `DSO_PLANNEN_API_KEY` | the old plans (bestemmingsplannen): bestemming, building heights and their rules at a place | `dso_documents` (one of `DSO_API_KEY`, `DSO_PLANNEN_API_KEY`), `dso_zoning`, `dso_text` (one of `DSO_API_KEY`, `DSO_PLANNEN_API_KEY`) | <https://developer.omgevingswet.overheid.nl/formulieren/api-key-aanvragen-0/> |
| `KADASTER_BAG_API_KEY` | the history of addresses, buildings and streets in the BAG: every state a building or address has had, and since when | `kadaster_history` | <https://formulieren.kadaster.nl/aanvraag_bag_api_individuele_bevragingen_productie> |

<!-- keys:end -->

The KNMI Data Platform, KVK, DNB and developer.overheid.nl APIs need a key and are not supported yet.
`overheid_route` and `overheid_sources` name them and point to keyless alternatives where there is one.

A tool that needs a key is hidden until the key is set. `dutch_data_sources` (or `dutch-data sources`) lists such a
key under `keysNotSet`, with what it unlocks and where to request it. It never shows a key.

- A key goes in the variable from the table. `DUTCH_DATA_<NAME>` works too and wins when both are set.
- A key is only sent to the hosts of its own source, over HTTPS.
- Don't paste a key into a chat.

### Where to set a key

**CLI**: set the variable in the environment, or put `NAME=value` lines in a file and pass it with `--env-file`:

```sh
bunx --bun @j3lte/dutch-data --env-file ~/dutch-data.env rdw <command>
```

- `--env-file` can be repeated, and a later file wins. A variable already set in the environment wins over every
  file. In both rules, `<NAME>` and `DUTCH_DATA_<NAME>` of a key count as one variable. An empty value
  counts as not set.
- Bun loads a `.env` from the current directory by itself; that counts as the environment.
- Node handles `--env-file` itself too: a missing file gives Node's own message (exit code 9).
- A line may start with `export `. Lines that start with `#` are comments. Quotes around a value are removed.
- There is no flag that takes a key itself: it would end up in your shell history and in the process list.

**Claude Code plugin**: the plugin's options have a field per key. To change one later, run `/plugin`, select the
plugin on the Installed tab and choose *Configure options*. Claude Code
[stores it apart from `settings.json`](https://code.claude.com/docs/en/settings-reference#pluginconfigs): in the macOS
Keychain, or in `~/.claude/.credentials.json`.

**Other MCP clients**: add it to the `env` block of the server in the client's configuration, then restart the client.

```json
{
  "mcpServers": {
    "dutch-data": {
      "command": "bunx",
      "args": ["--bun", "@j3lte/dutch-data", "mcp"],
      "env": { "RDW_APP_TOKEN": "<your app token>" }
    }
  }
}
```

**Docker**: use `environment` or `env_file` in Compose (`deploy/docker-compose.yml` reads `deploy/.env`), or
`docker run -e RDW_APP_TOKEN …`, which passes the value from your shell.

**claude.ai and ChatGPT connectors**: a connector only connects to a URL. The owner of the self-hosted server sets the
key in the server's environment, and everybody who can reach the server uses it (see
[self-hosting](https://github.com/j3lte/dutch-data/blob/main/docs/self-hosting.md#upstream-api-keys)).

**Claude Code cloud sessions**: see [docs/clients.md](https://github.com/j3lte/dutch-data/blob/main/docs/clients.md#claude-code-cloud-sessions).

## Cache

Responses that rarely change (catalogs, table metadata, code lists, rulings) are cached on disk, one SQLite file per
source (`<CACHE_DIR>/<source>.db`). The cache is bounded in size, compressed and pruned automatically.

```sh
dutch-data cache stats
dutch-data cache clear cbs      # one source
dutch-data cache clear          # everything
dutch-data cache query cbs "select key, bytes, raw_bytes from entries limit 5"   # ad-hoc SQL, table `entries`
```

When a source is down:

- A failed call (network error, timeout, 5xx, 429; never a 4xx) answers from the newest stored copy if it is recent
  enough, with a `stale:` note.
- After 5 failed calls within 60 s, the source is cut off for 30 s.
- A tool call ends after 60 s (180 s for tools that query CBS or Politie observation tables, and the
  data.overheid.nl CSV/Socrata tools).

Sizes, lifetimes, the wetten index, stale limits and the format-version warning: [docs/cache.md](https://github.com/j3lte/dutch-data/blob/main/docs/cache.md).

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

[AGENTS.md](https://github.com/j3lte/dutch-data/blob/main/AGENTS.md) has the architecture and coding standards; [docs/adding-a-source.md](https://github.com/j3lte/dutch-data/blob/main/docs/adding-a-source.md)
the checklist for a new source.

Every change users notice comes with a changeset:

- Run `bun run changeset`, pick patch, minor or major and write one line for the changelog.
- CI fails a pull request that touches `src/`, `dist/`, `skills/`, the plugin manifests or the `Dockerfile` without
  one. Use `bun run changeset --empty` when nothing changes for users.

Releases are automatic:

- Merging changesets into `main` opens a "version packages" PR.
- Merging that PR publishes to npm, creates the GitHub release with the skill zips and pushes the GHCR image.

See [CHANGELOG.md](https://github.com/j3lte/dutch-data/blob/main/CHANGELOG.md) and [docs/releasing.md](https://github.com/j3lte/dutch-data/blob/main/docs/releasing.md).

## Contributing

Bugs, changes to existing tools and skills, and new data sources start as an issue: read [SCOPE.md](https://github.com/j3lte/dutch-data/blob/main/SCOPE.md) and
[CONTRIBUTING.md](https://github.com/j3lte/dutch-data/blob/main/CONTRIBUTING.md) first. Report security problems privately, see [SECURITY.md](https://github.com/j3lte/dutch-data/blob/main/SECURITY.md).

## License

[MIT](https://github.com/j3lte/dutch-data/blob/main/LICENSE). Data comes from the respective publishers under their own terms (mostly CC0 / CC BY 4.0); cite
them. For GeoTOP (`bodem_geotop`) and REGIS II (`bodem_regis`) there are [two statements about their use](https://github.com/j3lte/dutch-data/blob/main/docs/sources/bodem.md#terms-of-geotop). See the [Disclaimer](#disclaimer).
