---
name: overheid-data
description: Decide which Dutch government open data source or API answers a data need, and how to access it — routes to the cbs-data, politie-data, tweede-kamer, rechtspraak and wetten (laws in force) skills when they cover it, otherwise finds the dataset in the data.overheid.nl catalog (~21 000 datasets, CKAN) with endpoint, license and access restrictions, and queries it through its own API (RDW Socrata, ArcGIS, PDOK OGC API/WFS, CSV). Covers PDOK/BAG/BRK, RDW, KNMI, Rijkswaterstaat, Luchtmeetnet, officiële publicaties, Woo, TenderNed, Rijksfinanciën, DUO, Kiesraad and raadsinformatie. Use whenever the user asks where/how to get Dutch government data ("is er open data over…", "welke API heeft…", "waar vind ik gegevens over laadpalen/bomen/parkeren", "kan ik kentekens/waterstanden opvragen", "hoeveel Tesla's zijn er geregistreerd", "Woo-besluiten over…", "aanbestedingen van gemeente X", "gemeentegrenzen als GeoJSON", "zoek op data.overheid.nl"), or before writing code against an unfamiliar Dutch government source.
---

# Overheid open data: welke bron, welke API?

Discovery layer: the **data.overheid.nl** catalog (CKAN 2.8 Action API, DCAT-AP-DONL, public, no key) plus a curated
registry of the sources that matter — several of which aren't in the catalog (Tweede Kamer) or are listed there with
stale URLs (old `*.basisregistraties.overheid.nl`). Plus one query tool that speaks five dataset protocols.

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

## Tools

Catalog searches are cached 1 h; datasets, the overview and service metadata (layers, fields, capabilities) 24 h.
`overheid_query` rows are cached 15 min, count/group results 60 min; `overheid_get` is never cached.

| Question | Tool call |
|---|---|
| Which source/API for this need? (**start here**) | `overheid_route` question `"hoeveel laadpalen zijn er in Utrecht"` |
| Search the catalog | `overheid_search_datasets` query `"fietsenstallingen"` · theme `"criminaliteit"`, apiOnly true · query `"grenzen"`, org `"nationaalgeoregister-nl"`, formats `["WFS"]` |
| Narrow by bronhouder / recency / quality | author `"rijkswaterstaat"` · since `"2026-01-01"` · recent true · highValue true · baseRegistry true · openOnly true |
| One dataset: all resources, endpoint, license, contact | `overheid_dataset` id `"<naam>"` (or the data.overheid.nl URL) |
| Fields of a dataset's API | `overheid_query` dataset `"<naam>"`, schema true |
| Rows through the dataset's own API (Socrata, ArcGIS, OGC API, WFS, CSV) | `overheid_query` dataset `"<naam>"`, filter `["veld=waarde"]`, select `["a","b"]`, limit 25 |
| Count / group / aggregate, server-side where possible | `overheid_query` dataset `"m9d7-ebf2"`, filter `["datum_eerste_toelating>=20250101"]`, group `["merk"]`, limit 10 · count true · agg `"sum:veld"` |
| Pick layer / resource, geometry | layer `"gemeentegebied"` · resource `"2024"` (number or name part) · geo true (GeoJSON; keep limit small) |
| The curated source list / one source (no network call) | `overheid_sources` · query `"weer"` · query `"rdw"`, `"knmi"`, `"rws-water"`, `"ori"`, `"open-overheid"`, `"tenderned"` |
| Catalog in numbers (organisation slugs, formats, licenses) | `overheid_catalog_overview` |
| Call an API `overheid_query` doesn't speak | `overheid_get` url `"https://…"` |
| Any read-only CKAN action | `overheid_ckan` action `"package_search"`, params `"q=…&fq=…&fl=…"` |

`overheid_route` output: `bronnen` (registry matches, scored; `skill` + `tools` + `voorbeelden` when a sibling source
covers it, else `api.basis`/`docs`/`sleutel`), `catalogus` (total, organisation/format facets, top datasets each with
`toegang`), `niet_open` (closed data like BRP — say so), `advies` (next tool calls). Catalog words are ANDed with Dutch
stemming. One HTTP call when the words match; with fewer than 3 hits up to 4 (without years → place words as
bronhouder filter → any word), in `overheid_route` and `overheid_search_datasets` alike; `zoekwijze` says which was
used and `catalogus.let` says when a place had nothing.

`overheid_search_datasets` hits: `naam`, `titel`, `bron` (bronhouder), `formaten`, `gewijzigd`, `toegang` {type,
endpoint, tabel, skill}, `niet_open` (not public or not available), `bronId` (a registry source owns it). `overheid_dataset`
lists at most 100 resources (`resourcesTotaal` gives the full count).

