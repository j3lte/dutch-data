# Request patterns for sources without their own skill

✅ = called live 2026-12-15 · 📄 = from official docs only (host not reachable from the dev sandbox; verify).
PDOK, RDW, ArcGIS, WFS and CSV are wrapped by `overheid_query` (see SKILL.md); the patterns below are for writing
your own requests or for the sources `overheid_query` doesn't speak (call those GET URLs with `overheid_get`). Full list
with keys/docs: `overheid_sources` (query = registry id for one source).

## PDOK — OGC API Features / WFS ✅
No key. Find the dataset's exact endpoint with `overheid_search_datasets` query `"<onderwerp>"`, org
`"nationaalgeoregister-nl"` → `toegang.endpoint`.
- Collections: `https://api.pdok.nl/kadaster/brk-bestuurlijke-gebieden/ogc/v1/collections?f=json`
- Features: `…/collections/<id>/items?f=json&limit=1000&bbox=<lon,lat,lon,lat>` (GeoJSON, WGS84; `crs=` for RD New
  `http://www.opengis.net/def/crs/EPSG/0/28992`), follow `links[rel=next]` (cursor). No `numberMatched` on PDOK.
- Filters: PDOK supports OGC API Features Part 3 + CQL2-text on the collection's `/queryables` only:
  `&filter=CASEI(naam) LIKE CASEI('%berg%')&filter-lang=cql2-text`; a non-queryable property → HTTP 400. No `skipGeometry`/`properties`.
- BAG: `https://api.pdok.nl/kadaster/bag/ogc/v2` · BGT/BRT/BRK similar. Location API: `https://api.pdok.nl/kadaster/location-api/v1`.
- Geocoding (Locatieserver): `https://api.pdok.nl/bzk/locatieserver/search/v3_1/free?q=Damrak 1 Amsterdam&fq=type:adres&rows=1&fl=weergavenaam,centroide_ll,gemeentecode,buurtcode`
  (the politie_* tools wrap this for address → buurtcode).
- WFS 2.0: `<wfs>?service=WFS&version=2.0.0&request=GetFeature&typeNames=<layer>&outputFormat=application/json&count=1000` (ArcGIS servers take `GEOJSON`).

## WMS — value at one place (GetFeatureInfo) ✅
`overheid_query` with `point` does this. By hand:
1. Layer names: `<wms>?service=WMS&request=GetCapabilities` (`<Name>` of a `<Layer queryable="1">`).
2. `GetFeatureInfo` on a tiny box around the point: 101×101 pixels, `i=50&j=50`, 1 mm per pixel (box = x/y ± 0.0505 m),
   `crs=EPSG:28992`, `info_format=application/json`.

In degrees (`CRS:84`, `EPSG:4326`) MapServer reads `BBOX` with 6 decimals: put the edges on whole micro-degrees, ask
201×201 pixels and take `i`/`j` of the pixel that holds the point. Use RD when you can.

The server answers for a pixel, not a point. With a larger pixel it returns neighbouring objects or cells, or a value
resampled from several. Example (AHN ground height, m NAP, at RD 140000.25,455000.25):
`https://service.pdok.nl/rws/ahn/wms/v1_0?service=WMS&version=1.3.0&request=GetFeatureInfo&layers=dtm_05m&query_layers=dtm_05m&styles=&crs=EPSG%3A28992&bbox=140000.1995%2C455000.1995%2C140000.3005%2C455000.3005&width=101&height=101&format=image%2Fpng&info_format=application%2Fjson&feature_count=50&i=50&j=50`
→ `value_list` 2.036299944. No feature = no data there, not 0; so is a code such as -9999.

