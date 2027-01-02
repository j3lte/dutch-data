# CBS open data APIs: behaviour, limits, efficiency

All verified live 2026-12-15. Public, no key, no gzip (responses are plain JSON). Everything below is reachable with
`cbs_raw`; the other tools handle it for you.

## Endpoints

| API | Base | Use |
|---|---|---|
| v4 (CCB) | `https://datasets.cbs.nl/odata/v1/CBS/<id>` | **default**: `Observations`, `Dimensions`, `<Dim>Codes`, `<Dim>Groups`, `MeasureCodes`, `MeasureGroups`, `Properties` |
| v4 catalog | `https://datasets.cbs.nl/odata/v1/CBS/Datasets` | 4 939 datasets (nl only); `Identifier, Title, Modified, Status, ObservationCount` |
| v3 | `https://opendata.cbs.nl/ODataApi/OData/<id>` (≤10 000 rows) · `…/ODataFeed/OData/<id>` (paged) | `TypedDataSet`, `DataProperties`, `<Dim>`, `CategoryGroups`, `TableInfos` |
| v3 catalog | `https://opendata.cbs.nl/ODataCatalog/Tables` | 6 013 tables incl. ~1 000 English (`…ENG`); has `ShortTitle, Period, Frequency` |
| derden (v3) | `https://dataderden.cbs.nl/…` same layout | third-party catalogs (Politie: 12 tables) |
| `odata4.cbs.nl` | — | old v4 host, times out; don't use |

`cbs_search_tables` searches the v3 catalog (better fields, English); the data tools use v4 for every table v4 serves.
`cbs_raw` paths are relative to `https://datasets.cbs.nl/odata/v1` (`CBS/03759ned/Observations`); v3 needs a full
URL (`https://opendata.cbs.nl/ODataApi/OData/85510ENG/TypedDataSet`; `$format=json` is added).

## v4 vs v3 (live probes)

| | v4 datasets.cbs.nl | v3 opendata / dataderden |
|---|---|---|
| Shape | long: one row per observation (`Measure`, `Value`, `StringValue`, `ValueAttribute`, dims) | wide: one row per dim combination, one column per topic |
| Codes | unpadded (`'GM0363'`) | **space-padded** to fixed width (`'NL01  '`); unpadded → empty result |
| `in (…)` | works | not supported → OR-ed `eq` |
| `ge`/`le` ranges | work (`Perioden ge '2020JJ00' and Perioden le '2022JJ00'` → 3) | **only the first comparison applies** (silently wrong) |
| `startswith` | works | works on geo keys |
| Filter on `Value` | HTTP 400 (not filterable) | topic filters silently ignored |
| `$orderby` | works on `Value` (nulls first in `desc` → add `ValueAttribute eq 'None'`) | ignored |
| `$count` | honours `$filter` (slow on 100 M-row tables: ~6 s) | ignores `$filter` |
| Page size | 100 000 per page, `@odata.nextLink`; `$top` > 100 000 → HTTP 400; `$skip` works | ODataApi > 10 000 rows → HTTP 500; Feed pages via `odata.nextLink` |
| `$apply`, `$batch` | 406 / 405 | not supported |
| Hierarchies | `<Dim>Groups` + `DimensionGroupId` (e.g. `GMPV26` = gemeenten in Utrecht) | `CategoryGroups` (sparse) |
| Latency | ~0.7–1.5 s per filtered call | ~0.6–1 s |
| Missing data | observation absent | null column in every row |

Measured (warm cache; the row with every measure of all buurten is more than `cbs_query` reads in one answer):

| Query | v4 | v3 |
|---|---|---|
| 835 gemeenten × 6 years, 1 measure | 1 call, 275 KB, 3.6 s | 1 call, 418 KB, 2.7 s |
| all 14 820 buurten × 3 measures | 1 call, 2.8 MB, 4.1 s | 1 call (Feed), 0.99 MB, 2.3 s |
| all buurten × all 122 measures (640 k obs) | 7 calls (6 parallel `$skip`), 54 MB, **16 s** | 2 calls, 59 MB, 72 s |
| top 5 gemeenten by population | 1 call, 0.3 KB (server-side `$orderby/$top`) | needs all rows, sort client-side |

v3 is only leaner for few measures on many rows; `cbs_query` v3 true forces it. v4 is the default because ranges,
`in`, server-side ranking and parallel paging make complex queries single-request and correct.

## Gotchas

- **v4 can lag v3**: a few active tables miss in v4 the newest period that v3 serves (2026-12: 8 tables, e.g.
  `85322NED`/`85146NED` v4 2021+2023, v3 also 2025; `86107NED` v4 to 2024, v3 2025). Sign: the v3 catalog
  `Modified` is later than v4's (for discontinued tables that is only a metadata edit, same periods). The tools then
  serve the table from v3 and say so in `let`; v4 measure ids still resolve (served from v4, same warning).
- **Measure ids differ per backend**: v4 `M000352`, v3 `BevolkingOp1Januari_1`. The column keys (title slugs) are
  the same on both; select by title fragment to stay backend-neutral.
- v4 measure titles are sometimes truncated by CBS (`Emigratie inclusief administratieve c...`).
- Code lists contain **historical codes** (merged gemeenten, old wijken). A group/prefix selection returns them with
  empty values; `cbs_query` drops all-null rows (`legeRijenWeggelaten`).
- Same measure ids are reused across tables for the same concept (`M000352` Bevolking, `T001036` Aantal inwoners),
  but each table's set and titles differ — always call `cbs_table_info` first.
- Periods: `2025JJ00` year, `2025KW01` quarter, `2025MM03` month; `Status` per period code (`Voorlopig`, `Nader
  voorlopig`).
- Region codes: `NL01`/`NL00`, `LD..`, `PV..`, `CR..` (COROP), `GM....`, `WK......`, `BU........`; titles carry
  suffixes `Utrecht (PV)`, `Utrecht (gemeente)`, `'s-Gravenhage (gemeente)`.
- "Gebieden in Nederland <year+1>" appears before that year with partial data; `cbs_region` uses the current year's
  table.
- Kerncijfers wijken en buurten: each year is a separate table with its own measures and indeling (2026 splits
  65+ into 65–80/80+, and income/WOZ arrive 1–2 years later).

## Efficiency rules (what the tools do)

1. Cache the catalog (24 h) and per-table metadata/code lists keyed by `Modified` → warm queries are 1 call.
2. Resolve names, periods and ranges locally against cached code lists; send exact `in (…)` lists.
3. Filter `Measure` server-side; don't `$select` dimensions fixed to one code for the whole query (constant →
   `vast`). A split request still selects its split dimension, even with one code, or rows of different requests
   merge. `split` in a plan is a comma-separated list of the dimensions that were split (v3 reports one).
4. Rank server-side (`$orderby=Value desc&$top=N` + `ValueAttribute eq 'None'`).
5. Estimate size locally (product of selected codes × measures; `cbs_query` countOnly, 0 calls; on v3 it shows
   rows, so multiply by the number of measures). One answer reads at most 200 000 values (rows x measures). Over
   100 000 observations: split an explicitly listed dimension into parallel requests, else follow `@odata.nextLink`.
6. v3: over 10 000 rows go straight to the Feed with the original filter (huge OR lists get the connection reset).
7. Combine client-side only where the API can't: age bands from single years, shares (`pct`), saldo's, filling a
   wijk profile from an older table.
