---
name: bodem
description: "Soil, groundwater and subsurface at a place in the Netherlands, from the BRO (Basisregistratie Ondergrond) and its soil and groundwater maps (bodem_* tools): soil type from the soil map, groundwater depth (GHG, GLG, GVG, grondwatertrap), ground height in m NAP (AHN), measured levels of monitoring wells (peilbuis) over the years, drillings with their layers and nearby CPTs (sonderingen). Use whenever the user asks what is in the ground or how high the groundwater is, even when BRO isn't named (\"welke grondsoort zit onder dit adres\", \"klei, veen of zand\", \"grondwaterstand in de buurt\", \"hoe hoog komt het grondwater\", \"sonderingen en boringen bij\", \"wat zit er in de grond tot 30 meter\", \"maaiveldhoogte t.o.v. NAP\", \"what soil type is under this address\", \"how high does the groundwater get\"). Not for river or sea levels (rws), buildings and parcels (pdok), soil pollution data (overheid-data), or foundation and building advice."
---

# BRO (soil, groundwater, subsurface)

Source: the Basisregistratie Ondergrond (BRO): drillings, cone penetration tests (CPTs) and groundwater wells that
government bodies delivered, plus the soil map 1:50,000, the groundwater depth model and the ground height model (AHN)
published through PDOK. No key. Attribution: repeat the `bron` of the block you use. The soil map and the groundwater
model are CC BY 4.0 and name "Wageningen Environmental Research (2025)"; the AHN is CC0; drillings, CPTs and wells are
BRO (CC0).

Never quote figures from memory — query them.

## Data access: MCP tools first, direct API as fallback

1. **Use the tools** of the `dutch-data` MCP server. The tools are named here as the server names them (for
   example `cbs_query`); your client may show them with its own prefix in front. They resolve regions and
   periods, page, cache, and keep results small.
2. **The tools don't cover the question:** `overheid_get` on `publiek.broservices.nl`, `api.pdok.nl` or
   `service.pdok.nl` (skill `overheid-data`).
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
- What this source offers, for people: https://github.com/j3lte/dutch-data/blob/main/docs/sources/bodem.md

## When to use

- Soil type, groundwater depth class or ground height at one address or point → `bodem_place`
- Which drillings, CPTs or monitoring wells lie near a place → `bodem_nearby`
- Measured groundwater levels over time of one well → `bodem_groundwater`
- The layers of one drilling → `bodem_drilling`
- Not this source: river, lake and sea levels → `rws`; bouwjaar, size, parcel → `pdok`; soil pollution → not in the
  `bodem_*` tools, look for a dataset with `overheid-data`; foundation or building advice → no source gives that, say so

## Tools

| Need | Tool | Key arguments |
|---|---|---|
| Soil map, groundwater model and ground height at a point | `bodem_place` | `locatie` (address with number, or `lat,lon`) |
| Investigations and wells nearby, nearest first | `bodem_nearby` | `locatie`, `soort` (`sondering`, `boring`, `put`), `straalM` (default 500, put 1000, max 3000), `minDiepteM`, `vanaf` (sondering, boring), `reeksVanaf` (put), `limit` |
| Levels of one well series | `bodem_groundwater` | `gld`, `van`, `tot`, `per` (`jaar` default, `maand`, `dag`) |
| Layers of one drilling | `bodem_drilling` | `bhr`, `register` (`BHR-GT`, `BHR-P`, `BHR-G`, as `bodem_nearby` gives it; optional) |

There is no raw tool: use `overheid_get` for anything else.

## What `bodem_place` answers

`locatie`, `punt`, then three blocks, each with its own `soortGegeven`, `bron`, and the WMS that was read (`dienst`, `lagen`):

| Block | Keys |
|---|---|
| `bodem` (`kaart`) | `schaal`, `dieptebereikM`, `waarde` (rows of `code`, `naam`; `profiel` when it says more than `naam`; `profielCode` when that profile belongs to another code; `naamHoortBijCode` when the name covers only that part of the code), or `waarde` null with `reden` |
| `grondwater` (`model`) | `celM`, `ghgCmOnderMaaiveld`, `glgCmOnderMaaiveld`, `gvgCmOnderMaaiveld`, `grondwatertrap`, `gtCode`, `ofDieper`, `reden` |
| `maaiveld` (`meting`) | `mNAP`, `reden`, and `omgeving` (`afstandM`, `minMNAP`, `maxMNAP`, and `metWaarde` of `gevraagd` points with a height) when there is no height at the point |

