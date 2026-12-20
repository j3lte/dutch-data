---
name: dutch-data
description: Entry point for Dutch public data — routes a question to the right source and its tools. Use whenever the user asks about the Netherlands with a factual/data angle (statistics, population, municipalities, neighbourhoods, crime, police, parliament, votes, motions, laws in progress, laws in force and their artikelen, court rulings, water levels, traffic jams, roadworks and matrix signs now, government datasets/APIs, "volgens CBS", "hoeveel …in Nederland", "welke partij stemde …", "uitspraak van de rechtbank …", "is er open data over …"), even when no source is named. Then load the source skill (cbs-data, politie-data, tweede-kamer, rechtspraak, wetten, rws, ndw, overheid-data) for the details.
---

# Dutch public data

Live access to Dutch government open data through the tools of the `dutch-data` MCP server.

**Never quote Dutch figures, votes or rulings from memory — query them, and cite the source id the tool returns**
(CBS table id, Politie table id, ECLI, Kamerstuk/document id, dataset URL).

## Data access: MCP tools first, direct API as fallback

1. **Use the tools** of the `dutch-data` MCP server. The tools are named here as the server names them (for
   example `cbs_query`); your client may show them with its own prefix in front. They resolve regions and
   periods, page, cache, and keep results small.
2. **The tools don't cover the question:** use this source's raw passthrough tool (named below), if the server
   offers it (`RAW_TOOLS` can switch it off).
3. **No tools, or a tool keeps failing** on an upstream error that other input doesn't fix: say so, then query the
   public API yourself with what you have (a web fetch tool, `curl`). "Direct API fallback" at the end of this
   skill lists endpoints and ready-to-run requests. Keep requests small (a row limit, only the fields you need,
   filters), respect the rate limits, and cite the URL you used.
4. Never answer from memory.

Connect the server:
- Claude Code: `/plugin marketplace add j3lte/dutch-data`, then `/plugin install dutch-data@dutch-data`
- Other MCP clients (Claude Desktop, Cursor, Codex, Gemini CLI, …): `bunx --bun @j3lte/dutch-data mcp`
  (or `npx -y @j3lte/dutch-data mcp`)
- claude.ai, ChatGPT and other web clients: the URL of a self-hosted server
- Setup per client: https://github.com/j3lte/dutch-data/blob/main/docs/clients.md

## Start

1. Unsure what is available? Call `dutch_data_sources`: lists every source, whether it is enabled, its tools and
   cache state.
2. Pick the source from the routing table, then load that source's skill for workflow, parameters and gotchas.

## Routing