## RDW — Socrata SODA ✅
`https://opendata.rdw.nl/resource/<4x4>.json` · no key (an app token raises the rate limit). 4x4 id = `toegang.tabel`.
SoQL does filtering and aggregation server-side in one call:
- `?kenteken=AB123C` (exact field match, kenteken without dashes, uppercase)
- `?$select=merk,count(*) as n&$where=datum_eerste_toelating>'20240101'&$group=merk&$order=n DESC&$limit=10`
Main datasets (ids from the catalog ✅): Gekentekende voertuigen `m9d7-ebf2`, brandstof `8ys7-d773`, assen `3huj-srit`, keuringen `vkij-7mwc` — all via `overheid_search_datasets` org `"opendata-rdw-nl"`.
`overheid_query` dataset `"m9d7-ebf2"` takes the 4x4 id directly (any case), but vehicles, fleet counts, APK and parking belong to the `rdw_*` tools: use `overheid_query` on RDW only for other sets.

## ArcGIS FeatureServer (municipal hubs) ✅
`<…/FeatureServer/0>/query?where=1=1&outFields=*&f=geojson&resultRecordCount=2000&resultOffset=0` ·
`maxRecordCount` (often 1000-2000) caps a page; `exceededTransferLimit` means more. Counts: `&returnCountOnly=true` · stats: `&outStatistics=[{"statisticType":"count","onStatisticField":"OBJECTID","outStatisticFieldName":"n"}]&groupByFieldsForStatistics=<veld>`.

## Officiële publicaties — SRU 2.0 ✅
Gemeenteblad, Provinciaal blad, Waterschapsblad, Staatscourant, Staatsblad, permit announcements: use the `bekendmakingen_*` tools (skill `bekendmakingen`); call the SRU with `overheid_get` only for what they lack (it shares their throttle).
`https://repository.overheid.nl/sru?query=<CQL>&maximumRecords=50&startRecord=1` (XML).
CQL: `c.product-area==officielepublicaties AND w.publicatienaam==Gemeenteblad AND dt.creator=="Utrecht" AND cql.textAndIndexes="parkeren"`;
Keep notices about private persons out: end every record or count query with the `NOT dt.type …` clauses of the `bekendmakingen` skill (Direct API fallback: older Staatscourant records carry an old label such as "Gerechtelijke aankondigingen | …" next to the rubriek).
`sortBy` only inside the CQL (`… sortBy dt.modified/sort.descending`). Kamerstukken full text: the tk_* full-text tool
(skill tweede-kamer; Eerste Kamer as chamber: ~66 000 publications with `dt.creator=="Eerste Kamer der Staten-Generaal"`).
Enacted law: `w.publicatienaam==Staatsblad AND cql.textAndIndexes="betaalbare huur"` (search the law's title; a dossier
number matches unrelated decrees). Sending `Accept: application/json` returns JSON instead of XML (the manual calls
JSON support limited). Limits: `maximumRecords` ≤ 1000, `startRecord` 1-based and < 10 000 (deeper → immediate 504:
narrow by date), "fair use" without numbers and no rate-limit headers (30 quick requests were all served); the service
has outages of minutes (timeouts, 500/504 on every query) — retry later.

