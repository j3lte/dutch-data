# Other sources: api.politie.nl, CBS population/hierarchy, PDOK

All verified live 2026-12-15. All are public and need no key.

## api.politie.nl (live police content)

| Endpoint | Use | Paging |
|---|---|---|
| `v5/gezocht[?types=…]` | opsporingsberichten, getuigenoproepen, nationale opsporingslijst, eigenaar gezocht (~4 300) | `maxnumberofitems` ≤ 25, `offset` = multiple of it; `iterator.total` |
| `v5/gezocht/<type>` | same, one type | ″ |
| `v5/vermist[?types=vermiste-kinderen\|vermiste-volwassenen\|ongeidentificeerde-personen]` | missing / unidentified persons (~275) | ″ |
| `v5/gezocht-zaak?uid=` / `v5/vermist-zaak?uid=` | one case: `content blokken` (HTML), `signalementen` | – |
| `v5/urgentpolitiebericht` | urgent message; **204 No Content** when there is none | – |
| `v4/nieuws` | news; `query` (server-side), `fromdate`/`todate` `YYYYMMDD`, `lat`/`lon`/`radius` | ≤ 25 per page, `iterator.last` |
| `v4/wijkagenten?lat&lon&radius` | wijkagenten with `werkgebied` + `werkgebiedpolygoon` (GeoJSON string) | radius widens itself up to 25 km |
| `v4/politiebureaus?lat&lon&radius` / `v4/politiebureaus/all` | stations: address, `openingstijden` (HTML) | `/all`: offset multiple of 100 |

Pitfalls:
- `radius` must be **0.5, 2.0, 5.0, 10.0 or 25.0**. Any other value (1, 3, 50) is silently ignored, so you get
  the whole country (`total` 4265). The tools round radiusKm up to the next allowed value.
- `query` on v5 gezocht/vermist is **ignored** (same total). `politie_wanted`/`politie_missing` filter client-side
  (search, scans 200 items; `gescand` says how many) — narrow with type + near/radiusKm first.
- `maxnumberofitems` > 25 or an offset that isn't a multiple of it → HTTP 400 (HTML error page).
- v4 gezocht/vermist and `v4/nieuws/lokaal` → 500/204: use v5 / `v4/nieuws` with lat/lon.
- Docs say v5 needs an `x-api-key`. In practice it answers without one. A 403 comes from the CDN's User-Agent
  filter first (browser-like or unfamiliar User-Agents are refused): retry with `dutch-data/<version>
  (+https://github.com/j3lte/dutch-data)` or curl's default before concluding a key is required.
- Items are large (full HTML). The tools trim to titel/type/delict/plaats/datum/url and a 280-character intro;
  `politie_case` gives one case's full text.
- `opgelost` is a string `"true"`/`"false"` (the tools return a boolean).
- `politie_case` returns the full text and `signalementen` (descriptions, without images).
- Wijkagenten: `verantwoordelijk: true` marks those whose `werkgebiedpolygoon` contains the address; the rest are
  nearby, by distance. Politiebureaus carry notes such as "alleen op afspraak" (by appointment only).
- Pages beyond `iterator.total` still answer 200 with an empty list and `last: false`: stop on `total`, not `last`.

## CBS StatLine: population + gebiedsindeling

Fetched by the politie tools themselves (CBS OData v4, the same tables the `cbs-data` skill uses; cached). Newest
tables are picked from the catalog, so a new year needs no code change.

| Table | Use |
|---|---|
| `03759ned` Bevolking op 1 januari | measure `M000352` per `RegioS` (GM/PV/LD/NL) and year, totals for sex/age/burgerlijke staat |
| Kerncijfers wijken en buurten (newest + previous) | `T001036` inwoners per `WijkenEnBuurten`. Same indeling as the politie wijk/buurt tables |
| Gebieden in Nederland (newest, not a future preliminary year) | gemeente → landsdeel, provincie, veiligheidsregio and **politie-eenheid (`RE0001`)** in one call |

- Politie-eenheid comes from CBS `RE0001`; it equals the union of veiligheidsregio's (RE03 = VR09+14+25 etc.).
- Rates use the population of the period's year, in today's borders: for a year before a herindeling the
  inwoners of the gemeenten of then are summed (Dijk en Waard 2021 = Heerhugowaard + Langedijk). After a split
  gemeente its receivers take the first year in today's borders. Eenheid, provincie and landsdeel are summed over
  today's gemeenten. Wijk/buurt always use 1-1-2026.
- Buurt populations are rounded to 5. Shopping or station buurten have 0–500 inhabitants, so their rates are
  meaningless. Rankings drop areas below minInhabitants (default 500 wijk/buurt, 5000 gemeente).

## PDOK

| Service | Use |
|---|---|
| `api.pdok.nl/bzk/locatieserver/search/v3_1/free` | geocode: `q`, `fq=type:adres AND huisnummer:N AND straatnaam:"X"`, `fl=…,centroide_ll,gemeentecode,wijkcode,buurtcode` |
| `…/v3_1/reverse?lat&lon&type=adres` | nearest address (+ wijk/buurt codes) for a coordinate |
| `service.pdok.nl/cbs/gebiedsindelingen/<year>/wfs/v1_0` | `gemeente|provincie|landsdeel` `_gegeneraliseerd` polygons and `_labelpoint`; `statcode`, `statnaam` (current year: 2026) |
| `service.pdok.nl/cbs/wijkenbuurten/<year>/wfs/v1_0` | `wijkenbuurten:buurten|wijken` polygons; filter `gemeentecode` (a year behind: 2025 in December 2026; an unpublished year is HTTP 404, `politie_geojson` finds the newest itself) |

- WFS: `outputFormat=application/json&srsName=EPSG:4326&propertyName=…`, filter as FES XML
  `<Filter><PropertyIsEqualTo><PropertyName>gemeentecode</PropertyName><Literal>GM0363</Literal>…`.
  All gemeenten ≈ 2 MB, Amsterdam's 519 buurten ≈ 2 MB raw. `politie_geojson` rounds coordinates (precision,
  default 3 decimals ≈ 100 m), drops vertices closer than one step and returns at most maxFeatures (default 50,
  highest values first): 50 features ≈ 30–100 KB, Utrecht (PV) ≈ 35 KB, all 342 gemeenten ≈ 600 KB; precision 4 ≈ 10 m.
  Amsterdam has ~520 buurten: raise maxFeatures (max 600) to map them all.
- Free-text geocoding is fuzzy. "Oudegracht 100 Utrecht" matched Alkmaar until straatnaam, huisnummer and
  woonplaats were constrained in `fq`. Postcode docs carry no wijk/buurt codes, so query `type:adres` with
  `postcode:3511AB`. The tools mark fuzzy fallbacks as `benadering: true`.
- Wijk/buurt boundaries are 2025 and the politie data uses the 2026 indeling: a few changed codes have no value.
