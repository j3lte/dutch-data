---
name: ndw
description: "Dutch road traffic right now from NDW (Nationaal Dataportaal Wegverkeer, ndw_* tools): traffic jams with delay and queue length, accidents, broken-down vehicles and roadworks on A and N roads, by road, provincie or near a place; what the matrix signs above the lanes show (speed limits, closed lanes); bridge openings now and planned (which road bridges are open for shipping, when they open next); through the CLI, planned roadworks and events and travel times per road segment. Use whenever the user asks about the traffic situation now, even when NDW isn't named (\"staat er file op de A2\", \"hoe lang is de file bij Utrecht\", \"ongeluk op de A12\", \"wegwerkzaamheden in Gelderland nu\", \"is de brug open\", \"wanneer gaat de Julianabrug open\", \"welke snelheid staat er boven de A13\", \"wegwerkzaamheden volgend weekend\", \"reistijd A2 nu\", \"is there a traffic jam near Amsterdam\"). Not for registered accident statistics (rws) or traffic counts over time."
---

# NDW (ndw)

Source: NDW, Nationaal Dataportaal Wegverkeer. The open feeds on `opendata.ndw.nu`: `actueel_beeld` (jams,
accidents, roadworks and other situations now), `planningsfeed_brugopeningen` (bridge openings) and
`Matrixsignaalinformatie` (matrix signs), each refreshed every minute; two big feeds only through the CLI (below). Road numbers and place names come from Rijkswaterstaat's VILD location table, bridge names from FIS
(vaarweginformatie.nl). Public, no key.

Never quote figures from memory — query them.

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
4. Never answer from memory. Always give the source (id or link) so the user can check it. Neither the tool
   nor the model can guarantee the data: for a decision that matters, the user should check the source itself.

Connect the server:
- Claude Code: `/plugin marketplace add j3lte/dutch-data`, then `/plugin install dutch-data@dutch-data`
- Other MCP clients (Claude Desktop, Cursor, Codex, Gemini CLI, …): `bunx --bun @j3lte/dutch-data mcp`
  (or `npx -y @j3lte/dutch-data mcp`)
- claude.ai, ChatGPT and other web clients: the URL of a self-hosted server
- Setup per client: https://github.com/j3lte/dutch-data/blob/main/docs/clients.md

## When to use

- Jam, accident or roadworks on a road now → `ndw_traffic_now` `wegnummer`
- Traffic around a place or in a provincie now → `ndw_traffic_now` `bij` / `provincie`
- How much jam is there now, how many km, which road or provincie has the most ("hoeveel file staat er") →
  `ndw_traffic_now` `soort: file`: read `totalen`; add `groepeerOp` `weg` or `provincie` for the ranking
- Is a bridge open, when does it open → `ndw_bridge_openings` `naam` / `bij`
- What the signs above the lanes show (speed, X, merge) → `ndw_matrix_signs` `wegnummer`, `vanKm`/`totKm`
- Planned roadworks or events (next weekend, a date) → CLI `dutch-data ndw roadworks-planned` (below)
- Travel time or delay on a stretch now → CLI `dutch-data ndw travel-times` (below)
- A DATEX field the tools don't read → `ndw_raw`
- Not this source: registered accidents per year → `rws` (`rws_accident_count`); road managers, km posts, speed
  limits → `rws` (`rws_road`); waterway bridges and their operating hours → `rws` (`rws_waterway_objects`)

## Tools

| Need | Tool | Key arguments |
|---|---|---|
| Situations now, worst first; totals | `ndw_traffic_now` | `wegnummer`, `provincie`, `bij`, `soort` (file, ongeval, werk, alles), `groepeerOp` (weg, provincie), `limit` |
| Bridge openings, open-now first | `ndw_bridge_openings` | `naam`, `bij`, `limit` |
| Matrix signs per gantry | `ndw_matrix_signs` | `wegnummer`, `vanKm`, `totKm`, `rijbaan` (L/R), `ookLeeg`, `limit` |
| Raw situations | `ndw_raw` | `feed`, `limit` |

## Only through the CLI (not MCP)

Two NDW feeds are too big for a tool call: the planning feed (12 MB gzip, 157 MB of XML) and the travel times (56 MB
of XML each minute, plus a 144 MB segment list). The `dutch-data` CLI reads them as a stream and caches the rows
(planned 1 hour, segment list 7 days). Run them only when the user asks for planned works or travel times, and write
the output to a file instead of reading it all into the conversation:

