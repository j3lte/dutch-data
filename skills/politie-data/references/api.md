# API behaviour and limits

data.politie.nl is an Angular viewer; its `Cbs.Settings.js` points everything at `dataderden.cbs.nl`
(CBS "derden" platform, catalog `Politie`). Public, no auth, OData **v3** (`$format=json`, `odata.nextLink`,
`substringof`, no `$apply`).

| Endpoint | Use |
|---|---|
| `https://dataderden.cbs.nl/ODataCatalog/Tables?$filter=Catalog eq 'Politie'` | list of the 12 tables (`Identifier`, `Modified`, `RecordCount`, …) |
| `https://dataderden.cbs.nl/ODataApi/OData/<id>/…` | interactive queries, ≤ 10 000 rows |
| `https://dataderden.cbs.nl/ODataFeed/OData/<id>/…` | bulk, same entities, pages of 10 000 via `odata.nextLink` (`$skip`) |
| `…/<id>/TableInfos` | title, `Modified`, `Description` (methodology, "Wanneer komen er nieuwe cijfers?"); `politie_methodology` section 1 toelichting, 2 definities en verklaring van symbolen, 3 koppelingen, 4 bronnen en methoden, 5 meer informatie |
| `…/<id>/DataProperties` | dimensions + topics (`Key`, `Type`, `Unit`, `Datatype`) |
| `…/<id>/<Dimension>` | code list (`Key`, `Title`) |
| `…/<id>/TypedDataSet` | the data (numbers typed; `UntypedDataSet` gives padded strings) |
| `…/<id>/CategoryGroups` | groups of a dimension's codes |

Portal link for citing: `https://data.politie.nl/#/Politie/nl/dataset/<id>/table`.
CSV download (`CsvDownloadDerden`) returns 404 — use the Feed (`politie_raw` feed true).

## Verified 2026-12-15 (live probes)

| Thing | Behaviour |
|---|---|
| Row cap (ODataApi) | result > 10 000 rows → **HTTP 500** "redefine your query so that it returns less than 10000 records". `$top=10000` ok, `10001` → 500. Unfiltered big tables fail even with `$select` |
| `$skip` | ODataApi → HTTP 500 "only available on the ODataFeed". Feed pages via `odata.nextLink` |
| `$orderby` | **silently ignored** (rows come in ID order: category, region, period). Sort client-side |
| `$count` / `$inlinecount` | `TypedDataSet/$count` returns the table total and **ignores `$filter`**; `$inlinecount` returns nothing |
| `$apply` | not supported (treated as unfiltered → row-cap error) |
| `eq`, `or`, `and` across fields | work. A 179-term OR list on `Perioden` works (~6 KB URL) |
| **Two comparisons on one field** | **only the first is applied**: `Perioden ge '2025MM08' and Perioden le '2025MM10'` → 16 rows (everything ≥ 2025MM08); reversed → everything ≤. Also `RegioS ge X and RegioS le X`. Parenthesised ranges inside `or` sometimes → HTTP 500 "Object reference not set" |
| `startswith`/`substringof` | fine on geo keys (`startswith(RegioS,'GM')`, `startswith(WijkenEnBuurten,'BU0363')`) and on code-list `Title`; `startswith(Perioden,'2025')` alone → HTTP 500 |
| Filters on topics | **silently ignored** (`Totaal_2 ge 1000`, `Totaal_2 eq 421`, `Ophelderingen_4 ne null` all return every row). Only dimension filters apply; threshold client-side |
| Errors | plain-text body, HTTP 500 for everything (row cap, bad syntax, server bug) |
| Latency | 0.35–0.7 s per filtered call; Feed page of 10 000 rows ≈ 1.5 s |

## Gotchas

- **Padding.** Dimension keys are fixed-width and right-padded: `RegioS`/`Plaatsen`/categories 6 chars
  (`'NL01  '`, `'RE05  '`, `'0.0.0 '`, `'E33   '`, `'2.6.10'`), `WijkenEnBuurten` 10 (`'GM0363    '`,
  `'WK0363AB  '`). Unpadded `eq` → empty result without error. `startswith` needs no padding.
- **Periods** are strings: `2025MM03` (month), `2025JJ00` (year, only for complete years), `2014HJ01`
  (half-year, old tables). Monthly tables carry JJ rows too, except 47022NED (months only; use 47018NED
  for wijk/buurt years). `Status` is always `Definitief` despite revisions.
- **Geo indeling**: 47013/47021 use gemeenten per 1-1-2026 for all years; wijk/buurt tables use the 2026
  indeling; 47008 (reactietijd) uses the indeling *of that year* (old gemeenten like Aalburg have nulls
  after merging). Titles disambiguate: `Utrecht (gemeente)`, `Utrecht (PV)`, `Hengelo (O.)`, `Amsterdam (RE)`.
  `'s-Gravenhage (gemeente)` = Den Haag.
- **RegioS mixes levels**: `NL01`, `LD..` landsdeel (+`LDG4` West excl. G4), `PV..` provincie, `GM....`
  gemeente, `RE..` politie-eenheid, plus `..99` "Niet in te delen" and `GM0998` Buitenland.
- `WijkenEnBuurten` is a **GeoDetail**: no full code list in DataProperties, but the entity supports
  `$filter` (`Municipality eq 'GM0363'`, `substringof('jordaan',tolower(Title))`).
- 47015NED's `Plaatsen` (woonplaats, `WP....`) is typed as a plain `Dimension`, not geo.
- `null` = unknown/secret/not applicable (`.` in the portal). Monthly counts for small categories are
  often null; never treat as 0.
- **Ophelderingen** (47025NED) are null from October 2024 on ("technische problemen", hidden). The
  percentage is ophelderingen ÷ misdrijven *of the same period* (may concern older crimes).
- Since July 2018 linked offences are registered separately (+~1 % total; big jumps for huisvredebreuk,
  wapenhandel, drugshandel, belediging). Since May 2020 WhatsApp-fraude via internetaangifte.
- 47018/47024 have `Gemeentenaam`/`SoortRegio` string topics: blank on wijk/buurt rows.
- Release rhythm: 15th of the month for monthly tables; 47025 quarterly; 47002/47003/47004/47005 stopped in 2018.

## Efficiency rules

1. Filter every dimension with `eq` (or `startswith` on geo prefixes) so the result stays ≤ 10 000 rows;
   one call can carry many regions × categories × periods via OR lists.
2. `$select` only the topics you use (`GeregistreerdeMisdrijven_1` alone halves the payload).
3. Use `JJ00` year rows instead of summing 12 months; use 47018 (yearly) instead of 47022 for wijk/buurt years.
4. Cache code lists (they change monthly at most); fetch `WijkenEnBuurten` titles by key only for rows you show.
5. Need > 10 000 rows (e.g. all ~14 800 buurten)? Go straight to ODataFeed with the same filter (the data tools
   fall back to it themselves; `politie_raw` needs feed true).
6. Don't use `$count`, `$orderby`, ranges or topic filters — they are silently ignored.
