# Recipes (verified 2026-12-17)

Tool calls with their arguments; the raw v4 query a call compiles to is shown where it helps to write your own
(`cbs_raw`).

## Discover

| Call | What |
|---|---|
| `cbs_search_tables` query `"huishoudens inkomen gemeente"` | all words must match title / short title / period |
| `cbs_table_info` table `"70072ned"` | dims, code counts, groups, measures (40 shown; all true for every one) |
| `cbs_codes` table `"70072ned"`, dimension `"Measure"`, search `"woz"` | find measure ids |
| `cbs_codes` table `"85458NED"`, dimension `"Herkomstland"`, search `"turk"` | H008766 = Turkije |
| `cbs_codes` table `"03759ned"`, dimension `"RegioS"`, group `"Utrecht (PV)"` | gemeenten in a provincie group |

- `cbs_search_tables`: titles are Dutch and every word must match; synonyms apply (gemeente → regio). With no title
  hit the table descriptions are searched too; `deep` always searches them (titles often omit the topic). Prefer
  active tables (status `Regulier`); discontinued ones are hidden unless includeDiscontinued.
- `cbs_codes` search matches id or title, case- and accent-insensitive; `group` takes an id (`GMPV26`) or a title
  fragment (`Utrecht (PV)`).
- Table ids are case-insensitive; dataderden ids (`47013NED`) work in every tool. `cbs_raw` returns `rijen` for a
  collection, `waarde` for a single entity.

## Population

| Call | What |
|---|---|
| `cbs_population` regions `"Amsterdam,Rotterdam,Den Haag,Utrecht"`, period `"2015..2026"` | 4 cities × 12 years, one request |
| `cbs_population` level `"gemeente"`, within `"Zeeland"`, period `"2026"`, ageBands `"65+"` | 65-plussers per gemeente, with `pct` |
| `cbs_population` level `"gemeente"`, period `"2026"`, ageBands `"65+"`, top 10, sortBy `"pct"` | highest share of 65-plussers (bands get `pct` of the total) |
| `cbs_population` level `"gemeente"`, gemiddeldeLeeftijd true, top 10, ascending true | youngest 10 gemeenten by mean age (`gemiddeldeLeeftijd`, plus `mediaanLeeftijd`) |
| `cbs_query` table `"03759ned"`, level `"gemeente"`, measures `"M000352"`, compareTo `"2015"`, top 10, sortBy `"verschil_pct"` | 10 fastest-growing gemeenten since 2015, one call |
| `cbs_population` level `"gemeente"`, gemiddeldeLeeftijd true, compareTo `"2015"`, top 10, sortBy `"verschil"` | gemeenten whose mean age rose most since 2015 |
| `cbs_age_pyramid` regions `"NL01"`, bandWidth 5 | men/women per 5-year band |
| `cbs_query` table `"03759ned"`, filters `{"RegioS": "gemeenten"}`, period `"2026"`, measures `"M000352"`, top 10, ascending true | smallest gemeenten |

Raw (one call, server-side ranking):
```
cbs_raw path "CBS/03759ned/Observations", params {
  "$filter": "Measure eq 'M000352' and Geslacht eq 'T001038' and Leeftijd eq '10000' and BurgerlijkeStaat eq 'T001019' and Perioden eq '2025JJ00' and startswith(RegioS,'GM') and ValueAttribute eq 'None'",
  "$orderby": "Value desc", "$top": 3, "$select": "RegioS,Value" }
→ GM0363 934526, GM0599 672960, GM0518 568945
```

Age bands are summed client-side from single years fetched in the same call as the total (`10000`), so every
band row carries `pct` of the total: one request for any number of regions × years × bands. `top` without bands
ranks server-side; with bands it keeps the N highest after summing, ordered by sortBy (`value` or `pct`).
1988–2014 have no single years above 94: a band that covers all of 95+ (65+, 90+, 95+) counts the "95 jaar of
ouder" class, a band that splits it (90-99, 100+) has no count for those years (`let` names them). ageBands
also takes Leeftijd codes or titles (`10000` = total, `*` = every single year).

gemiddeldeLeeftijd computes the mean age per region / period / sex from the single years (age a counts as a + 0.5,
the exact age on 1 January; 105+ as 105.5) and the median, interpolated within the year where half is reached.
1988–2014 have no single years above 94: 95+ then counts as 97.5 (`let` names those years). The ages must add up
to the region's total, else the mean is null. One row per region, so every gemeente fits in one call; `top` and
ascending rank on the mean (sortBy is for bands). Not combined with ageBands.

