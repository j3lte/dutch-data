---
name: ndw
description: "Dutch road traffic right now from NDW (Nationaal Dataportaal Wegverkeer, ndw_* tools): traffic jams with delay and queue length, accidents, broken-down vehicles and roadworks on A and N roads, by road, provincie or near a place; bridge openings now and planned (which road bridges are open for shipping, when they open next). Use whenever the user asks about the traffic situation now, even when NDW isn't named (\"staat er file op de A2\", \"hoe lang is de file bij Utrecht\", \"ongeluk op de A12\", \"wegwerkzaamheden in Gelderland nu\", \"is de brug open\", \"wanneer gaat de Julianabrug open\", \"is there a traffic jam near Amsterdam\"). Not for registered accident statistics (rws) or traffic counts over time."
---

# NDW (ndw)

Source: NDW, Nationaal Dataportaal Wegverkeer. The open DATEX II feeds on `opendata.ndw.nu`: `actueel_beeld` (jams,
accidents, roadworks and other situations now) and `planningsfeed_brugopeningen` (bridge openings). Both refresh every
minute. Road numbers and place names come from Rijkswaterstaat's VILD location table, bridge names from FIS
(vaarweginformatie.nl). Public, no key.

Never quote figures from memory — query them.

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

- Jam, accident or roadworks on a road now → `ndw_traffic_now` `wegnummer`
- Traffic around a place or in a provincie now → `ndw_traffic_now` `bij` / `provincie`
- Is a bridge open, when does it open → `ndw_bridge_openings` `naam` / `bij`
- A DATEX field the tools don't read → `ndw_raw`
- Not this source: registered accidents per year → `rws` (`rws_accident_count`); road managers, km posts, speed
  limits → `rws` (`rws_road`); waterway bridges and their operating hours → `rws` (`rws_waterway_objects`)

## Tools

| Need | Tool | Key arguments |
|---|---|---|
| Situations now, worst first | `ndw_traffic_now` | `wegnummer`, `provincie`, `bij`, `soort` (file, ongeval, werk, alles), `limit` |
| Bridge openings, open-now first | `ndw_bridge_openings` | `naam`, `bij`, `limit` |
| Raw situations | `ndw_raw` | `feed`, `limit` |

## Interpreting results

- `ndw_traffic_now`: one row per situation. `weg` is the road of the AlertC primary point, `ookWeg` the other road
  when the secondary point lies on one (a jam onto a junction). `van`/`tot` are VILD point names (junctions, exits;
  no hectometre posts: for those use `rws_road` with the road and a km), `vertragingMin` the delay in minutes,
  `fileKm` the queue length, `sinds` the start (local time). Sorted by delay, then queue, then newest; with `bij` by
  distance (`afstandKm`). `aantal` counts after filters, `totaalLandelijk` every situation in the feed.
- `wat` says what happens, as DATEX codes: `stationaryTraffic`, `slowTraffic`, `laneClosures`, `carriagewayClosures`,
  `roadClosed`, `lanesDeviated`, `speedRestrictionInOperation`, `hardShoulderRunningInOperation` (spitsstrook open),
  `brokenDownVehicle`, `bridgeSwingInOperation`; without a detail, the record type (`VehicleObstruction`,
  `GeneralObstruction`, `Accident`). `opmerking` is the operator's text ("Pijlwagen" = an arrow truck
  guarding a stop or works). `oorzaak` is the cause text, or the cause code in Dutch.
- `richting` is the AlertC direction along the location table (`positive`/`negative`), not a compass direction:
  read the direction from `van` → `tot`.
- `soort`: `file` = stationary or slow traffic; `ongeval` = accident; `werk` = roadworks active now; everything else
  (broken-down vehicle, arrow truck, hard shoulder in use, bridge swing) is `overig` and only shows with `alles`.
- `ndw_bridge_openings`: per bridge (RIS index code `ris`) the next 5 openings; `nuOpen` = an opening is in
  progress (certain, no end time, started less than 2 hours ago). `naamBron` says where the name comes from:
  `FIS (nearest, <m> m)` = the nearest FIS bridge within 150 m, `VILD` = the AlertC point's name, null = unnamed.

## Gotchas

- The road comes from the AlertC code through VILD, not from the feed: near junctions it can be the crossing road.
  A code VILD doesn't know gives `weg: null` (the row stays, with lat/lon); a `let` note says how many.
- Planned roadworks, travel times, matrix signs and DRIP texts are not in this source yet (follow-up).
- Operators do not always send the end of an opening: after 2 hours without one, a bridge gets `openSinds` and
  `nuOpen: false` (a `let` note says how many). Treat it as unknown, not as open.
- `provincie` is one of the 12 provinces (Friesland is looked up as Fryslân).
- A first `ndw_bridge_openings` call loads the FIS bridge list (about 10 s); later calls use the cache.

## Direct API fallback

Only when the tools are unavailable (see "Data access" above). Keyless. The feeds are gzip files served as
`application/xml` without `Content-Encoding`: download and gunzip them yourself (about 200 KB → 2.5 MB of XML).

| Need | Request |
|---|---|
| Situations now (DATEX II v3) | `https://opendata.ndw.nu/actueel_beeld.xml.gz` |
| Bridge openings | `https://opendata.ndw.nu/planningsfeed_brugopeningen.xml.gz` |
| AlertC code → road and name (VILD) | `POST https://geo.rijkswaterstaat.nl/arcgis/rest/services/GDR/vild/MapServer/1/query` form `where=loc_nr in (9398,9390)&outFields=loc_nr,roadnumber,first_name,secnd_name&returnGeometry=false&f=json` |

- One `sit:situation` holds several `sit:situationRecord`s (roadworks: a speed limit plus lane closures): group by
  situation. `loc:posList` is "lat lon" pairs; `delayTimeValue` is seconds, `queueLength` metres.
- `brugopeningen.xml.gz` (without `planningsfeed_`) is a 404.
- Cite NDW and the feed's `publicationTime`.