```sh
dutch-data ndw roadworks-planned --van 2027-01-09 --tot 2027-01-11 --weg A2 > /tmp/werk.json
dutch-data ndw roadworks-planned --bij Utrecht --soort evenement --json > /tmp/evenementen.ndjson
dutch-data ndw travel-times --weg A2 > /tmp/reistijden.json
dutch-data ndw travel-times --bij Arnhem --traag 40 --json > /tmp/traag.ndjson
```

(`bunx --bun @j3lte/dutch-data` or `npx -y @j3lte/dutch-data` when `dutch-data` is not installed; `--help` lists the
flags.) Then read the file with `jq` or `head`. The first run downloads the feed; later runs use the cache.

- **Don't hammer the feeds.** `opendata.ndw.nu` answers `429 Too Many Requests` after a few big downloads within
  minutes. Run a command once, then filter the file (or rerun with other flags: that reads the cache). Never clear
  the ndw cache, or run the commands in a loop or in parallel, to get fresher data.

- `roadworks-planned`: situations that overlap `--van`..`--tot` (default now to 14 days ahead), sorted by start;
  output fields `soort` (`werk`, `evenement` or `overig`), `beheerder` (the road manager or municipality),
  `opmerking`, `start`/`eind` local time. The flag `--soort werk|evenement|alles` filters on the kind. `--weg` only
  finds situations with an AlertC location (mostly A and N roads: about a quarter of the feed); municipal works have
  `weg: null`, find them with `--bij` or `--zoek` (words in the texts and the beheerder).
- `travel-times`: per segment `reistijdS`, `normaalS`, `vertragingS` (seconds) and `snelheidKmu`; default the
  segments at least 60 s slower than normal, worst first. RWS motorway segments (names like `0021hrl0319ra0`) have
  no normal time: select those by speed with `--traag <km/h>`. `--weg` reads road numbers from segment names, so it
  misses segments whose name has none; use `--bij` for an area.

## Interpreting results

- `ndw_traffic_now`: one row per situation. `weg` is the road of the AlertC primary point, `ookWeg` the other road
  when the secondary point lies on one (a jam onto a junction). `van`/`tot` are VILD point names (junctions, exits;
  no hectometre posts: for those use `rws_road` with the road and a km), `vertragingMin` the delay in minutes,
  `fileKm` the queue length, `sinds` the start (local time). Sorted by delay, then queue, then newest; with `bij` by
  distance (`afstandKm`). `aantal` counts after filters, `totaalLandelijk` every situation in the
  feed, of all soorten (not only the asked one). With `soort: file` and no jam, a `let` note counts the roadworks and
  accidents there that report slow or stationary traffic without a delay or queue length.
- `totalen` (always there) sums every situation left after the filters, also the ones `limit` cuts off: answer "how
  many km of jam" from it, never by adding up the rows. `perSoort` counts per soort, `fileKmTotaal` and
  `vertragingMinTotaal` add up queue km and delay minutes, `langsteFile` is the longest queue (`weg`, `van`, `tot`,
  `km`, jams only). `ongevalMetFile` (when any) counts accidents that are in `perSoort.file`, so `soort: ongeval`
  lists `perSoort.ongeval` + `ongevalMetFile`. `onbekend` counts jams (soort `file`) without a queue length or delay: they are left out of the
  sums, so a sum is a lower bound (a `let` note says "ondergrens"). Often most jams have neither, outside rush hour:
  then report the number of jams, not only the km. Queue km on an accident or roadworks counts in the sums. Delay minutes added up over jams on different roads are a rough
  measure, not anyone's travel time. Snapshot only: NDW keeps no history, so no "filezwaarte" over a day.
- `groepeerOp: weg` / `provincie` returns `groepen` instead of `situaties`: per road or provincie `situaties`,
  `files` (jams), `fileKm`, `vertragingMin`; most queue km first, then most jams. `limit` caps the groups, but
  `onbekend` always stays (last), so the groups add up to `aantal`; `aantalGroepen` counts them all. Roads are
  grouped by `weg` (the primary point's road; `ookWeg` is not counted twice); with `wegnummer` every match counts
  under that road, also one found through `ookWeg`. Provinces use the same PDOK outlines as the `provincie` filter
  (the first call loads all 12); a situation outside all of them, or without lat/lon or road, is in group
  `onbekend`. When an outline can't be loaded, its situations go to `onbekend` and `fout` names the province.
  Combine with `soort: file` for jams only.
- `wat` says what happens, as DATEX codes: `stationaryTraffic`, `slowTraffic`, `laneClosures`, `carriagewayClosures`,
  `roadClosed`, `lanesDeviated`, `speedRestrictionInOperation`, `hardShoulderRunningInOperation` (spitsstrook open),
  `brokenDownVehicle`, `bridgeSwingInOperation`; without a detail, the record type (`VehicleObstruction`,
  `GeneralObstruction`, `Accident`). `opmerking` is the operator's text ("Pijlwagen" = an arrow truck
  guarding a stop or works). `oorzaak` is the cause text, or the cause code in Dutch.