compareTo pairs one earlier period with `period` (default the latest period of compareTo's frequency: a quarter
is never compared with a year): both come in one request, planned as regions × 2 rows against maxRows (`top` only
shortens the answer). Rows are ranked on sortBy (`verschil_pct` by default, `verschil`; highest first unless
ascending). For a % measure `verschil` is in procentpunten and is the default (verschil_pct is refused: a % of a %);
gemiddeldeLeeftijd also ranks on `verschil` (years) by default. A region without a value in one period (new or merged gemeente) or a
0 base has no `verschil_pct` and sorts last; `let` counts them. Herindelingen distort gemeente pairs: a gemeente
that absorbed another grows by its inwoners (Noordwijk +81 % 2015-2026 is Noordwijkerhout). With ageBands the count
per band is compared (no `pct`); with gemiddeldeLeeftijd the mean age.

`cbs_age_pyramid`: bands of bandWidth years (default 5), 100+ last; shares per band of the region's total. For
1988–2014 the 95+ class is in `totaal` (so shares cover everyone) but the bands from 95 have no count (`let`). It is
refused when regions × periods × bands exceeds maxRows: narrow regions or periods, widen bandWidth, or raise maxRows.

## Totals per veiligheidsregio, GGD, arbeidsmarktregio, COROP or provincie

| Call | What |
|---|---|
| `cbs_query` table `"03759ned"`, measures `"M000352"`, period `"2025"`, aggregateTo `"veiligheidsregio"` | inwoners per veiligheidsregio on 1 January 2025: 25 rows, no nulls, together 18 044 027 (verified 2026-12-18) |
| same, perInhabitant true on a count table, or compareTo `"2020"` | rate per region over the summed inwoners of its gemeenten, or the change in the regions' sums |

aggregateTo sums gemeente rows by the "Gebieden in Nederland" of each row's year, from 1996 on (earlier years are
refused before any request; a year beyond the newest table takes the nearest, and `let` says so; a table without
periods takes the year in its title). A year without the asked region type gives no rows and a note naming it (refused
only when no selected year has it). With compareTo or trend, regions are paired by code; a region present in only one
period keeps its row with one side empty and is listed in the note only (no structured field). Only counts add up: a %, an average or an index would need each gemeente's denominator and is refused.
A region is null when one of its gemeenten has no value in that period, and `aggregatie.ontbrekend` names them.
With compareTo or trend columns, `aggregatie.ledenGewijzigd` lists regions whose area changed between the two periods:
a gemeente moved in or out, or merged across the region border (Leerdam and Zederik into Vijfheerenlanden, VR Utrecht,
2019). Mergers inside a region are recognised from 03759ned's herindelingen (one extra request, cached) and not
listed. VR 2025 against 2018 flags 5 of 25 (verified 2026-12-18).

## Per 1 000 inwoners

| Call | What |
|---|---|
| `cbs_query` table `"82015NED"`, filters `{"UitkeringenInRelatieMetDeAOW": "10000"}`, level `"gemeente"`, period `"2026-06"`, measures `"D000203_1"`, perInhabitant true, top 10, minInhabitants 10000 | 10 gemeenten with the most bijstandsuitkeringen per 1 000 inwoners (Rotterdam 52.9, Heerlen 43.1, Amsterdam 42.7, verified 2026-12-18) |
| same, compareTo `"2020-06"`, sortBy `"verschil"` | change in bijstand per 1 000 inwoners since 2020, each month divided by its own year's population |

perInhabitant divides one count measure (eenheid `aantal`, `euro` or `ha`, optionally `x 1 000`/`mln`/`mld`, or
none) by the population on 1 January of the row's year from 03759ned (quarters and months: that year's 1 January;
a year the table lacks: the nearest one, named in `let`), wijk/buurt by the newest Kerncijfers wijken en buurten
(`let` names its year). Any other unit (%, km, code, jaar, an index base) and titles with gemiddeld/gem., relatief,
mediaan, afstand or "per 1 000 …" are refused before any request. `top` ranks one period; the default floor (5 000
inwoners per gemeente, 500 per wijk/buurt) applies only when ranking a whole level, never to listed regions. All regions take one extra request, cached for a day. The query is
planned without `top` (it ranks after the join), so maxRows counts every region. 82015NED has no gemeente values
for its newest (provisional) months yet: pick a month with values.

## Herkomst / nationaliteit

| Call | What |
|---|---|
| `cbs_origin` regions `"Rotterdam,Amsterdam"` | top level + `pct` of total |
| `cbs_origin` regions `"Utrecht"`, detail true | all 65 herkomstlanden |
| `cbs_origin` level `"gemeente"`, countries `"Turkije"`, top 10 | gemeenten with most residents of Turkish origin |
| `cbs_query` table `"85644NED"`, region `"NL01"`, filters `{"Nationaliteit": "*"}`, measures `"M000352"` | by nationality (≠ herkomst) |