Catalog filters (`overheid_route`, `overheid_search_datasets`):
- `org` is the harvest source, not the publisher (`nationaalgeoregister-nl` holds all ~7 700 geo records); `*`
  wildcards work; `overheid_catalog_overview` lists the slugs. Filter the publisher with `author` (words matched in the
  OWMS URI): Kiesraad election results sit under organisation `data-overheid-nl`, so use author `"kiesraad"`.
- `theme`: OWMS theme words, all must match (`"openbare orde"`). `formats`: any of; WFS/WMS/WCS match the `*_SRVC`
  service types. `apiOnly`: a JSON, ATOM, WFS, WMS, WCS, RDF or XML resource, not only files. `highValue`: ~140 EU
  high-value datasets. `baseRegistry`: ~35 basisregistraties (BAG, BRK, BRT, …). `openOnly`: access rights PUBLIC
  (drops NON_PUBLIC/RESTRICTED such as `cbs-microdata`). `since`: catalog metadata changed on or after the date.

`toegang.type`: `cbs-odata`/`politie-odata` (with `tabel` + `skill`: use the cbs_* / politie_* tools), `odata` /
`tweede-kamer` (tk_* tools), `rechtspraak` (rechtspraak_* tools), `ogc-api`, `wfs`, `wms`, `wcs`, `atom`, `socrata`
(RDW: `endpoint` = SODA resource, `tabel` = 4x4 id), `arcgis` (FeatureServer/MapServer), `sparql`, `download` (direct
file), `webpagina` (only a landing page — no machine access found).

## `overheid_query`: one interface, five protocols

Resolves the dataset's access type from the catalog (or takes an endpoint URL with `type`, or an RDW 4x4 id) and
compiles one spec: `filter` items `veld=waarde` (also `!=`, `>`, `>=`, `<`, `<=`, `~` = contains, literally: `%`, `_`
and `*` are not wildcards; one condition per item, ANDed; on big tables `~` scans every row — RDW kentekens, ~17 M rows: 13–40 s vs ~1 s for `=` with the exact
value, which RDW stores in CAPITALS, kentekens without dashes), `where` (native SoQL / ArcGIS SQL), `select`, `group` +
`agg` (`count` | `sum:v` | `avg:v` | `min:v` | `max:v`; columns `aantal` / `<fn>_<veld>`), `order` (`"veld desc"`),
`limit` (25, max 1000), `offset`, `count`, `bbox` ([minLon, minLat, maxLon, maxLat], WGS84; ArcGIS, OGC API and
WFS), `gebied` (an area name instead of coordinates: `"Utrecht"` is the gemeente, `"provincie Utrecht"`,
`"Lombok Utrecht"`; ArcGIS, OGC API and WFS only, not with `bbox`, `group`/`agg` or `offset`). With `gebied` the
answer names the area it used (check it), only rows inside its exact boundary come back, and the server is asked for
4 × `limit` rows in the surrounding rectangle: when a note says only that many were checked, add a `filter` (e.g. on a
gemeente or woonplaats column) or raise `limit`; a `count` counts the rectangle. `where` is ignored by the other types; `group` results are ordered by the aggregate,
descending. `type` forces the access type of a direct URL it can't be guessed from.

