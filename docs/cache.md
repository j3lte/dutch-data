# Cache

Responses that rarely change (catalogs, table metadata, code lists, rulings) are cached on disk. The cache is bounded
in size, pruned automatically and shared by processes.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/tool-call-dark.svg">
    <img src="assets/tool-call-light.svg" alt="A tool call answers from a fresh cached copy, else calls the source; when the source fails or is cut off it answers from a recent stored copy with a stale note, else with an error" width="100%">
  </picture>
</p>

The sections below give the details: [when a source is down](#when-a-source-is-down), the [cutoff](#cutoff) and the
[deadlines](#deadlines-and-cancellation).

## Files

- One SQLite file per source: `<CACHE_DIR>/<source>.db`, in WAL mode.
- `CACHE_DIR` defaults to `$DUTCH_DATA_CACHE_DIR`, then `$XDG_CACHE_HOME/dutch-data`, then `~/.cache/dutch-data`.
- Several processes can share one directory. On a server, see [self-hosting](self-hosting.md#cache) for volumes.
- `CACHE_DISABLED=true` fetches everything live.
- The `entries_sized` index covers what `cache stats` and pruning read. Existing files get it on their next open, with
  no format change.

## Compression

- Bodies of 4 KB and up are stored compressed: zstd where the runtime has it, else gzip.
- The files end up several times smaller.
- zstd rows written by another runtime read as a miss on a runtime without zstd (such as Bun 1.2.0).
  They are refetched, never an error.

## Format version

- The cache format is versioned. The first start after an upgrade that changes it wipes the old files once.
  Only cached data is lost.
- Two versions with different cache formats on one `CACHE_DIR` wipe each other's files while both run.
  Each sees the other's format as foreign. Give each version its own directory.

## Size budgets

Each source's file has a budget. The budgets add up to 1565 MB of stored bodies.

| Source | Budget |
|---|---|
| `cbs`, `tk`, `rechtspraak`, `knmi`, `kiesraad` | 100 MB each |
| `politie` | 25 MB |
| `rws`, `overheid`, `ndw`, `rdw`, `pdok`, `wetten`, `bekendmakingen`, `raad`, `rijksfin`, `woo`, `duo`, `rivm`, `roo`, `bodem` | 50 MB each |
| `lucht`, `algoritmes` | 20 MB each |
| `tenderned`, `rce`, `cbg` | 30 MB each |
| `dso` | 200 MB |
| `kadaster` | 10 MB |

- `CACHE_MAX_MB=N` (a positive whole number) sets all twenty-seven to N MB instead.
- `dutch-data cache stats` and the `cache` block of `dutch_data_sources` (`details: true`) show each source's `maxMb`.
- Worst case on disk, wetten index included: about 1.9 GB by default.
- With `CACHE_MAX_MB=N`: 27 × N MB plus about 415 MB.

## Lifetimes

| Data | Cached for | Notes |
|---|---|---|
| CBS and Politie figures | 30 days | The key holds the table's `Modified` stamp, so a corrected table gets a new key (below). A CBS page of 16 million characters of JSON or more, or estimated above 100 000 observations, is not stored |
| `cbs_raw`, `politie_raw`, `rechtspraak_raw` | 1 hour | Raw GET tools cache briefly |
| `tk_raw` | 15 minutes | |
| `tk_search`, and `tk_motions` with a title word | 5 minutes | Per query; stale at most 1 hour |
| `rdw_vehicle`, `rdw_apk` lookups | 1 day | A stale copy may be at most 1 hour old: plate data can be tied to a person |
| `pdok_features` | 1 day | Per collection, area and filters. A BAG circle stores every object within the radius, so another `limit` is served from the same entry |
| `rdw_fleet_count`, `rdw_parking` | 1 day | A grouped fleet count always stores the 201 largest groups, so another `top` is served from the same entry |
| `rdw_parking_now` list of facilities with live data | 1 day | The 4.7 MB NPR index, reduced to the ids with live data. After a timeout or a wrong answer it is not asked again for 10 minutes; the stored list, up to 30 days old, stands in |
| `rdw_parking_now` readings | 1 minute | Per facility; stale up to 10 minutes. `gemeten` in the answer is the time of the measurement, not of the request |
| `overheid_query` results | Rows 15 minutes, counts and groups 1 hour | Per query; stale up to 1 hour past expiry. A CSV, WFS or OGC API `group` stores its 1 000 largest rows, shared by every `limit` and `offset` within them |
| RDW reference lists (APK defect names, parking area managers) | 7 days | |
| `lucht_stations` station list | 7 days | One request per list page; each new station's details 30 days (stale up to 30 days). A cached detail does not count against the 5 detail calls per call; a list that failed (seed only) is not kept in memory |
| `lucht_now` measurement and LKI windows | 10 minutes | One nationwide window per kind (measurements, LKI) under one fixed key, shared by every caller; stale up to 3 hours, also across the change of the hour. An empty answer is not stored |
| `lucht_series` blocks | 1 day, blocks ending within the last day: 10 minutes | Fixed 7-day blocks: a block that ended more than a day ago keeps 1 day; a block that ends within the last day, or has not ended yet, 10 minutes |
| `lucht_forecast` | 30 minutes | Per point (4 decimals) and formula; stale up to 3 hours |
| `tenderned_search` | 15 minutes | Per query; TenderNed sends `Cache-Control: no-cache`, so there is nothing to validate against. Stale at most 1 hour: descriptions can hold contact details |
| `tenderned_count` | 1 hour | One entry per group; stale at most 1 hour |
| `tenderned_buyers`, buyer name lookups | 1 day | |
| `tenderned_tender` detail and notice | 1 hour | Can hold data about people. Of a notice only the amounts, winners and text without contact details are stored, never the HTML. Stale at most 1 hour |
| `tenderned_tender` documents, related notices | 1 day | Published notices do not change: a correction is a new notice (REC, AAW) |
| `bekendmakingen_search` results | 15 minutes | Per query. Stale at most 1 hour: records can name persons |
| `bekendmakingen_search` with `groepeerOp` (counts) | 1 hour | Stale at most 1 hour |
| `bekendmakingen_text` | 1 hour | Publication text and metadata; stale at most 1 hour (a stale limit below the TTL cuts the entry's life) |
| `bekendmakingen` organisation, soort and activiteit lists | 7 days | Facet lists used to resolve and check names (they name no one); stale up to 30 days (the default for a 7-day entry) |
| `raad_search` results | 15 minutes | Per query, the shaped rows only. Stale at most 1 hour: records can name persons and can be taken down |
| `raad_document` items | 30 minutes | Per item, reduced to what the tool shows. Stale at most 1 hour, so a copy outlives a removal at the source (410, an error) by at most 1 hour |
| `raad` source list and periods | 1 day | The councils and their oldest dated item; stale up to 30 days |
| `raad` import status | 1 hour | Stale at most 1 day |
| `algoritmes_search` results and `groepeerOp` counts | 1 hour | Per query; one stored set of counts serves every `groepeerOp`. Stale at most 24 hours (the default for a 1-hour entry). Rows are shaped before they are stored |
| `algoritmes_detail` | 1 day | One record, shaped; an unknown LARS code is an input error and is not stored. Stale up to 30 days |
| `algoritmes` organisation and supplier lists | 1 day | Facet lists used to resolve names and check filter values; stale up to 30 days |
| `rijksfin_budget` year summary (`phase` OWB or JV of one year) | 7 days | One whole-year fetch (about 2 MB) reduced to about 1 000 small rows; only the reduced rows are stored, not the body: not a mirror. Stale up to 30 days |
| `rijksfin_budget` one hoofdstuk of one year and fase | 7 days | About 50 to 250 KB, stored compressed. Stale up to 30 days |
| `rijksfin_budget` JV not published yet (404) | 1 day | Marker only, so calls without `fase` for the current year do not refetch every time |
| `rijksfin_instruments` lists and drill-downs | 7 days | Realisatie changes once a year. Only masked rows are stored: of an ontvanger whose name looks like a person's neither name nor amount reaches the cache; stale up to 30 days |
| `rijksfin_instruments` split per instrument of one ontvanger | 7 days | Only `{instrument, bedrag}`, and only for names that do not look like a person's |
| `rijksfin_instruments` available years | 1 day | |
| `duo` dataset list, table rows and address lists | 1 day | Stale default on an upstream error |
| `duo` exam file (rows cut from one CSV) | 7 days | Fetched only for an exam question; the file itself is not stored |
| `woo_search` result pages and counts | 15 minutes | Stale up to 1 hour on an upstream error |
| `woo_search` facet list (publishers, categories, types, themes) | 1 day | Used to resolve names; stale up to 30 days |
| `woo_document` record and extracted text | 1 hour | Never served older than 1 hour: a withdrawn document disappears. The PDF itself is not stored |
| `rivm_*` figures | 1 day | Per URL (dimension filter and selected columns) |
| `rivm` table catalog, column lists and code lists | 7 days | Used to find the newest edition and to resolve names |
| `kiesraad_*` results, chart, CSV and candidates | 1 hour up to 60 days after the election, 1 day up to a year, then 30 days | Per URL; a stored value stands in for a failed fetch up to 90 days |
| `kiesraad_polling_stations` station rows | 30 days | One entry per election, reduced from the ZIP; the CSV is not stored |
| `kiesraad` dataset catalogue on data.overheid.nl | 1 day | Finds the station file of an election |
| `rce_*` query results | 1 day | Per query; the register changes daily |
| `rce` value lists (gemeenten, woonplaatsen, functions) | 30 days | Used to read typed names |
| `roo` lists, records and change events | 1 day | Per request, shaped before it is stored (no contact persons); stale up to 7 days when the register is down |
| `cbg` register (one file, about 16 MB) | 1 day | Revalidated with its ETag; stored reduced, about 1 MB compressed; stale up to 30 days. The parsed copy stays in memory for 10 minutes. A server that answers `cbg` calls from a warm cache peaks near 300 MB on Bun and 260 MB on Node, against 150 and 170 MB without them; a first download in a running server takes it to about 500 MB on Bun and 310 MB on Node |
| `dso` documents, old plans and one plan at a place | 6 hours | Per point or set of points; shaped before it is stored |
| `dso` drafts | 1 hour | Stale up to 24 hours |
| `dso` one document's data and its annotations at a place | 1 day | |
| `dso` bestemming and maten of one plan at a place | 7 days | |
| `dso` text of a document version or an old plan | 30 days | Reduced to type, number, heading and text; a version does not change. Download links are never cached |
| `kadaster` versions of an address, home, building or street, and its searches | 10 minutes | Reduced to the fields that the history shows. Short, because the Kadaster offers this data for immediate use; stale up to 1 hour |
| `bodem` circle searches (CPTs, drillings) and wells in a box | 1 day | Stored as compact rows. A refusal (over 2000 objects) is not stored |
| `bodem` list of all CPTs with electrical conductivity | 1 day | One search for the whole country (about 560 kB), stored as compact rows |
| `bodem` one drilling or CPT object | 7 days | An id a register does not hold is not stored |
| `bodem` one groundwater series and its well | 1 day | The series is stored as one value per day |
| `bodem` one formation resistance dossier (FRD) and its well | 1 day | Reduced to the calculated values per measurement. The index of dossiers by place comes with the package |
| `bodem` ids of the formation resistance dossiers per owner | 1 day | Read to name dossiers that are newer than the index |
| `bodem` map layers at a point (soil map, groundwater model, AHN) | 1 hour | Per request URL, the reduced answer only |
| `bodem` one GeoTOP column with the version of the model | 7 days | Per square of 100 m; only the column of the question |
| `bodem` one REGIS II column with the version of the model | 7 days | Per square of 100 m; the whole column |
| `bodem` map capabilities (the three WMS services) | 1 day | Reduced to the layers |
| Wetten law text | no time limit | Part of the wetten index, bounded by size |

A corrected table is fetched again:

- CBS: within a day, because the catalog is re-read every 24 h.
- Politie: within 12 hours.

During an upstream outage, rulings and Kamer publications fall back longer, with a stale note (see below).

## Wetten index

The `wetten` source keeps a local search index of Dutch legislation in `<CACHE_DIR>/wetten-index.db`. It is separate
from the per-source budgets.

| Part | Size |
|---|---|
| Metadata | tens of MB (about 15 MB) |
| Downloaded law text | up to 200 MB (`WETTEN_TEXT_MAX_MB`, not configurable) |
| Law text on disk, with full-text search | roughly double: about 400 MB |
| 29 large laws (BW, Sv, Sr, Awb, Wet IB 2001 and more) | 19 MB of the law text |

Law texts are kept without a time limit.

**How it is built**

- The server builds it in the background after the first call that needs it.
- The first build is about 23 sequential requests to `zoekservice.overheid.nl` (~70 MB).
- After that: a daily catch-up, and a full rebuild at least every 30 days and at each 1 January and 1 July.
- A one-shot CLI call may run a catch-up inline, bounded to 5 s (a few requests).
- The full build always runs in the background (a detached `dutch-data wetten index --quiet` process).
- A failed build or catch-up is tried again after an hour at the earliest.
- While it builds, `wetten_search` answers live (title words, unranked) and says so.

**Control**

- `WETTEN_INDEX=off` (also `false` or `0`) never builds it: the wetten tools then answer live only.
- `dutch-data cache clear wetten` removes the index too.
- Without a volume on `CACHE_DIR`, every new container builds it again.

## When a source is down

A failed upstream call (network error, timeout, 5xx, 429 after retries) answers from the newest stored copy, if it
is recent enough. The result gets a second text block naming the source, when the data was fetched, its age and why
the live call failed:

```
stale: tk data from 2026-12-17T14:02Z (6 h old); HTTP 503: …
```

How old a copy may be:

| Kind of data | Limit |
|---|---|
| Live data: politie urgent, news, wanted and missing persons, the Kamer agenda, Debat Direct live | 1 hour |
| Anything about people, whatever its cache time | 1 hour |
| Searches and listings | 24 hours |
| Statistics, documents, rulings and metadata | 30 days |

- A 4xx (for example an unknown ECLI) never falls back.
- The CLI prints the stale lines on stderr.

## Cutoff

Per source, 5 failed calls within 60 s stop calls to it for 30 s. Those calls answer stale data or fail at once,
instead of waiting for timeouts. Then one call tests the source again.

- The cutoff also applies per extra host inside a source: PDOK and the Politie open data server, the Tweede Kamer
  full-text search and Debat Direct.

## Deadlines and cancellation

| Tools | Deadline |
|---|---|
| Most tools | 60 s |
| Tools that query CBS or Politie observation tables, and the data.overheid.nl CSV/Socrata tools | 180 s |

- A call that runs out of time answers stale data when it has some.
- A cancelled call (MCP cancellation, an HTTP client that goes away) stops its upstream requests.
- CLI runs have no deadline: Ctrl-C stops them.

## Commands

```sh
dutch-data cache stats
dutch-data cache clear cbs      # one source
dutch-data cache clear          # everything
dutch-data cache query cbs "select key, bytes, raw_bytes from entries limit 5"   # ad-hoc SQL, table `entries`
dutch-data cache clear wetten   # also removes the wetten index
```

Clearing the cache is always safe.