`cbs_origin` default rows are the top of the hierarchy (Nederland, Europa excl. NL, buiten Europa, biggest groups);
`pct` = share of the region's herkomst total (`T001040`). `countries` adds that total for `pct`, except with `top`.
Leeftijd in 85458NED comes in 5-year bands.

## Migration

| Call | What |
|---|---|
| `cbs_migration` regions `"NL01"`, period `"2015..2025"` | geboorte, sterfte, immigratie, emigratie, saldo's |
| `cbs_migration` level `"gemeente"`, within `"Noord-Holland (PV)"`, period `"2025"` | per gemeente of a provincie |
| `cbs_migration_by_country` period `"2024"`, detail true | immigrants by country of birth |
| `cbs_migration_by_country` by `"nationaliteit"`, regions `"Amsterdam"`, period `"2024"` | by nationality |
| `cbs_query` table `"37230ned"`, region `"Amsterdam"`, period `"laatste:12m"` | last 12 months (`laatste:5` = 5 years, `laatste:4k` = quarters; politie tools: `laatste:N` = months) |

`cbs_migration` adds `saldo_buitenlandse_migratie` (immigratie − emigratie) and `saldo_binnenlandse_verhuizingen`;
one request for any regions × years. `cbs_migration_by_country` rows mix totals, continents, CBS groupings
(`Afrika (exclusief Marokko)`) and countries; its emigration and saldo include administrative corrections, and its
measures include administratieve opnemingen/afvoeringen. A `top` on either needs exactly one measure.

Raw (ranges and `in` work on v4):
```
cbs_raw path "CBS/37259ned/Observations", params {
  "$filter": "RegioS in ('GM0363','GM0344') and Geslacht eq 'T001038' and Perioden ge '2022JJ00' and Perioden le '2024JJ00' and Measure in ('M000167','M000168')",
  "$select": "RegioS,Perioden,Measure,Value" }
```

## Wijken en buurten

| Call | What |
|---|---|
| `cbs_neighbourhood` areas `"Jordaan"` | profile, filled from older tables where needed |
| `cbs_neighbourhood` areas `"Binnenstad"`, within `"Utrecht"` | an ambiguous name, scoped to a gemeente |
| `cbs_neighbourhood` within `"Amsterdam"`, level `"wijk"`, measures `"Aantal inwoners,Gemiddelde huishoudensgrootte"` | every wijk of a gemeente |
| `cbs_neighbourhood` within `"Utrecht"`, level `"buurt"`, rankBy `"Gemiddelde WOZ-waarde van woningen"`, top 10 | ranking; add measures `"Woningvoorraad"` context with a second call if needed |
| `cbs_neighbourhood` areas `"BU0363AD01"`, year `"2024"`, measures `"inkomen"` | a specific year's table, not filled from older tables |

Raw: `cbs_raw` path `"CBS/86165NED/Observations"`, params `{"$filter": "startswith(WijkenEnBuurten,'BU0344') and
Measure eq 'M001642' and ValueAttribute eq 'None'", "$orderby": "Value desc", "$top": 2}`
→ BU03440532 Wilhelminapark 1136, BU03441041 Rijnenburg 1093 (× €1 000).

## Regions

| Call | What |
|---|---|
| `cbs_region` name `"Utrecht"` | gemeente → provincie, COROP, GGD, VR, RE, arbeidsmarktregio, … |
| `cbs_region` name `"GGD Regio Utrecht"` | members + inwoners |
| `cbs_query` table `"37259ned"`, level `"gemeente"`, within `"VR13"`, period `"2025"`, measures `"Immigratie"` | any region type works with `within` |

`cbs_region` without a name lists every gemeente with its provincie; `year` picks Gebieden in Nederland `<year>`
(default: the current one).

## Big pulls

Results above maxRows (default 2 500) are refused before fetching: estimate first, then raise maxRows only when the
user needs every row (large results are long; prefer `top`, a level or a group). The estimate counts historical codes
too (a group or prefix selection includes merged gemeenten), so it can exceed the rows you get.

One answer also reads at most 200,000 values (rows x measures), whatever maxRows says: split a bigger pull by
province or period, or name only the measures you need. A refusal names numbers that fit.

| Call | What |
|---|---|
| `cbs_query` table `"86358NED"`, filters `{"WijkenEnBuurten": "buurten"}`, measures `"Aantal inwoners,Mannen,Vrouwen"`, countOnly true | 0 requests: size and number of requests |
| same, maxRows 20000 | every buurt, one request |
| `cbs_query` table `"03759ned"`, filters `{"RegioS": "gemeenten", "Leeftijd": "*", "Geslacht": "3000,4000"}`, period `"2026"`, measures `"M000352"`, countOnly true | ~180 k observations → 2 parallel requests split on Geslacht |