| Type | Server-side | Client-side |
|---|---|---|
| `socrata` (RDW) | everything (SoQL `$where/$select/$group/$order`) | — |
| `arcgis` | where, count, group (outStatistics), order, paging | — |
| `ogc-api` | CQL2 filters on queryables (PDOK), bbox, paging | other filters, group, order, count (`totaal` is the server's `numberMatched` when nothing was filtered here; otherwise counted by paging, max 10 000 features, and hitting that cap gives `totaalMinimaal`, not `totaal`); no server offset: `offset` + `limit` ≤ 10 000 |
| `wfs` | FES 2.0 filters, count (`resultType=hits`) | group, order (also on GeoJSON with geo true) |
| `download` (CSV) | — (streamed; stops as soon as the first `limit` matches are in when there is no group/order/count — then no `totaal`) | everything; delimiter sniffed |

- Always run `schema: true` first: field names differ per source (PDOK OGC `ligt_in_provincie_naam`, PDOK WFS
  `ligtInProvincieNaam`).
- Datasets covered by a sibling (CBS/Politie StatLine tables, Tweede Kamer, Rechtspraak) are refused with the tools to
  use instead. A dataset whose first resource is a PDF/landing page is refused with its resource list: pick one with
  `resource`. A multi-layer service needs `layer` (the error lists them).
- Geometry-heavy OGC/WFS scans (group/order/non-queryable filters) download full features: filter server-side first.
- Values come back as the source types them (Socrata and CSV: strings, except aggregates).
- Output is capped at ~250 KB of rows (`let` says when it was cut); CSV downloads stop at 50 MB, and an unterminated
  quoted field at 4 MB (the rows so far come back with a note). `overheid_ckan`
  output is capped the same way (`let` names what was cut: narrow with rows/fl, facet.limit, or limit/offset for
  package_list and organization_list). `overheid_get` refuses binary files (PDF, images, zip, Office); an
  `application/octet-stream` answer is read and refused only when its body is binary (JSON and text files are often
  served that way). `overheid_get` also refuses JSON over 512 KB (use the API's paging) and cuts text at 100 000
  characters; when the whole reply is needed and a shell is available, the refusal names the CLI command with
  `--full` that writes it to a file: read parts of that file (`jq`, `head`), never the whole file into the chat.
- `overheid_query` and `overheid_get` fetch public http(s) hosts only: private/internal addresses are refused.
- Cite `request` (the exact upstream URL) and the catalog page.

## API keys

dutch-data sends no API keys. APIs that need a personal key are not supported (yet): KNMI Data Platform (free
personal key), KVK (paid per request), DNB Statistics (free registration) and the developer.overheid.nl API register
(free key). `overheid_get` on their hosts returns 401/403 with a hint to look for a keyless route.
`overheid_route`/`overheid_sources` still list them: `sleutel` says a key is needed and, where there is one, names the
keyless alternative (DNB: dataset pages with CSV export on dnb.nl; KVK: the open dataset on kvk.nl, or CBS for
company counts). Without an alternative, say the data needs a key instead of guessing figures. Never ask the user to
paste a key into the chat. RDW needs no key (an app token would only raise the rate limit).

## Then

- Boundary map file (GeoJSON/TopoJSON URL of gemeenten, provincies, wijken, buurten, other CBS regions) → `dutch_data_map`, not PDOK.
- Covered by a sibling → switch to its tools (cbs_* for cbs-data: CBS StatLine statistics; politie_* for
  politie-data: crime figures, wanted/missing persons; tk_* for tweede-kamer: votes, motions, MPs, parliamentary
  papers; rechtspraak_* for rechtspraak: court rulings by ECLI); don't hand-roll queries against those APIs.
- Otherwise use `overheid_query`; for protocols it doesn't speak (SRU, Luchtmeetnet, OpenBesluitvorming, Woo,
  TenderNed) call `api.basis` with `overheid_get` (`body` makes it a POST, e.g. Rijkswaterstaat's DD-API). Request patterns: [references/apis.md](references/apis.md).
- Catalog query syntax, fields and quirks (for `overheid_ckan`): [references/catalogus.md](references/catalogus.md).

## Answering

- Name the source, the endpoint, whether a key is needed (`sleutel`) and the license. Link the catalog page (`url`).
- `geverifieerd: "docs"` sources were not reachable when the registry was built: say details come from the docs and
  check `docs` before relying on parameters.
- Prefer APIs over files and national over local sources; for statistics prefer CBS (consistent definitions, every
  gemeente) over a single gemeente's portal.
- Catalog metadata can be stale: check `gewijzigd`, `frequentie`, `niet_open` (NON_PUBLIC/RESTRICTED, status niet
  beschikbaar) before recommending a dataset.
- A local portal missing a topic (e.g. laadpalen in Rotterdam) doesn't mean the data doesn't exist: say what was
  searched, offer national alternatives, and never present another gemeente's dataset as the asked-for one.

## Direct API fallback

Only when the tools are unavailable (see "Data access" above). Every API in [references/apis.md](references/apis.md)
lists its base URL and an example; catalog syntax is in [references/catalogus.md](references/catalogus.md).

| Need | Request |
|---|---|
| Find datasets (CKAN) | `https://data.overheid.nl/data/api/3/action/package_search?q=fietsparkeren&rows=10&fl=name,title,organization` |
| A dataset and its download/API links | `https://data.overheid.nl/data/api/3/action/package_show?id=utrecht-p-route-parkeren` (`result.resources[].url`) |
| Address → coordinates, gemeente and buurt codes | `https://api.pdok.nl/bzk/locatieserver/search/v3_1/free?q=Damrak 1 Amsterdam&fq=type:adres&rows=1&fl=weergavenaam,centroide_ll,gemeentecode,buurtcode` |
| Buildings and addresses (BAG) | `https://api.pdok.nl/kadaster/bag/ogc/v2/collections?f=json`, then `…/collections/<id>/items?f=json&limit=10` |
| A vehicle by licence plate (RDW) | `https://opendata.rdw.nl/resource/m9d7-ebf2.json?kenteken=16RSL9&$select=kenteken,merk,handelsbenaming` |
| Laws (BWB; the `wetten` skill and its `wetten_search` / `wetten_text` tools cover this) | `https://zoekservice.overheid.nl/sru/Search?x-connection=BWB&operation=searchRetrieve&version=1.2&query=overheidbwb.titel any "omgevingswet"&maximumRecords=10` |

- Keyed APIs (KNMI, KVK, DNB, …) need the user's own key; without the server, say which key is needed and where to
  get it instead of guessing data.
- Use small pages (`rows`, `limit`, `$limit`) and server-side filters; never download a full dataset to answer one
  question.
- Cite the dataset page `https://data.overheid.nl/dataset/<name>` or the API URL.