A block with `fout` could not be read: that is not "no data". A layer that failed within `grondwater` has no key at all.
`melding` appears when every map is empty (outside the Netherlands or at sea). Keys in `ofDieper` hold the cap: that
value or deeper.

## Workflow

**Soil type under an address:** `bodem_place`. Quote the code and name of the soil map, and say it is a map unit at
1:50,000 to about 1.2 m, not a sample of that garden. In built-up area the map has no soil: offer the nearest drilling
(`bodem_nearby` with `soort` `boring`) as a measurement elsewhere.

**How high does the groundwater get:** `bodem_place` for GHG, GLG, GVG and grondwatertrap (model). For measured
values, `bodem_nearby` with `soort` `put`, then `bodem_groundwater`. Report map or model and measurement apart.

**How groundwater changed at the nearest well since 2020:** `bodem_nearby` with `soort` `put` and
`reeksVanaf` `2020-01-01`, then `bodem_groundwater` with `van` `2020`. Prefer a row with `ondiepste` true for the
water table. Compare complete years (`onvolledig` false) or the same months only. If no series reaches back, the answer
lists the nearest running ones with their start dates: say from when each starts and that the change since 2020
cannot be read from them.

**What is in the ground to 30 m:** `bodem_nearby` with `soort` `boring` and `minDiepteM` 30, then `bodem_drilling`.
Say it is a measurement at the stated distance, not the ground under the house. If nothing reaches 30 m, `diepste` is
the deepest one in the circle: raise `straalM`.

**Drillings and CPTs nearby:** `bodem_nearby` with `soort` `sondering` or `boring`; report distance, final depth, date
and id. `vanaf` keeps the recent ones.

## Interpreting results

- **Map, model, measurement:** `soortGegeven` says which. The soil map is a `kaart`, GHG/GLG/GVG a 50 m `model`, wells,
  drillings and CPTs a `meting`. Never carry a value over from a measurement or a neighbour to the address.
- **Units and reference:** `cm` below ground level (maaiveld) is not m NAP. Convert between them only with a ground
  level the answer states; never with an assumed one.
- **GHG and GLG** are long-term averages of the three highest or lowest levels of a year, not extremes. The water can
  come higher in a wet period.
- **254 cm** is the highest value the model raster gives: report it as "254 cm or deeper".
- **Grondwatertrap** is a class from Ia (groundwater close to the surface all year) to VIIId (deep), from the same model.
- **No value:** the groundwater model covers the unpaved, unbuilt land: built-up area, roads, open water, deep
  groundwater, verges or landfill give no value. "Bebouwd gebied" and "Water" come from the soil map. The AHN has no value under buildings
  and on water; a nearby range is shown apart.
- **Screen depth:** a deep screen measures a head (stijghoogte), not the water table. Tubes of one well can differ by
  metres. `ondiepste` compares all tubes within 5 m.
  `gemCmOnderMaaiveld` appears only for the shallowest tube with a mean level near its screen. Pumping and
  tide are not recorded.
- **`eersteMeting`** in `bodem_nearby` is the registered start of a series. Values that can be used may start later:
  `reeksVan` in `bodem_groundwater` gives the first of those.
- **voorlopig** values are unchecked and can hold sensor spikes. `grenswaarde` marks a value that is only a bound.
- **IMBRO/A** means delivered under relaxed quality rules, meant for archive data (also seen on recent dates): details
  may be missing.
- **Height 0.00** (or method `onbekend`) can be a filled-in value, not a measured height.
- Drilling depths are metres below the reference point (usually maaiveld). The groundwater level in a drilling is the
  one met on that day. `grondwaterInProfiel`, when present, is a GHG and GLG the describer estimated from the colour and
  rust stains of the soil: no measured level, and not the model of `bodem_place`.
