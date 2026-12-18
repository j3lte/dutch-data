---
name: rws
description: "Rijkswaterstaat open data (rws_* tools): current and past water levels, discharge (debiet), water and air temperature, wave height and wind per measuring location (Waterinfo / WaterWebservices), water level forecasts and tide (astronomisch getij), and registered road accidents (BRON verkeersongevallen 2022-2024: exact counts per gemeente, provincie, outcome, kind, built-up area, road authority, and accident lists with place and circumstances). Use whenever the user asks about water levels or accidents in the Netherlands, even when Rijkswaterstaat isn't named (\"hoe hoog staat het water bij Lobith\", \"waterstand Hoek van Holland\", \"verwachting waterstand Rotterdam\", \"debiet Rijn\", \"getij Vlissingen\", \"hoeveel verkeersongevallen in Utrecht\", \"dodelijke ongelukken 2024 per provincie\", \"aantal ongevallen op rijkswegen\"). Older accident years (2003-2021, 2025) come from yearly downloads explained here."
---

# Rijkswaterstaat (rws)

Source: Rijkswaterstaat. Water from WaterWebservices DD-API 2.0 (`ddapi20-waterwebservices.rijkswaterstaat.nl`), road
accidents from BRON (Bestand geRegistreerde Ongevallen in Nederland) through its WFS on `geo.rijkswaterstaat.nl`.
Public, no key, CC-0.

Never quote water levels or accident figures from memory: query them and cite the location code or the WFS filter.

## Data access: MCP tools first, direct API as fallback

1. **Use the tools** of the `dutch-data` MCP server. They are named here without a prefix; your client may show
   them namespaced. They resolve regions and periods, page, cache, and keep results small.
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

## When to use

- Water level, discharge, temperature, waves or wind at a place, now → `rws_water_now`
- The same over a period, a forecast (`soort: verwachting`) or the tide (`soort: astronomisch`) → `rws_water_series`
- A place name is ambiguous or unknown, or which locations measure something → `rws_locations`
- How many road accidents (per year, outcome, kind, provincie, …) → `rws_accident_count`
- Which accidents, where and under what circumstances → `rws_accidents`
- Other DD-API services or grootheden the tools don't cover → `rws_raw`
- Not this source: weather (KNMI) and air quality → `overheid-data`; traffic jams now → (ndw, coming later)

## Tools

| Need | Tool | Key arguments |
|---|---|---|
| Latest values | `rws_water_now` | `locaties` (≤ 10 names or codes), `grootheid`, `compartiment` |
| Series, forecast, tide | `rws_water_series` | `locatie`, `soort`, `van`, `tot` (local YYYY-MM-DD or YYYY-MM-DDTHH:MM), `grootheid` |
| Find location codes | `rws_locations` | `query`, `grootheid` |
| Count accidents | `rws_accident_count` | `jaar`/`jaarTot`, `gemeente`, `provincie`, `afloop`, `groepeerOp` |
| List accidents | `rws_accidents` | the same filters, `limit` |
| Raw DD-API call | `rws_raw` | `dienst`, `body` (JSON) |

## Water

- **Locations:** pass a place name ("Lobith", "Hoek van Holland") or a code (`lobith.bovenrijn.tolkamer`). A name is
  first narrowed to locations that measure the requested grootheid; if several remain the error lists their codes:
  pick one and call again. Codes are not short names, so use `rws_locations` rather than guessing.
- **Grootheden** (with `compartiment`, default OW = surface water):

  | Code | What | Unit |
  |---|---|---|
  | WATHTE | water level (hoedanigheid NAP, sometimes MSL/TAW) | cm |
  | Q | discharge | m3/s |
  | T | temperature (OW water, LT air) | °C |
  | Hm0 | significant wave height | cm |
  | WINDSHD / WINDRTG | wind speed / direction | m/s / degrees |

- **Series:** at most 93 days per call. Up to 300 points come raw; more become hourly (≤ 300 hours) or daily
  min/gem/max buckets in local time (`resolutie` says which). Default period: last 24 h measured, next 48 h forecast
  or tide.
- `rws_water_now` can return a measured and an astronomical series for one location: `procestype` tells them apart.
  A missing value is `null`.