## Wetten (BWB) — SRU ✅
`https://zoekservice.overheid.nl/sru/Search?x-connection=BWB&operation=searchRetrieve&version=1.2&query=overheidbwb.titel any "omgevingswet"&maximumRecords=10`
→ record: `dcterms:identifier` (BWBR…), `dcterms:title`, `dcterms:type` (wet, amvb, ministeriele-regeling),
`overheidbwb:locatie_toestand` (XML of the current version in repository.officiele-overheidspublicaties.nl).
Read it at `https://wetten.overheid.nl/<BWB-id>`; a Juriconnect reference from a ruling (`jci1.31:c:BWBR…&artikel=…`)
resolves at `https://wetten.overheid.nl/<jci-id>` (send a browser User-Agent: curl's default gets no answer).
Lokale regelgeving: `x-connection=cvdr` ✅.

## Rechtspraak ✅
Use the rechtspraak_* tools (skill `rechtspraak`): they resolve courts/areas, throttle to the 10 requests/s limit
and cap downloads. Raw: index `https://data.rechtspraak.nl/uitspraken/zoeken?max=100&return=DOC&subject=<rechtsgebied-uri>&date=2026-01-01&date=2026-12-31`
(Atom; ECLI + court + date + summary per entry; `max=0` = count only), document `https://data.rechtspraak.nl/uitspraken/content?id=<ECLI>`.
No full-text search. Details: `rechtspraak/references/api.md`.
Judges (functions, nevenfuncties, rulings per judge): openrechtspraak.nl (Open State Foundation, JSON), via the
rechtspraak_* judge tools; details in the rechtspraak skill's references.

## Luchtmeetnet ✅
Air quality questions: use the `lucht_*` tools (skill `luchtmeetnet`); call the API with `overheid_get` only for what they
lack (for example `/components`). `overheid_get` shares the throttle of the `lucht_*` tools.
`https://api.luchtmeetnet.nl/open_api` · no key · 100 requests / 5 min (fair use) · paged (`page`, `pagination.last_page`;
25 stations, 100 `/lki` rows or 1 000 `/measurements` rows per page).
`/stations?page=1` · `/stations/<NL…>` · `/measurements?station_number=NL10418&formula=NO2&start=<ISO>Z&end=<ISO>Z` · `/lki?station_number=…`
· `/concentrations?formula=NO2&latitude=…&longitude=…` (model, now and ~20 h ahead).
- Times are UTC with a `Z`; `timestamp_measured` is the END of the hourly mean. A bare date is a 400.
- **More than 7 days per request:** 302 to `iq.luchtmeetnet.nl/open_api/measurements?…` with the start moved to end − 7 days
  (the older part is silently missing). Without `start`: the last 7 days.
- **All API data is unvalidated.** Validated hourly values: https://data.rivm.nl/data/luchtmeetnet/ (RIVM, previous years).
- Attribution is required: "bron: www.luchtmeetnet.nl".

## KNMI Data Platform 📄 (auth checked live)
`https://api.dataplatform.knmi.nl/open-data/v1/datasets/<dataset>/versions/<v>/files` (list) → `…/files/<name>/url` (temporary download URL).
Needs a personal key, which dutch-data does not support (yet): `overheid_get` gets 401. The files are NetCDF/HDF5 (not text).
Header `Authorization: <key>` (no "Bearer"). No key → 401; the anonymous shared key from the docs page returned 429
"Rate Limit Exceeded" on 2026-12-15 (everyone shares its quota): register a free personal key. Daily station data:
dataset `etmaalgegevensKNMIstations` (check the catalog at dataplatform.knmi.nl). Time series per point: EDR API (separate key).

## Rijkswaterstaat WaterWebservices (DD-API 2.0) ✅
The old host `waterwebservices.rijkswaterstaat.nl` (`…_DBO` paths) is switched off (404). Call these with `overheid_get`:
`url` = `https://ddapi20-waterwebservices.rijkswaterstaat.nl/` + the path, `body` = the JSON (a body makes it a POST).
Keep periods short (a day of 10-minute values for one location is ~130 KB; replies over 512 KB are refused). The
full catalog (7.5 MB; 1.6 MB with only `Grootheden` and `Compartimenten`) is too big for `overheid_get`: use a known
location code (below), or from a shell write it to a file with the CLI's `--full` and read parts of it with `jq`:
`dutch-data overheid get <url> --body '<json>' --full > /tmp/catalogus.json`.
- `METADATASERVICES/OphalenCatalogus` (`{"CatalogusFilter":{"Grootheden":true,"Compartimenten":true}}`) → `LocatieLijst`
  (2 492 locations; `Code` is a name such as `hoekvanholland`, `lobith.bovenrijn.haven`; `Lat`/`Lon` ETRS89), `AquoMetadataLijst`.
- `ONLINEWAARNEMINGENSERVICES/OphalenLaatsteWaarnemingen`:
  `{"LocatieLijst":[{"Code":"hoekvanholland"}],"AquoPlusWaarnemingMetadataLijst":[{"AquoMetadata":{"Compartiment":{"Code":"OW"},"Grootheid":{"Code":"WATHTE"}}}]}`
- `ONLINEWAARNEMINGENSERVICES/OphalenWaarnemingen` (period):
  `{"Locatie":{"Code":"hoekvanholland"},"AquoPlusWaarnemingMetadata":{"AquoMetadata":{"Compartiment":{"Code":"OW"},"Grootheid":{"Code":"WATHTE"}}},"Periode":{"Begindatumtijd":"2026-12-14T00:00:00.000+01:00","Einddatumtijd":"2026-12-14T01:00:00.000+01:00"}}`
Answers carry `"Succesvol":true` and `WaarnemingenLijst`.

## DUO ✅
Covered by the `duo_*` tools (skill `duo`); use these patterns only for what they lack. No key, CC BY. CKAN with datastore:
- `https://onderwijsdata.duo.nl/api/3/action/package_search?rows=200` → datasets and resource ids.
- `…/datastore_search?resource_id=<id>&filters={"GEMEENTENAAM":"ENSCHEDE"}&limit=100` → rows; `-1` = 1 to 4 people.

## OpenBesluitvorming (formerly Open Raadsinformatie) ✅
`api.openraadsinformatie.nl` is offline; openraadsinformatie.nl now opens OpenBesluitvorming. Covered by the `raad_*` tools (skill `raadsinformatie`: `raad_search`, `raad_document`, `raad_sources`); use these patterns only for what they lack. No key, JSON:
- `https://openbesluitvorming.nl/api/search?query=laadpalen&organization=utrecht&sort=date_desc&offset=0` →
  `{results[], totalCount (estimate), hasMore}`; `sort` = `date_desc|date_asc|title_asc|relevance`; `limit` 1-100 (default 24), page with `offset` while `hasMore`.
- `/api/sources?implemented=true` → 336 source keys (case-sensitive: `utrecht`, `provincie-utrecht`); `/api/stats`
  (6.6 M documents, 309 gemeenten, 8 provincies, 13 waterschappen).
- `/api/entities/<entityId>` → `title, organization, date, markdownText, pdfUrl, sourceUrl, meetingId`.

## Woo-publicaties (open.overheid.nl) ✅
Covered by the `woo_*` tools (skill `woo`: `woo_search`, `woo_document`); use these patterns only for what they lack. No key, CC0.
- `https://open.overheid.nl/overheid/openbaarmakingen/api/v0/zoek?zoektekst=stikstof&aantalResultaten=10&start=0` → `{totaal, resultaten[], filters}`;
  `aantalResultaten` 10, 20 or 50, `start` = 0-based offset. An unknown parameter (`q`) is ignored.
- Filters `organisatie`, `informatiecategorie`, `documentsoort`, `thema` take the exact value from `filters`; encode a comma
  twice (`%252C`). `publicatiedatumVan`/`Tot` are dd-mm-yyyy; `sort=publicatiedatum` is newest first.
- `/zoek/<id>` → one record with `versies[].bestanden[]`; `/documenten/<id>` → its PDF (`oep-…` records: an HTML page, take the file url of the record).

## RIVM health figures (StatLine) ✅
Covered by the `rivm_*` tools (skill `rivm`); other RIVM tables work with `cbs_query`. No key, CC BY 4.0.
- `https://dataderden.cbs.nl/ODataCatalog/Tables?$format=json&$filter=Catalog eq 'RIVM'` → the RIVM tables.
- `https://dataderden.cbs.nl/ODataApi/OData/<table>/TypedDataSet`: filter on dimensions only; `eq` needs the key with its
  padding, and `$filter`/`$orderby` on a measure are silently ignored.

## TenderNed (aanbestedingen) ✅
Covered by the `tenderned_*` tools (skill `tenderned`); use these patterns only for what they lack. Experimental, undocumented API.
`https://www.tenderned.nl/papi/tenderned-rs-tns/v2/publicaties?page=0&size=100&publicatieDatumVanaf=2026-12-01` →
`{content[], totalElements, totalPages}` (Spring paging, newest first, ~148 000 publications). Per item: `publicatieId,
publicatieDatum, typePublicatie, aanbestedingNaam, opdrachtgeverNaam, sluitingsDatum, procedure, typeOpdracht, europees`.

## Algoritmeregister ✅
Covered by the `algoritmes_*` tools (skill `algoritmeregister`); use these patterns only for what they lack. Undocumented JSON API, no key.
`POST https://algoritmes.overheid.nl/api/algoritme/NLD` with `{"page":1,"limit":10,"searchtext":"fraude","organisationtype":"gemeente"}` (`overheid_get` with `body`) →
`{results[], total_count, filter_data}`: `results` are full records (~12 KB each, newest registered first), `filter_data` the facet counts of the filtered set. One record:
`GET /api/algoritme/NLD/<lars>`. Filter values are exact and case-sensitive (`organisation` is an org id such as `gm0344`).

## Rijksfinanciën (rijksbegroting, subsidies) ✅
Covered by the `rijksfin_*` tools (skill `rijksfinancien`); use these patterns only for what they lack. Keyless, CC0, 50 requests/s.
`https://www.rijksfinancien.nl/open-data/api/json/budgettaire_tabellen?year=2025&phase=OWB&chapter=X` → flat array of rows
(`jaar, fase, hoofdstuk_nummer, artikel_nummer, vuo, bedrag` x € 1 000, plus names per level); `year` and `phase` required, a
missing year is 404 with `[]`, an unknown `phase` means no filter. Instruments (realisatie, whole euros):
`…/v2/financiele_instrumenten/{regelingen|hoofdstukken|artikelen}?jaar=2024&sort=amount%20desc` → `{total, total_results, result[{id, titel, bedrag}]}`
(parameter `jaar`, not `year`; `limit` under 25 is ignored); drill-down `…/v2/financiele_instrumenten?referrer=ontvanger&referrer_id=<lower-case name>&type=regeling&jaar=2024`.
Lists of ontvangers hold private persons, unmarked: use `rijksfin_instruments`, which leaves names that look like a person's out.

## Catalog bronhouder filter
`authority` is an untokenized, case-sensitive URI (`http://standaarden.overheid.nl/owms/terms/Kiesraad`): use wildcards,
`fq=authority:(*Kiesraad*)` (39) — `authority:(kiesraad)` matches nothing. The `author` filter of
`overheid_search_datasets` / `overheid_route` builds this for you.
Kiesraad's election results sit under organization `data-overheid-nl`, not `kiesraad`.

## BRO (soil and groundwater)
Use the `bodem_*` tools (skill `bodem`, which lists the requests): `bodem_place` for the soil map, the groundwater model
and the height of the ground, a building or a tree at a point, `bodem_geotop` for the layers of TNO's model GeoTOP
and `bodem_regis` for the hydraulic conductivity per layer in its model REGIS II (mind the `voorwaarden` of both),
`bodem_resistivity` for fresh, brackish or salt groundwater along a well (formatieweerstand),
`bodem_pointcloud` for the download links of the AHN point cloud (LAZ), the others for
measurements. `overheid_get` on `publiek.broservices.nl` or
`service.pdok.nl` only for what they don't cover.

## Not open / key required
Omgevingswet and old plans (DSO-LV, Ruimtelijke plannen: two free keys; skill `omgevingswet`), the BAG API of the Kadaster with the history of addresses and buildings (one free key; skill `kadaster`), BRP (persons), CBS microdata, KVK API (paid), DNB Statistics API (free registration), developer.overheid.nl API register (free key, `X-Api-Key`), KNMI (free personal key; shared anonymous key often 429).
`overheid_get` sends no key, so the keyed APIs answer 401/403 through it; use their keyless alternative (`let`/`sleutel` in `overheid_sources`) where there is one.