- `richting` is the AlertC direction along the location table (`positive`/`negative`), not a compass direction:
  read the direction from `van` → `tot`.
- `soort`: `file` = stationary or slow traffic with a delay or queue length, or without roadworks. Inside
  roadworks, traffic without either counts only when its record is under 24 hours old; else it stays `werk`, with the
  traffic in `wat`. `ongeval` = accident (an accident with a jam with a delay or queue length, or a fresh one, has
  soort `file`, `Accident` in `wat`, and is listed for both); `werk` = roadworks active now; `evenement` =
  a public event; everything else (broken-down vehicle, arrow truck, hard shoulder in use, bridge swing) is `overig`.
  `evenement` and `overig` only show with `alles`.
- `ndw_matrix_signs`: one row per gantry (`weg`, `rijbaan`, `km`), `banen` left to right: `80` = speed limit (red
  ring), `90 advies` = advised speed, `X` = lane closed, `naar links`/`naar rechts` = merge, `open`, `einde` (end of
  restrictions), `""` = blank; ` (knippert)` = flashing lights. `rijbaan` `L`/`R` is the main carriageway (R = km
  rising); lower-case letters are parallel carriageways and ramps. Gantries that show nothing are left out unless
  `ookLeeg`; `sinds` is when the display last changed. With 0 rows a `let` note says whether the gantries there are blank or
  there are none.
- `ndw_bridge_openings`: per bridge (RIS index code `ris`) the next 5 openings; `nuOpen` = an opening is in
  progress (certain, started, and its end still ahead; without an end time only when it started less than 2 hours ago). `naamBron` says where the name comes from:
  `FIS (nearest, <m> m)` = the nearest FIS bridge within 150 m, `VILD` = the AlertC point's name, null = unnamed.

## Gotchas

- With `bij` the answer names the place used; `benadering: true` means the name differs from the question (an unknown
  street can resolve to its town): check it before you report.
- The road comes from the AlertC code through VILD, not from the feed: near junctions it can be the crossing road.
  A code VILD doesn't know gives `weg: null` (the row stays, with lat/lon); a `let` note says how many.
- DRIP texts (the roadside route panels) are not in this source: NDW publishes most of them as images.
- `ndw_traffic_now` already holds temporary closures and speed limits; the separate feeds for those add nothing.
- Operators do not always send the end of an opening: after 2 hours without one, a bridge gets `openSinds` and
  `nuOpen: false` (a `let` note says how many). Treat it as unknown, not as open.
- `provincie` is one of the 12 provinces (Friesland is looked up as Fryslân).

## Direct API fallback

Only when the tools are unavailable (see "Data access" above). Keyless. The feeds are gzip files served as
`application/xml` without `Content-Encoding`: download and gunzip them yourself (about 200 KB → 2.5 MB of XML).

| Need | Request |
|---|---|
| Situations now (DATEX II v3) | `https://opendata.ndw.nu/actueel_beeld.xml.gz` |
| Bridge openings | `https://opendata.ndw.nu/planningsfeed_brugopeningen.xml.gz` |
| Matrix signs (SOAP XML, ~9 MB) | `https://opendata.ndw.nu/Matrixsignaalinformatie.xml.gz` |
| AlertC code → road and name (VILD) | `POST https://geo.rijkswaterstaat.nl/arcgis/rest/services/GDR/vild/MapServer/1/query` form `where=loc_nr in (9398,9390)&outFields=loc_nr,roadnumber,first_name,secnd_name&returnGeometry=false&f=json` |

- One `sit:situation` holds several `sit:situationRecord`s (roadworks: a speed limit plus lane closures): group by
  situation. `loc:posList` is "lat lon" pairs; `delayTimeValue` is seconds, `queueLength` metres.
- `brugopeningen.xml.gz` (without `planningsfeed_`) is a 404.
- Cite NDW and the feed's `publicationTime`.