## Accidents (BRON)

- **Years:** the WFS has 2022, 2023 and 2024 (`jaar`, or `jaar` + `jaarTot` for a range). No filter counts the whole
  country. Counts are exact (server-side).
- **No road number:** BRON has no road-number field and national roads carry no wegvak id. Use `wegbeheerder: "Rijk"`
  (national roads) and/or `straatnaam` (e.g. "Rijksweg 27"); say that a road filter is approximate.
- **Gemeente** must name one gemeente: the official name, a unique name without its suffix ("Hengelo" → "Hengelo (O)")
  or "Den Haag" / "Den Bosch". An ambiguous name ("Bergen") or a near miss is refused with the candidates.
  Provincie is spelled as BRON does ("Friesland").
- **Grouping** (`groepeerOp`): one count per value, plus a "zonder waarde" row when some accidents lack the field.
  A field can't be both a filter and the grouping.
- **Not in the data:** date, time and number of victims (not published). Outcome (`afloop`) is the most serious one:
  dodelijk (fatal), letsel (injury), ums (damage only).
- **Older years** (2003-2021) and **2025**: not in the WFS. See [references/bron.md](references/bron.md) for the
  yearly downloads and their layout.

## Gotchas

- Lobith and other river stations also report old yearly maxima; `rws_water_now` drops series that are more than
  2 days behind the newest one of that location.
- The DD-API has no documented rate limit: the tools send at most 2 requests a second.
- Accident counts changed little between releases, but BRON is updated yearly: cite the year and the WFS filter.

## References

- [references/bron.md](references/bron.md): BRON yearly downloads (2003-2025), files and columns.

## Direct API fallback

Only when the tools are unavailable (see "Data access" above). Both APIs are keyless. DD-API calls are POST with a
JSON body; the WFS is GET.

| Need | Request |
|---|---|
| Latest water level Hoek van Holland | `POST https://ddapi20-waterwebservices.rijkswaterstaat.nl/ONLINEWAARNEMINGENSERVICES/OphalenLaatsteWaarnemingen` with `{"LocatieLijst":[{"Code":"hoekvanholland"}],"AquoPlusWaarnemingMetadataLijst":[{"AquoMetadata":{"Compartiment":{"Code":"OW"},"Grootheid":{"Code":"WATHTE"}}}]}` |
| Forecast series | `POST …/ONLINEWAARNEMINGENSERVICES/OphalenWaarnemingen` with `{"Locatie":{"Code":"hoekvanholland"},"AquoPlusWaarnemingMetadata":{"AquoMetadata":{"Compartiment":{"Code":"OW"},"Grootheid":{"Code":"WATHTE"},"ProcesType":"verwachting"}},"Periode":{"Begindatumtijd":"2026-12-18T00:00:00.000+01:00","Einddatumtijd":"2026-12-19T00:00:00.000+01:00"}}` |
| Location catalog (1.6 MB) | `POST https://ddapi20-waterwebservices.rijkswaterstaat.nl/METADATASERVICES/OphalenCatalogus` with `{"CatalogusFilter":{"Grootheden":true,"Compartimenten":true}}` |
| Count accidents | `https://geo.rijkswaterstaat.nl/services/ogc/gdr/verkeersongevallen_nederland/ows?service=WFS&version=2.0.0&request=GetFeature&typeNames=ongevallen_2024&resultType=hits&cql_filter=gemeente%3D%27Utrecht%27` |
| List accidents (GeoJSON) | `…/ows?service=WFS&version=2.0.0&request=GetFeature&typeNames=ongevallen_2024&count=20&outputFormat=application/json&srsName=EPSG:4326&cql_filter=gemeente%3D%27Utrecht%27` |

- Location codes come from the catalog (`LocatieLijst[].Code`). No data for that combination or period is HTTP 204
  with an empty body; a 400 explains itself (`{"period": "De startdatum mag niet na de einddatum zijn …"}`). Keep series periods short: two years of 10-minute values are 76 MB.
- A GetFeature without `cql_filter` (or bbox) is refused; `resultType=hits` without one works. Double a `'` inside a
  CQL string ('''s-Gravenhage').
- Cite the location code and the time, or the typeName and the filter.
