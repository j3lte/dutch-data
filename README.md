<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/j3lte/dutch-data/main/docs/assets/banner-dark.svg">
    <img src="https://raw.githubusercontent.com/j3lte/dutch-data/main/docs/assets/banner-light.svg" alt="dutch-data: Dutch public data for LLM agents" width="100%">
  </picture>
</h1>

Dutch public data for LLM agents: **CBS StatLine** statistics, **Politie** crime data, **Tweede Kamer**
(parliament), **Rechtspraak** (court rulings), **wetten** (laws in force), **Rijkswaterstaat** (water levels, road
accidents), **NDW** (road traffic now), **RDW** (vehicles, APK, parking), **PDOK** (addresses, buildings, kadastrale percelen), **Luchtmeetnet** (air quality), **KNMI** (weather history per station), **TenderNed** (public tenders), **Officiële bekendmakingen** (Gemeenteblad, Staatscourant, permits), **Raadsinformatie** (council documents, moties, votes), **Algoritmeregister** (government algorithms), **Rijksfinanciën** (rijksbegroting, subsidies), **Woo documents** (published government documents), **DUO** (schools, exam results, students), **RIVM** (health per neighbourhood, vaccination, causes of death), **Kiesraad** (election results), **Rijksmonumenten** (national monuments), **Register van Overheidsorganisaties** (government bodies, mergers), **CBG registered medicines** (substances, excipients, leaflets), **Omgevingswet** (building and planning rules per address) and **data.overheid.nl** (every other government dataset and API), as MCP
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
whether to expose the raw tools, which sources to load and for optional [API keys](#api-keys).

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

- Set `AUTH_TOKEN` on any server that others can reach.
- [docs/self-hosting.md](docs/self-hosting.md) covers TLS, auth options, origins, rate limits and sessions (older,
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

A few commands exist only in the CLI, for feeds too big for an MCP tool call (listed per source below as "CLI
only"). They stream the feed, cache the rows, and are meant to be written to a file:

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

NDW: traffic jams, accidents and roadworks on Dutch roads now; bridge openings; matrix signs; EV charging points. https://opendata.ndw.nu

| Tool | What it does |
|---|---|
| `ndw_traffic_now` | Traffic jams, accidents and roadworks now |
| `ndw_bridge_openings` | Bridge openings now and planned |
| `ndw_matrix_signs` | Matrix signs above the lanes now |
| `ndw_charging` | EV charging points now |
| `ndw_raw` | Raw NDW DATEX II situations |

CLI only (not MCP tools):

- `dutch-data ndw roadworks-planned`: Planned roadworks and events, from the 157 MB planning feed
- `dutch-data ndw travel-times`: Travel times and delays per road segment now, from the 56 MB measurement feed

### RDW (`rdw`)

RDW: vehicles by kenteken, fleet counts, APK history and recalls, parking. https://opendata.rdw.nl  
Optional key: `RDW_APP_TOKEN`

| Tool | What it does |
|---|---|
| `rdw_vehicle` | Vehicle by kenteken (RDW) |
| `rdw_apk` | APK history and recalls by kenteken (RDW) |
| `rdw_fleet_count` | Vehicle counts (RDW) |
| `rdw_parking` | Paid and permit parking zones, garages, P+R (RDW) |
| `rdw_parking_now` | Free parking spaces now (RDW) |

### PDOK (Kadaster: BAG addresses and buildings, kadastrale percelen) (`pdok`)

PDOK: addresses and buildings (BAG: bouwjaar, oppervlakte), kadastrale percelen, which gemeente/wijk/buurt a point lies in. https://www.pdok.nl

| Tool | What it does |
|---|---|
| `pdok_address` | Building facts for one address (BAG) |
| `pdok_locate` | Which gemeente, wijk and buurt a point or address lies in |
| `pdok_parcel` | Kadastrale percelen at an address, point or aanduiding |
| `pdok_features` | Buildings, objects and parcels in a small area (BAG, kadaster) |

### Luchtmeetnet (`lucht`)

Luchtmeetnet: air quality now (NO2, PM10, PM2.5, O3, LKI), hourly series and forecast per station or place. https://www.luchtmeetnet.nl

| Tool | What it does |
|---|---|
| `lucht_stations` | Air quality measuring stations (Luchtmeetnet) |
| `lucht_now` | Air quality now (Luchtmeetnet) |
| `lucht_series` | Air quality series at a station (Luchtmeetnet) |
| `lucht_forecast` | Modelled air quality at a place (Luchtmeetnet) |

### KNMI (klimatologie: daggegevens, uurgegevens, neerslagstations) (`knmi`)

KNMI weather history: daily and hourly temperature, rain, sun, wind, pressure and more per weather station, daily rain of ~310 rain gauges, nearest station to a place. Uses KNMI's keyless script endpoint, which KNMI has announced it will retire. https://www.knmi.nl/nederland-nu/klimatologie

| Tool | What it does |
|---|---|
| `knmi_stations` | KNMI weather stations |
| `knmi_daily` | KNMI daily weather values |
| `knmi_hourly` | KNMI hourly weather values |
| `knmi_summary` | KNMI weather summaries per month, year or season |
| `knmi_rain` | KNMI rain gauges |

### TenderNed (public tenders) (`tenderned`)

TenderNed public tenders (aanbestedingen): search and count publications by buyer, CPV, type, procedure and period, one publication with documents and winners, buyer ids. Uses TenderNed's undocumented JSON API (experimental). https://www.tenderned.nl

| Tool | What it does |
|---|---|
| `tenderned_search` | Search TenderNed tenders |
| `tenderned_tender` | TenderNed publication in full |
| `tenderned_count` | Count TenderNed publications |
| `tenderned_buyers` | Find a TenderNed buyer |

### Officiële bekendmakingen (KOOP) (`bekendmakingen`)

Officiële bekendmakingen: permits, besluiten and regelingen in the seven bladen (Gemeenteblad, Provinciaal blad, Waterschapsblad, Staatscourant, Staatsblad, …), by place, organisatie and rubriek. https://www.officielebekendmakingen.nl

| Tool | What it does |
|---|---|
| `bekendmakingen_search` | Search officiële bekendmakingen |
| `bekendmakingen_text` | Read a publication's text |

### Raadsinformatie (OpenBesluitvorming) (`raad`)

Council documents of gemeenten, provincies and waterschappen: agendas, raadsvoorstellen, moties, minutes and transcripts, and which councils take part and how current they are. https://openbesluitvorming.nl

| Tool | What it does |
|---|---|
| `raad_search` | Search council documents |
| `raad_document` | Read a council document, motion or meeting |
| `raad_sources` | Councils in OpenBesluitvorming |

### Algoritmeregister (government algorithms) (`algoritmes`)

Algoritmeregister: algorithms and AI systems registered by Dutch government bodies, by organisation, type, ministry, policy area, impact assessment and supplier; one record with purpose, legal basis, risks and oversight. https://algoritmes.overheid.nl

| Tool | What it does |
|---|---|
| `algoritmes_search` | Search the Algoritmeregister |
| `algoritmes_detail` | Algoritmeregister record |

### Rijksfinanciën (rijksbegroting and subsidies) (`rijksfin`)

Rijksbegroting per hoofdstuk and artikel (ontwerpbegroting vs jaarverslag, x € 1 000) and financiële instrumenten: who received how much (subsidies, bijdragen, leningen) per ontvanger, regeling, hoofdstuk, artikel. https://www.rijksfinancien.nl

| Tool | What it does |
|---|---|
| `rijksfin_budget` | Rijksbegroting per hoofdstuk and artikel |
| `rijksfin_instruments` | Rijksfinanciën: who received what |

### Woo documents (open.overheid.nl) (`woo`)

Documents government bodies published under the Wet open overheid: Woo decisions, reports, advice, covenants and letters, with their text. https://open.overheid.nl

| Tool | What it does |
|---|---|
| `woo_search` | Search published government documents (Woo) |
| `woo_document` | Read a published government document |

### DUO Onderwijsdata (education) (`duo`)

Dutch schools with addresses, pupil numbers, school advice and final tests, exam pass rates, mbo/hbo/wo students and graduates, and every DUO open education table. https://onderwijsdata.duo.nl

| Tool | What it does |
|---|---|
| `duo_schools` | Find Dutch schools |
| `duo_school` | Figures of one school |
| `duo_exams` | School exam pass rates |
| `duo_students` | mbo, hbo and university students |
| `duo_query` | Query any DUO education table |

### RIVM StatLine (`rivm`)

RIVM health figures: health and lifestyle per neighbourhood, vaccination uptake, deaths and life expectancy, care costs. https://statline.rivm.nl

| Tool | What it does |
|---|---|
| `rivm_health` | RIVM health per neighbourhood |
| `rivm_vaccination` | Vaccination uptake |
| `rivm_mortality` | Deaths by cause, life expectancy |
| `rivm_care_costs` | Care costs per neighbourhood |

### Kiesraad (election results) (`kiesraad`)

Dutch election and referendum results since 1918 per gemeente, provincie and waterschap, candidate votes, and votes per polling station. https://www.verkiezingsuitslagen.nl

| Tool | What it does |
|---|---|
| `kiesraad_elections` | List Dutch elections |
| `kiesraad_results` | Election result |
| `kiesraad_trend` | Election results over the years |
| `kiesraad_municipalities` | Election result per gemeente |
| `kiesraad_polling_stations` | Votes per polling station |

### Rijksdienst voor het Cultureel Erfgoed (monuments) (`rce`)

Rijksmonumenten (Dutch national monuments): what is listed at an address or number, search by place, function or architect, and counts. https://monumentenregister.cultureelerfgoed.nl

| Tool | What it does |
|---|---|
| `rce_monument` | One national monument |
| `rce_search` | Find national monuments |
| `rce_count` | Count national monuments |

### Register van Overheidsorganisaties (`roo`)

Dutch government organisations: names, codes (KvK, OIN), addresses, contact, Woo index, and mergers or renames. https://organisaties.overheid.nl

| Tool | What it does |
|---|---|
| `roo_organisation` | Look up a government organisation |
| `roo_search` | List government organisations |
| `roo_changes` | Changes to government organisations |

### CBG (registered medicines) (`cbg`)

Medicines registered in the Netherlands: substances, excipients, holder, prescription status, leaflet and SmPC links. https://www.geneesmiddeleninformatiebank.nl/

| Tool | What it does |
|---|---|
| `cbg_search` | Search registered medicines |
| `cbg_medicine` | One registered medicine |

### Omgevingswet (DSO) and Ruimtelijke plannen (`dso`)

Building and planning rules at an address: omgevingsplan, verordeningen, drafts ter inzage and old bestemmingsplannen. https://omgevingswet.overheid.nl  
Keys for some tools: one of `DSO_API_KEY`, `DSO_PLANNEN_API_KEY` (`dso_documents`, `dso_text`); `DSO_API_KEY` (`dso_rules`); `DSO_PLANNEN_API_KEY` (`dso_zoning`)

| Tool | What it does |
|---|---|
| `dso_documents` | Which building and planning documents cover a place: omgevingsplan, verordeningen, visies, old bestemmingsplannen, and drafts ter inzage. |
| `dso_rules` | Which articles of the omgevingsplan or a verordening apply at an address point. |
| `dso_zoning` | What old bestemmingsplannen allow at a place: bestemming, bouwvlak, maximum heights and aanduidingen. |
| `dso_text` | Read an omgevingsplan, verordening or old plan: contents, one article or chapter, or a word search. |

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

`dutch_data_map` returns the URL of a boundary map for a year. It never returns the file.

- Formats: GeoJSON or TopoJSON, in WGS84 or RD.
- 36 region types: gemeenten, provincies, wijken, buurten, COROP, veiligheids-, GGD-, arbeidsmarktregio's, …
- The result names the field (`statcode`) that joins the map to CBS and police figures.
- Without `regio` it lists the types.
- The CLI can save a map: `dutch-data map get gemeente --download gemeenten.geojson`. `dutch-data map list [word]`
  lists the types.

Licensing:

- The boundaries are CBS gebiedsindelingen (postcode4: CBS postcode statistics), published on PDOK under CC BY 4.0.
- The files are made by [cartomap](https://github.com/cartomap/nl) and served from `cartomap.github.io`.
- That repository has no licence file, so the tool only links to the files and never re-hosts them.

## Configuration

All settings are environment variables. Invalid values stop the server with a message naming the variable.

| Variable | Default | |
|---|---|---|
| `OUTPUT_FORMAT` | `toon` | Tool result encoding: `toon` or `json` |
| `SOURCES` | all | Comma-separated sources to load (`cbs,politie,tk,rechtspraak,wetten,rws,ndw,rdw,pdok,lucht,knmi,tenderned,bekendmakingen,raad,algoritmes,rijksfin,woo,duo,rivm,kiesraad,rce,roo,cbg,dso,overheid`): fewer sources, fewer tool tokens |
| `RAW_TOOLS` | `true` | Register the raw passthrough tools (`cbs_raw`, `tk_raw`, …) for queries the other tools don't cover |
| `CACHE_DIR` | `$DUTCH_DATA_CACHE_DIR` → `$XDG_CACHE_HOME/dutch-data` → `~/.cache/dutch-data` | One SQLite file per source |
| `CACHE_DISABLED` | `false` | Fetch everything live |
| `CACHE_MAX_MB` | unset | Size budget in MB of every source's cache file, overriding the per-source defaults (cbs, tk, rechtspraak, knmi, kiesraad 100; politie 25; rws, overheid, ndw, rdw, pdok, wetten, bekendmakingen, raad, rijksfin, woo, duo, rivm, roo 50; lucht, algoritmes 20; tenderned, rce, cbg 30; dso 200). A positive whole number |
| `RDW_APP_TOKEN` (or `DUTCH_DATA_RDW_APP_TOKEN`) | unset | Optional Socrata app token, higher rate limit for the `rdw_*` tools only (see [API keys](#api-keys)) |
| `DSO_API_KEY` (or `DUTCH_DATA_DSO_API_KEY`) | unset | Key for the `dso_*` tools on documents of the Omgevingswet (see [API keys](#api-keys)) |
| `DSO_PLANNEN_API_KEY` (or `DUTCH_DATA_DSO_PLANNEN_API_KEY`) | unset | Key for the `dso_*` tools on old bestemmingsplannen (see [API keys](#api-keys)) |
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
| `PUBLIC_URL` | unset | HTTP mode: the `https` address users reach the server at. Set it to allow [temporary download links](docs/self-hosting.md#download-links) for documents too large for an answer |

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

No source needs a key to work. The table lists the keys that the tools can use.

<!-- keys:start -->

| Variable | Unlocks | Required by | Request it |
|---|---|---|---|
| `RDW_APP_TOKEN` | a higher request limit for the rdw tools | optional | <https://dev.socrata.com/docs/app-tokens.html> |
| `DSO_API_KEY` | the documents of the Omgevingswet: omgevingsplan, verordeningen, drafts and their articles at a place | `dso_documents` (one of `DSO_API_KEY`, `DSO_PLANNEN_API_KEY`), `dso_rules`, `dso_text` (one of `DSO_API_KEY`, `DSO_PLANNEN_API_KEY`) | <https://developer.omgevingswet.overheid.nl/formulieren/api-key-aanvragen-0/> |
| `DSO_PLANNEN_API_KEY` | the old plans (bestemmingsplannen): bestemming, building heights and their rules at a place | `dso_documents` (one of `DSO_API_KEY`, `DSO_PLANNEN_API_KEY`), `dso_zoning`, `dso_text` (one of `DSO_API_KEY`, `DSO_PLANNEN_API_KEY`) | <https://developer.omgevingswet.overheid.nl/formulieren/api-key-aanvragen-0/> |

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
[self-hosting](docs/self-hosting.md#upstream-api-keys)).

**Claude Code cloud sessions**: see [docs/clients.md](docs/clients.md#claude-code-cloud-sessions).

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

Sizes, lifetimes, the wetten index, stale limits and the format-version warning: [docs/cache.md](docs/cache.md).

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

Every change users notice comes with a changeset:

- Run `bun run changeset`, pick patch, minor or major and write one line for the changelog.
- CI fails a pull request that touches `src/`, `dist/`, `skills/`, the plugin manifests or the `Dockerfile` without
  one. Use `bun run changeset --empty` when nothing changes for users.

Releases are automatic:

- Merging changesets into `main` opens a "version packages" PR.
- Merging that PR publishes to npm, creates the GitHub release with the skill zips and pushes the GHCR image.

See [CHANGELOG.md](CHANGELOG.md) and [docs/releasing.md](docs/releasing.md).

## Contributing

Bugs, changes to existing tools and skills, and new data sources start as an issue: read [SCOPE.md](SCOPE.md) and
[CONTRIBUTING.md](CONTRIBUTING.md) first. Report security problems privately, see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). Data comes from the respective publishers under their own terms (mostly CC0 / CC BY 4.0); cite
them. See the [Disclaimer](#disclaimer).
