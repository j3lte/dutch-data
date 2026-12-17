# Recipes

Verified live 2026-12-15. First the tool calls for common questions, then raw OData for anything the tools don't
cover. Raw queries go through `politie_raw` (encoding, trimming, row cap, Feed); without tools, prefix the path with
`https://dataderden.cbs.nl/ODataApi/OData/` and add `$format=json`.

Mind the padding (`'NL01  '`, `'1.1.1 '`, `'WK0363AB  '`) and use only `eq`/`or`/`startswith` (see api.md).

## Tool calls

| Question | Calls |
|---|---|
| "Is woninginbraak in Utrecht gestegen?" | `politie_trend` regions `"Utrecht"`, category `"woning"`, perInhabitant true; for this year so far `politie_year_to_date` regions `"Utrecht"`, category `"woning"` |
| "Veiligste gemeente van Gelderland" | `politie_ranking` within `"Gelderland"`, period `"2025"`, perInhabitant true, ascending true (minInhabitants 5000 by default) |
| "Hoeveel fietsendiefstal in mijn buurt?" | `politie_address` location `"<adres>"` → buurt code → `politie_crimes` regions `"<BU…>"`, category `"1.2.3"`, period `"laatste:12"` |
| "How safe is this address?" | `politie_neighbourhood_profile` location `"<adres>"` (one call: buurt/wijk/gemeente per 1000 over the same 12 months, top crimes, overlast, wijkagent) |
| Verwarde personen per provincie | `politie_ranking` level `"provincie"`, dataset `"overlast"`, category `"E33"`, period `"2025"`, perInhabitant true |
| Prio 1 response in a gemeente over time | `politie_response_times` regions `"Tholen"`, period `"2020..2025"` (the % is recomputed from the buckets) |
| Slowest gemeenten | `politie_ranking` dataset `"reactietijd"`, topic `"relatief"`, period `"2025"`, ascending true (minBase 20 meldingen) |
| Ophelderingspercentage | `politie_clearance` regions `"NL01,RE05"`, period `"2019..2023"` (null from October 2024: hidden by the police) |
| Biggest risers | `politie_ranking` category `"woning"`, period `"2025"`, compareTo `"2024"`, minBase 50 |
| Buurten of a gemeente on a map | `politie_geojson` level `"buurt"`, within `"Utrecht"`, category `"woning"`, period `"2025"`, perInhabitant true, maxFeatures 150 |
| Wanted persons near a city, still open | `politie_wanted` near `"Eindhoven"`, radiusKm 10, openOnly true → `politie_case` uuid `"<uuid>"` for the full text |
| Which wijk is "centrum" in Utrecht? | `politie_find_region` query `"centrum"`, level `"wijk"`, gemeente `"Utrecht"` |
| When are new figures published? | `politie_table_info` table `"47013NED"` (`volgendeUpdate`) |

## Crime (47013 gemeente/regio, 47015 woonplaats)

```
# Several regions × types × one year in 1 call (4 rows)
politie_raw table "47013NED", params {
  "$filter": "(RegioS eq 'GM0363' or RegioS eq 'GM0599') and (SoortMisdrijf eq '1.1.1 ' or SoortMisdrijf eq '1.2.3 ') and Perioden eq '2025JJ00'",
  "$select": "RegioS,SoortMisdrijf,GeregistreerdeMisdrijven_1" }

# All gemeenten for ranking (342 rows; sort client-side, $orderby is ignored) — or politie_ranking
politie_raw table "47013NED", limit 400, params {
  "$filter": "startswith(RegioS,'GM') and SoortMisdrijf eq '1.1.1 ' and Perioden eq '2025JJ00'",
  "$select": "RegioS,GeregistreerdeMisdrijven_1" }

# Monthly series: OR-ed eq list, never ge/le
…and (Perioden eq '2026MM01' or Perioden eq '2026MM02' or … or Perioden eq '2026MM11')

# Yearly series: substringof on the period type is fine as the only period condition
…and substringof('JJ',Perioden)

# Woonplaats lookup + data
politie_raw table "47015NED", entity "Plaatsen", params {"$filter": "substringof('zwolle',tolower(Title))"}   → WP1182
politie_raw table "47015NED", params {"$filter": "Plaatsen eq 'WP1182' and SoortMisdrijf eq '0.0.0 ' and Perioden eq '2025JJ00'"}
```

## Wijken & buurten (47018 years, 47022 months, 47024 overlast)

```
# Find codes: WijkenEnBuurten entity supports $filter (GeoDetail, no full list in DataProperties) — or politie_find_region
politie_raw table "47022NED", entity "WijkenEnBuurten", limit 200, params {"$filter": "Municipality eq 'GM0344' and startswith(Key,'WK')", "$select": "Key,Title"}
politie_raw table "47022NED", entity "WijkenEnBuurten", params {"$filter": "substringof('jordaan',tolower(Title))", "$select": "Key,Title,Municipality"}

# All buurten of a gemeente, one year (518 rows for Amsterdam)
politie_raw table "47018NED", limit 600, params {
  "$filter": "startswith(WijkenEnBuurten,'BU0363') and SoortMisdrijf eq '0.0.0 ' and Perioden eq '2025JJ00'",
  "$select": "WijkenEnBuurten,GeregistreerdeMisdrijven_1" }

# All ~14 800 buurten nationally → > 10 000 rows → ODataFeed (pages of 10 000, odata.nextLink) — or politie_ranking level "buurt"
politie_raw table "47018NED", feed true, limit 10000, params {
  "$filter": "startswith(WijkenEnBuurten,'BU') and SoortMisdrijf eq '1.1.1 ' and Perioden eq '2025JJ00'",
  "$select": "WijkenEnBuurten,GeregistreerdeMisdrijven_1" }

# Titles for the rows you show only
politie_raw table "47018NED", entity "WijkenEnBuurten", params {"$filter": "(Key eq 'BU0363AD01' or Key eq 'BU0363TC03')", "$select": "Key,Title"}
```

## Overlast, reactietijd, ophelderingen

```
# Verwarde personen per provincie
politie_raw table "47021NED", params {
  "$filter": "startswith(RegioS,'PV') and Overlast eq 'E33   ' and Perioden eq '2025JJ00'",
  "$select": "RegioS,GeregistreerdeOverlast_1" }

# Prio 1 for all gemeenten (a filter on Totaal_2 is ignored → threshold client-side)
politie_raw table "47008NED", limit 400, params {
  "$filter": "startswith(RegioS,'GM') and Perioden eq '2025JJ00'",
  "$select": "RegioS,Totaal_2,Reactietijd0Tot15MinutenRelatief_1" }

# Ophelderingspercentage NL per year (null from 2024 on: hidden by the police)
politie_raw table "47025NED", params {
  "$filter": "RegioS eq 'NL01  ' and SoortMisdrijf eq '0.0.0 ' and substringof('JJ',Perioden)",
  "$select": "Perioden,Ophelderingen_4,Ophelderingen_5" }
```

## Metadata

```
politie_tables                                         # catalog: id, titel, frequentie, periode, gewijzigd
politie_table_info table "<id>"                        # dimensions, topics, latest period, next update
politie_methodology table "<id>", section 1            # TableInfos Description: "Wanneer komen er nieuwe cijfers?"
politie_raw table "<id>", entity "DataProperties"      # dimension + topic keys
politie_raw table "<id>", entity "Perioden", limit 300  # latest period = max MM key
```