| Question is about … | Source skill | Start with |
|---|---|---|
| Official statistics on anything: population, age, origin (herkomst), migration, births/deaths, income, labour, housing, prices, economy, health, education; per gemeente/provincie/wijk/buurt; region membership (provincie, GGD, veiligheidsregio, COROP) | `cbs-data` | `cbs_search_tables`, or a shortcut such as `cbs_population`, `cbs_neighbourhood`, `cbs_region` |
| Registered crime, aangiften, overlast, police response times, clearance rates per region; neighbourhood safety profile for an address; wanted/missing persons, police news, wijkagent, police stations | `politie-data` | `politie_crimes`, `politie_neighbourhood_profile`, `politie_wanted` |
| Tweede Kamer: members, parties (fracties), committees, votes and voting behaviour, moties/amendementen, kamerstukken and dossiers, schriftelijke vragen, debates, transcripts, words spoken per fractie, debate video (watch/clip links), agenda, toezeggingen | `tweede-kamer` | `tk_motions`, `tk_votes`, `tk_search`, `tk_members`, `tk_video` |
| Published court rulings (uitspraken, conclusies): search by court/area/date/topic, counts, full text by ECLI, appeal chains, judges and their side jobs | `rechtspraak` | `rechtspraak_search`, `rechtspraak_ruling` |
| Dutch laws and regulations in force: what an artikel says ("artikel 6:162 BW", "Awb"), find a law by name or subject, the text on a past date (peildatum), links to wetten.overheid.nl. For "wat zegt de wet over X" find the law first via `tk_fulltext_search` / `rechtspraak_search` | `wetten` | `wetten_search`, `wetten_text` |
| Water levels, discharge, water/air temperature, waves, wind per measuring location (now, over a period, forecast, tide; yearly max/min/percentiles and threshold exceedance); registered road accidents 2022-2024 (exact counts by gemeente, provincie, outcome, kind, also per 100 000 inhabitants; lists with place and circumstances); older accident years via the yearly BRON downloads; A/N roads (managers, km posts, speed limits); Rijkswaterstaat bridges, tunnels, viaducts, locks; waterway bridges, locks and berths with operating hours; waterway closures (experimental) | `rws` | `rws_water_now`, `rws_water_series`, `rws_accident_count`, `rws_road`, `rws_assets`, `rws_waterway_objects`, `rws_closures` |
| Road traffic now: traffic jams (delay, queue length), accidents and roadworks on A/N roads by road, provincie or place; matrix signs above the lanes; bridge openings now and planned; planned roadworks and travel times (CLI only) | `ndw` | `ndw_traffic_now`, `ndw_matrix_signs`, `ndw_bridge_openings`; CLI `dutch-data ndw roadworks-planned`, `travel-times` |
| Boundary map of the Netherlands as GeoJSON/TopoJSON (gemeenten, provincies, wijken, buurten, COROP, veiligheids-/GGD-/arbeidsmarktregio's; for a choropleth or map app): the file URL and the join key | (none, the tool is always available) | `dutch_data_map` |
| Anything else from government: which dataset or API answers a need (addresses/BAG, maps/PDOK, vehicles/RDW, weather/KNMI, air quality, local regulations (CVDR), education/DUO, elections, local datasets); querying Socrata/ArcGIS/OGC API/WFS/CSV datasets | `overheid-data` | `overheid_route` |

Overlaps:
- Crime: registered crime → `politie-data`; victim survey (incl. unreported crime) and suspects → `cbs-data`.
- Laws: the text of a law in force → `wetten`; its parliamentary history (wetsvoorstel, moties, debate) → `tweede-kamer`;
  how courts apply it → `rechtspraak`.
- Court case *counts* are CBS statistics (`cbs-data`); individual rulings are `rechtspraak`.
- Per-inhabitant rates: `politie-data` adds CBS population itself, `cbs_query` with perInhabitant true for a CBS count table (bijstand, bedrijfsvestigingen, …); for other sources divide by `cbs_population`.
- Totals per veiligheidsregio, GGD-regio, arbeidsmarktregio or COROP from a gemeente table: `cbs_query` with aggregateTo (counts only).

## Answering

- Cite: source name, the id the tool returned, period and region. Mention provisional figures (`voorlopig`).
- Read the fixed dimensions/filters a result reports (e.g. CBS `vast`): an unspecified dimension is usually the total.
- Cite `bron` or `url` from the result, and say how recent the data is from `gewijzigd` where a result has it.
- Compare regions with rates or shares, not absolute counts.
- `null` means unknown/secret/not applicable — never 0.
- Results come as TOON (compact tables: `rows[N]{col,…}:` followed by one line per row) or JSON; both carry the
  same data.

## Direct API fallback

Raw passthrough tools (when the server offers them) for questions the specific tools don't cover: `cbs_raw`,
`politie_raw`, `tk_raw`, `rechtspraak_raw`, `wetten_raw`, `rws_raw`, `ndw_raw`, `overheid_get` (any public URL) and `overheid_ckan`.

Without the tools, each source skill ends with ready-to-run requests. The public bases:

| Source | Base | Skill |
|---|---|---|
| CBS StatLine | `https://datasets.cbs.nl/odata/v1/CBS/` (v4), `https://opendata.cbs.nl/ODataApi/OData/` (v3) | `cbs-data` |
| Politie (on CBS) | `https://dataderden.cbs.nl/ODataApi/OData/` (tables `47…NED`), `https://api.politie.nl/` | `politie-data` |
| Tweede Kamer | `https://gegevensmagazijn.tweedekamer.nl/OData/v5/` | `tweede-kamer` |
| Rechtspraak | `https://data.rechtspraak.nl/uitspraken/` (≤ 10 requests/s) | `rechtspraak` |
| Wetten (BWB) | `https://zoekservice.overheid.nl/sru/Search?x-connection=BWB`, text on `https://repository.officiele-overheidspublicaties.nl/bwb/` | `wetten` |
| Rijkswaterstaat | `https://ddapi20-waterwebservices.rijkswaterstaat.nl/` (POST JSON), BRON WFS `https://geo.rijkswaterstaat.nl/services/ogc/gdr/verkeersongevallen_nederland/ows`, GDR `https://geo.rijkswaterstaat.nl/arcgis/rest/services/GDR`, FIS `https://www.vaarweginformatie.nl/wfswms/dataservice/1.4` | `rws` |
| NDW | `https://opendata.ndw.nu/actueel_beeld.xml.gz`, `https://opendata.ndw.nu/planningsfeed_brugopeningen.xml.gz` (gzip, DATEX II v3) | `ndw` |
| data.overheid.nl | `https://data.overheid.nl/data/api/3/action/` (CKAN) | `overheid-data` |