- **A postcode** is answered for one of its addresses: `opmerkingen` names it. Ask for the house number.

## Gotchas

- **More than 2000 objects in a circle is refused**, never cut: lower `straalM` (dense cities: a few hundred metres).
- **CPT curves are not read**: give the object link.
- **Not covered:** soil pits (SFR) and GeoTOP (the 3D model).
- The BRO holds what was delivered to it, so no hit does not mean nobody ever investigated there. Point to
  https://www.broloket.nl and, for more, https://www.dinoloket.nl (TNO).
- A drilling id does not tell its register; `bodem_drilling` tries them in turn.
- No advice on foundations, building, drainage or pollution: an engineering firm does that.

## Direct API fallback

Only when the tools are unavailable (see "Data access" above). No key. BRO answers XML, PDOK JSON. Cite the BRO id and
the request URL, and attribute "Wageningen Environmental Research (2025)" for the soil map and the groundwater model
(CC BY 4.0); 255 in the model means no value.

| Need | Request |
|---|---|
| Geotechnical drillings in a circle (`radius` in km) | POST `https://publiek.broservices.nl/sr/bhrgt/v2/characteristics/searches` with JSON `{"area":{"enclosingCircle":{"center":{"lat":52.0907,"lon":5.1214},"radius":0.5}}}` |
| One drilling object | `https://publiek.broservices.nl/sr/bhrgt/v2/objects/BHR000000378640` |
| Levels of one groundwater series (CSV; also do the next request) | `https://publiek.broservices.nl/gm/gld/v1/seriesAsCsv/GLD000000013726?asISO8601=JA&filterOnStatusQualityControl=goedgekeurd,nogNietBeoordeeld,onbekend` |
| The rejected and undecided values of that series, to drop from it | `https://publiek.broservices.nl/gm/gld/v1/seriesAsCsv/GLD000000013726?asISO8601=JA&filterOnStatusQualityControl=onbeslist,afgekeurd` |
| One series with its dates and tube (GeoJSON) | `https://api.pdok.nl/tno/bro-grondwatermonitoring-in-samenhang-karakteristieken/ogc/v1/collections/gm_gld/items?f=json&bro_id=GLD000000013726` |
| Soil map at RD 140000.25,455000.25 (gives Rn44C) | `https://service.pdok.nl/tno/bro-bodemkaart/wms/v1_0?service=WMS&version=1.3.0&request=GetFeatureInfo&layers=soilarea&query_layers=soilarea&styles=&crs=EPSG:28992&bbox=140000.235,455000.235,140000.265,455000.265&width=3&height=3&i=1&j=1&info_format=application/json` |
| Ground height at the same point (m NAP) | `https://service.pdok.nl/rws/ahn/wms/v1_0?service=WMS&version=1.3.0&request=GetFeatureInfo&layers=dtm_05m&query_layers=dtm_05m&styles=&crs=EPSG:28992&bbox=140000.235,455000.235,140000.265,455000.265&width=3&height=3&i=1&j=1&info_format=application/json` |
| GHG at the same point (cm below ground) | `https://service.pdok.nl/tno/bro-model-grondwaterspiegeldiepte/wms/v2_0?service=WMS&version=1.3.0&request=GetFeatureInfo&layers=bro-grondwaterspiegeldieptemetingen-GHG&query_layers=bro-grondwaterspiegeldieptemetingen-GHG&styles=&crs=EPSG:28992&bbox=140000.235,455000.235,140000.265,455000.265&width=3&height=3&i=1&j=1&info_format=application/json` |

- Other registers: `sr/cpt/v1`, `sr/bhrg/v3`, `sr/bhrp/v2`. More than 2000 hits is a 400 with a `rejectionReason`; an
  id in the wrong register too.
- The CSV takes no period: cut it yourself. Columns are preliminary, assessed, control and unknown values: leave control
  out. The status filter only empties the assessed column, so the preliminary value of a rejected measurement stays in:
  drop every time stamp that the second request lists, and an equal preliminary value exactly one hour later (a copy
  in summer time).
- Make the WMS box tiny (0.01 m pixels): a wide box can read the neighbouring cell.
