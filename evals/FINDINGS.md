# Eval findings

What the eval runs found, and what was changed because of them. How to run the evals is in [README.md](README.md).

Runs: 2026-12-20 on plugin 0.5.1 and Claude Code 2.1.353, unless a section says otherwise; Opus 5.6 on 2026-12-22 on
plugin 0.9.0 and Claude Code 2.1.355. "Opus" without a number is Opus 5.5. The stored numbers are in
`evals/baseline.json` (triggers and routing) and `evals/baseline-tasks.json` (tasks).

## What we know

1. **Models skip the skill and go straight to the right tool.** The expected skill loads in 6 % (Haiku) to 38 %
   (Sonnet) of trigger runs, while the first tool is right in 82 % to 94 % of routing runs. The tool descriptions do
   most of the routing.
2. **The server alone answers as correctly as the server with skills.** On the task set both arms are at 98 % to
   100 % correct. Skills buy fewer calls and fewer refused calls, at 30 000 to 40 000 more input tokens per run.
3. **What the skills supply is argument names.** Claude Code defers MCP tool schemas, so a model often calls a tool
   before it has read the schema. A skill's tool table is then the only place it sees the names. Since #90 the server
   also accepts the common guesses.
4. **Haiku routing moves by chance.** The same commit scores between 100 and 107 of 121 from run to run. A difference
   of 5 cases between two single runs means nothing.
5. **Open suspicion: #90 may have cost Haiku about 5 points of routing.** See "How much a run moves".
6. **Opus 5.6 answers all 66 tasks correctly, with and without skills**, in 1.9 calls per run either way. It opens
   the expected skill in 73 % of the cases that have one and goes straight to that source's tools in another 22 %.

## Triggers and routing

### Opus 5.6 on plugin 0.9.0

One run per case on the whole set (413 trigger and 223 routing cases, 636 runs, none failed), then three more runs of
every case that ended somewhere else than expected.

- **Routing: 219 of 223** first tools right. In the reruns route-002 and route-085 were right 3 of 3. The other two
  repeated and turned out to be fair first steps, now accepted: route-203 (`politie_ranking` gives nuisance for all
  ten wijken of Enschede in one call) and route-041 (`tk_committees` for the Presidium: Opus looks up who chairs the
  Kamer now instead of trusting its memory). Scored with those lists the same run is 221 of 223.
- **Skills:** of the 376 cases that expect a skill, 275 opened it, 81 went straight to a tool of that source, 20 did
  neither. All 37 cases that expect no skill opened none.
- **Of the 20, most are fair.** Twelve are the multi-source cases of the dutch-data router: Opus
  opens the separate source skills or calls their tools, in every rerun. In `rdw-raak-02` it asks for the kenteken
  that the question leaves out. `ovh-raak-08`, `ovh-raak-12` and `wet-bijna-04` expect overheid-data, but the duo, pdok
  and bekendmakingen sources that Opus picks now cover the question. Four are near misses that stay as they are:
  `alg-bijna-01`, `kies-bijna-05` (reads the electorate from the election result, not from CBS), `lucht-bijna-01` (a
  weather forecast: no tool at all) and `rf-bijna-02`.

On the cases that the stored Opus 5.5 baseline has too:

| | cases | Opus 5.5, plugin 0.5.1, 3 runs | Opus 5.6, plugin 0.9.0, 1 run |
| --- | --- | --- | --- |
| right first tool | 121 | 96.7 % | 97.5 % |
| expected skill opened, or none where none is expected | 172 | 58.3 % | 72.1 % |

Model and plugin changed together, so this does not say which of the two did it.

`evals/baseline.json` still holds Opus 5.5: `eval:baseline` needs the same number of runs for every model.

### Stored baseline

`evals/baseline.json`: 180 trigger cases and 121 routing cases (route-001 to route-121). It mixes run counts:

- Opus: the first run, 3 runs per case, except dd-raak-05 (run again for #85).
- Sonnet: the first run, with the cases that #85 ran again replaced by those runs (2 or 3 per case).
- Haiku triggers: the first run, with the #85 cases replaced.
- Haiku routing: one run per case, made after #85.

`perCase` holds the run count per case. route-122 to route-126 (#91) are not in it yet.

Routing accuracy in the stored baseline, first dutch-data tool right:

| family | Haiku | Sonnet | Opus |
| --- | --- | --- | --- |
| cbs | 0.88 | 0.94 | 0.94 |
| politie | 0.89 | 0.95 | 0.95 |
| tk | 0.91 | 1.00 | 0.98 |
| rechtspraak | 1.00 | 1.00 | 1.00 |
| wetten | 1.00 | 1.00 | 1.00 |
| rws | 0.90 | 0.83 | 0.93 |
| ndw | 1.00 | 1.00 | 1.00 |
| overheid | 1.00 | 0.90 | 0.97 |
| dutch-data | 1.00 | 1.00 | 1.00 |
| totaal | 0.93 | 0.96 | 0.97 |

The Haiku column is one run from before #90. Runs on later commits scored lower: see "How much a run moves".

### First run: skills are rarely loaded

301 cases, 3 runs per case on each model: 903 runs per model, none failed. Measured on main after #80, before any
description was changed. Routing here is scored with the cases as they were then; #85 later accepted more first
steps, which is why the stored baseline is higher.

| | Haiku | Sonnet | Opus |
| --- | --- | --- | --- |
| Routing: right first tool (of 363 runs) | 82 % | 93 % | 94 % |
| Trigger rate: expected skill loaded (of 447 runs) | 6 % | 38 % | 32 % |
| Right source on a single-source `raak` case, with or without the skill (of 288) | 90 % | 95 % | > 99 % |
| False triggers on `bijna` cases (of 216 runs) | 3 | 0 | 1 |
| Routing runs that loaded every expected skill (of 363) | 18 | 95 | 62 |

Most `gemist` runs are not wrong. The model called a tool of the expected source without loading its skill first
("tool bypass"). On single-source `raak` cases: Haiku 239 of 288 runs, Sonnet 141, Opus 181. So the trigger rate
measures how often the skill text gets read, not whether the question reaches the right source.

Trigger rate per skill, `raak / (raak + gemist)`:

| skill | Haiku | Sonnet | Opus |
| --- | --- | --- | --- |
| cbs-data | 0.08 | 0.41 | 0.04 |
| dutch-data | 0.00 | 0.00 | 0.00 |
| ndw | 0.10 | 0.19 | 0.27 |
| overheid-data | 0.14 | 0.54 | 0.81 |
| politie-data | 0.07 | 0.53 | 0.40 |
| rechtspraak | 0.10 | 0.46 | 0.46 |
| rws | 0.04 | 0.50 | 0.33 |
| tweede-kamer | 0.00 | 0.61 | 0.39 |
| wetten | 0.00 | 0.12 | 0.04 |

- overheid-data triggers best: "where is the data / which API" questions have no obvious single tool, so the model
  reads the skill.
- cbs-data and wetten trigger least on the two larger models. Both have a tool that matches the question word for word
  (`cbs_search_tables`, `wetten_text`, `wetten_search`).
- dutch-data (the router) loaded in 0 of 36 runs on its own cases, on every model. On multi-source questions models
  call the first source's tool, or load one source skill. They still route well: routing family `dutch-data` is 100 %
  on all three.
- **Haiku loads skills rarely, and that is model behaviour, not a runner artefact.** The skill list is in Haiku's
  context: a probe with the runner's flags listed all 9 `dutch-data:*` skills and quoted their descriptions. With
  `ENABLE_TOOL_SEARCH=false` (all 132 tools loaded, none deferred) Haiku called the MCP tools directly and still loaded
  no skill. Sonnet loads skills with the same flags. In the full run Haiku loaded the expected skill in 27 of 447 runs.
- **No skill over-triggers.** `bijna` cases are near misses that must not load the file's skill. Out of 216 runs per
  model: Haiku 3 (rechtspraak 2, tweede-kamer 1), Sonnet 0, Opus 1 (wetten, on `wet-bijna-03`, case law about an
  artikel). The descriptions have room to get broader before false triggers become a problem.

Where the first run went wrong:

- **overheid was the weakest family on every model** (Haiku 0.57, Sonnet 0.80, Opus 0.87). Haiku called
  `dutch_data_sources` first in 40 runs, often on government data outside the eight sources (RDW, Kiesraad, KNMI, Woo,
  DUO). Sonnet did this 11 times, Opus 5. Fixed in #85.
- **Many misses were fair first steps that the case did not accept**: a lookup of a category code, a table id or an
  exact name before the real query (route-022, -030, -039, -055, -061, -072, -112, -117). Those were case fixes, not
  description fixes. Done in #85.
- **RDW and Kiesraad questions went to `cbs_search_tables`** (ovh-raak-01, ovh-raak-09). Fixed in #85.
- **Sonnet answers "which API" questions from knowledge**, with no tool call: ovh-raak-03 (KNMI), ovh-raak-04
  (Luchtmeetnet), ovh-raak-12 (BAG/BRK). Open.
- route-018 (a wijk code for a politie query): every model starts at `cbs_region` or `cbs_codes`. CBS and politie
  share the codes. Open.
- route-088 (accident list with parties and weather): Sonnet and Opus start at `rws_accident_count`. Open, see #85.
- wet-bijna-03 (case law about an artikel): Sonnet and Opus read the artikel with `wetten_text` first.

### #85: case fixes and two tool descriptions

- **Case fixes.** Fair first steps added to `eerste_tool`: route-022 and route-030 `politie_crime_types` (the
  category code), route-039 `politie_tables` (the table id), route-055 `tk_motions` (filters on a title word),
  route-061 `tk_document` (lists the bijlagen), route-072 `rechtspraak_values` (the exact area name), route-112
  `tk_fulltext_search`, route-117 `cbs_search_tables` (CBS has vehicle-fleet tables per gemeente). dd-raak-05 now
  names a gemeente (Zwolle): Sonnet and Opus asked which gemeente was meant. The stored runs were rescored; only
  dd-raak-05 was run again (3 runs, all models).
- **`dutch_data_sources`** got: "Not for government data outside these sources (RDW, KNMI, Kiesraad): use
  overheid_route."
- **`cbs_search_tables`** got: "Not for election results (Kiesraad) or vehicle registrations by make (RDW): use
  overheid_route."
- **`rws_accident_count`: no change.** Two wordings ("Counts only: …, use rws_accidents" at the end, and "Only
  numbers, never the accidents themselves: …" at the start) left route-088 on Sonnet at 0 of 3 and 0 of 2. BRON has
  no road number and the list stops at 100, so a count first may be a sizing step; the case is kept as it is for now.

Right first tool, before and after. On trigger cases a run is right when its first tool belongs to the expected
skill's source. Before is the first run rescored with the fixed cases. Haiku 3 runs per case, Sonnet 3 (sources) and
2 (search tables).

| change | cases | Haiku | Sonnet |
| --- | --- | --- | --- |
| `dutch_data_sources` | 22 where it was a wrong first tool | 23/66 → 55/66 | 54/66 → 60/66 |
| | of which 11 outside the eight sources | 7/33 → 26/33 | 26/33 → 30/33 |
| | route-106 (it is the right tool) | 3/3 → 3/3 | 3/3 → 3/3 |
| `cbs_search_tables` | ovh-raak-01, ovh-raak-09, cbs-bijna-02 | 0/9 → 8/9 | 7/9 → 5/6 |
| | 17 where it is a right tool | 49/51 → 49/51 | 49/51 → 32/34 |

ovh-raak-01 and cbs-bijna-02 were already 3 of 3 on Haiku after the `dutch_data_sources` change (ovh-raak-01 then
2 of 3 after both). The case that only the `cbs_search_tables` change targets is ovh-raak-09: Haiku 0/3 → 3/3,
Sonnet 3/3 → 2/2.

Routing for every case once on Haiku after both changes (121 runs), against the first run rescored (363 runs):

| family | cbs | politie | tk | rechtspraak | wetten | rws | ndw | overheid | dutch-data | totaal |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| before | 0.86 | 0.85 | 0.91 | 0.90 | 0.78 | 0.90 | 1.00 | 0.67 | 1.00 | 0.87 |
| after | 0.88 | 0.89 | 0.91 | 1.00 | 1.00 | 0.90 | 1.00 | 1.00 | 1.00 | 0.93 |

On Sonnet, the cbs-data skill loaded less often on the cbs cases run again (15 of 24 runs before, 5 of 16 after);
the first tool stayed right.

### #91: `dutch_data_map`

Five routing cases (route-122 to route-126) and one task (`task-mix-08`) were added for the new tool. First tool
right on the new cases: Haiku 15 / 15, Sonnet 10 / 10. `task-mix-08`: Haiku 3 / 3, Sonnet 2 / 2. No old case went to
the map tool.

### How much a run moves

A full Haiku routing run after #91 scored the 121 old cases 107, against 112 in the stored baseline. Control runs on
the same day, Haiku, 2 runs per case, each commit scored with its own `routing.json`:

| commit | state | run 1 | run 2 |
| --- | --- | --- | --- |
| `b18f993` | before #90 | 107 | 111 |
| `d767563` | after #90 and #87 | 100 | 104 |
| `32b104c` | main: after #91 and #70 | 107 | 100 |

Right first tool of 121. What the runs say:

- **One commit moves up to 7 cases between runs.** A single run against a stored number proves nothing.
- **#91 and #70 did no harm.** `d767563` and `32b104c` score the same: 204 and 207 of 242.
- **The stored 112 fits its commit.** It was measured after #85; the next commit, `b18f993`, scores 107 and 111 today.
- **Routing on Haiku may be about 5 points lower since #90:** 218 of 242 before, 204 and 207 after. That is at the
  edge of chance for this number of runs, so it is a suspicion, not a finding. #90 changed many tool descriptions and
  the server instructions. Five cases went from 2 of 2 right to at most 1 of 4: route-005, route-063, route-088,
  route-093 and route-120. One went the other way: route-008, 0 of 2 to 4 of 4.
- route-088 is the clearest: `rws_accidents` in both runs before #90, `rws_accident_count` or `rws_road` in all four
  after.

Seven cases failed in all four runs on `d767563` and `32b104c`. Five of them also failed both runs on `b18f993`
(not route-088, and route-104 failed one). They are stable misses, not chance:

| case | expected | got | reading |
| --- | --- | --- | --- |
| route-012 | `cbs_methodology` | `cbs_table_info` | reads the table's own notes first: a fair first step |
| route-018 | `politie_find_region` | `cbs_codes`, `cbs_region` | as in the first run |
| route-026 | `politie_trend` | `politie_crime_types` | looks up the category code first: a fair first step |
| route-045 | `tk_register` | `tk_group_by`, `tk_raw` | "most nevenfuncties" read as a count per person |
| route-073 | `rechtspraak_count` | `rechtspraak_values` | looks up the court names first: a fair first step |
| route-088 | `rws_accidents` | `rws_accident_count`, `rws_road` | right before #90, see above |
| route-104 | `overheid_get`, `overheid_sources` | `overheid_route` | asks the router for the Luchtmeetnet API first: a fair first step. Since the `lucht` source (#104) the case expects the `luchtmeetnet` skill and `lucht_now`, `lucht_stations`, `overheid_route` or `overheid_get` (the only case that covers `overheid_get` as a first tool); the table row records the pre-#104 runs |

### Fair first steps accepted

`routing.json` now accepts the fair first step in route-012, route-026, route-073 and route-104 (table above), and
`rws_accident_count` in route-088: a count before a list is a sizing step. `rws_road` stays wrong there. The same
control runs, scored again with the wider lists (no new runs: a report keeps the tool each run called):

| commit | state | run 1 | run 2 |
| --- | --- | --- | --- |
| `b18f993` | before #90 | 111 | 114 |
| `d767563` | after #90 and #87 | 109 | 105 |
| `32b104c` | main: after #91 and #70 | 104 | 111 |

- The gap around #90 stays: 225 of 242 before, 214 and 215 after. Still a suspicion.
- route-088 on main: Haiku called `rws_road` in both runs, so it still fails. On `d767563` it called
  `rws_accident_count`, which now counts as right.
- `evals/baseline.json` is not rebuilt. Its per-case results for these five cases were scored with the old lists;
  the next baseline run replaces them.

### The `dso` source (#146): no harm to the others

Haiku, 2026-12-24, on main and on the change. 2 runs per case over the 228 routing cases of main and the trigger cases
of bekendmakingen, pdok, wetten, overheid-data and raadsinformatie; 3 runs for the new cases.

| | before | after |
| --- | --- | --- |
| Right first tool, routing cases of main (456 runs) | 401 | 399 |
| Runs of existing cases whose first tool was a `dso_*` tool | - | 0 |
| Right first tool, the 5 new routing cases (15 runs) | - | 14 |
| `omgevingswet` skill loaded on its own cases (24 runs) | - | 9 |

- Only route-060 got worse in both runs. Run again 8 times on each side, it was right 7 times before and 6 times
  after: chance.
- The near misses (a permit, a parcel, an article of the Omgevingswet, a ruling, a council debate) never went to a
  `dso_*` tool.
- In ow-raak-01 (no house number) and ow-raak-06 (a street address) Haiku asks for the address or looks it up with
  `pdok_address` first. The `dso` tools take an address themselves, so that is one call too many, not a wrong source.

### The `bodem` source (#178): a small loss, and four texts that undid it

Haiku, 2026-12-25, the 238 routing cases that do not ask for soil. Scores are per 476 runs (2 passes); one comparison of
4 passes has a standard deviation of about 5 to 6.5. The first four passes ran one side after the other; from the fifth
on, all sides of a round started together. No run ended in a timeout or an error. All tools were on, also those that
need a key. Without a key the instructions end with a line that names `dutch_data_sources`; that setup was not measured.

| | passes per side | main | with `bodem` | with `bodem` and the four texts |
| --- | --- | --- | --- | --- |
| First passes | 4 | 423 | 406.5 | |
| Paired passes | 4 | 422.5 | 411 | |
| Six versions at once | 4 | 426 | 415 | 437.5 (first wording) |
| Last wording | 4 | 418.5 | | 433 |

- **The loss was real but spread:** 11 to 16.5 per 476, over many cases and sources. No case got a `bodem_*` tool first.
  Most of it went to `dutch_data_sources` and `pdok_address` as a first call.
- **No single part could be singled out.** Without the line in the server instructions: 421.5. Without the skill texts:
  421. Without the four tools: 415.5. The first two differ from the 415 by about one standard deviation.
- **`dutch_data_sources` came first too often on main already:** 165 of 3,808 runs, on 73 cases, besides the 16 runs of
  route-106, which asks for it. It is loaded before any search and said that it lists "its tools", so it could serve as
  an index.
- **The four texts:** its title and description say that it is about the server and never a first step for data; one
  sentence in the server instructions says to go straight to the source's tool; the `dutch-data` skill no longer starts
  with it; `pdok_address` says that a tool that takes an address needs no lookup first. They were measured together and
  on Haiku only, so none of them can be credited alone.
- **With the last wording** the overview came first in 34 runs, against 56 on main in the same rounds, and still in 4 of
  4 for route-106. Wrong first calls of `pdok_address`: 6 against 15.
- **The soil cases** (7, main has no tool for them): right in 21 of 28 runs before the four texts, 19 with the first
  wording and 21 with the last.
- In transcripts of 11 chosen cases, made before the four texts, all 21 wrong first calls of `pdok_address` came without
  a tool search. They come from two cases: route-132 (11, straight away) and route-251 (10, after the `overheid-data`
  skill was loaded). A description that is not loaded cannot steer such a call.
- **route-253** (an address with a figure per buurt) ran only in the last round and is in no score above: 4 of 4 on both
  sides, always with `pdok_address`. So it shows no loss, but also no effect of "Only the area codes: pdok_locate".
  route-254 (which API keys are missing) was added after the runs and has not run yet.
- **Still open:** the overview came first in 5 of 8 runs on route-251 and route-252 (a map value at an address).

### The tool `bodem_geotop`: no loss that can be told from chance

Haiku, 2026-12-25, 4 paired passes: `main` at `5e1321c4` (with the `bodem` source), against the same with `bodem_geotop`.
Both sides of a pass started together. No run failed. The limit was set before the run: at most 10 per 476 lower outside
`bodem`. Later changes were not measured: the keywords and rules of `overheid_route`, the licence text of `bodem` and three
lines in the body of its skill. Tool descriptions, server instructions and skill descriptions are the measured ones.

| | without | with `bodem_geotop` |
| --- | --- | --- |
| 240 cases outside `bodem`, per 476 | 438.3 | 434.8 (difference -3.5, standard deviation 4.6) |
| 6 soil cases of #178 with an unchanged answer, of 24 | 22 | 20 |
| route-270 to 272, which ask for the model, of 12 | 0 (no tool for it) | 12 |
| route-273 to 275, soil questions that are not for the model, of 12 | 12 | 12 |

- No case outside `bodem` got a `bodem_*` tool first. The largest loss of one source is bekendmakingen, 21 against 25 of 28.
- Wrong first calls of `pdok_address`: 12 with the tool, 6 without. The overview came first in 35 runs, against 33.
- The two soil runs lost went to `dutch_data_sources` (route-242) and `bodem_nearby` (route-243), not to `bodem_geotop`.
- **route-248** (what is in the ground to 30 m) went to `bodem_place` in 4 of 4 runs, which reaches 1.2 m, and now goes to
  `bodem_geotop` in 4 of 4. The case accepts that tool since this change, so it is not in the soil row.

### The tools `bodem_cpt`, `bodem_resistivity` and `bodem_regis`: three kinds of questions kept apart

2027-01-01, the routing and trigger cases of the `bodem` skill: `main` before the three tools (`3a82cd9d`) against the code
with all three. Haiku ran each case 3 times, Sonnet the new trigger cases twice. `bodem_cpt` is electrical and measured once
in a CPT, `bodem_resistivity` is electrical and measured along a well over the years, `bodem_regis` is hydraulic and comes
from a model. Of the cases outside `bodem`, only route-287 was run.

| | before | with the three tools |
| --- | --- | --- |
| Right first tool, the 17 older soil cases (51 runs) | 47 | 47 |
| Right first tool, the 11 new cases route-276 to 286 (33 runs) | no tool for most of them | 30 |
| A `bodem_*` tool first, older trigger cases (33 runs) | 28 | 30 |
| The expected tool first, new trigger cases bod-raak-12 to 17 (18 runs; Sonnet 12 runs) | no tool for most of them | 16; Sonnet 12 |

- **No question on one kind of conductivity went to the tool of another.** In route-276 to 286 the wrong first calls were
  `dutch_data_sources` (3 of 33), and in a later run of 5 per case `bodem_nearby` for route-282.
- **route-286 (hydraulic conductivity at a point) lost nothing.** Small sets gave 9 of 13 with `bodem_resistivity` and 16 of
  16 without it, each miss with `dutch_data_sources` first. Two rounds of 20 runs, both sides started together, gave 39 of
  40 with it and 38 of 40 without. Thirteen runs are too few to call a loss.
- **The opening words of a description decide.** For route-279 ("at what depth does the groundwater get salt") Haiku called
  `bodem_resistivity` or `bodem_nearby` first in 3 of 10 runs. With a description that opens with fresh, brackish or salt
  groundwater, and a pointer in `bodem_place`, it was 9 of 10. The skill was loaded in 1 of these 20 runs.
- **route-282** (formation resistance dossiers within 10 km) starts with `bodem_nearby` in some runs: 2 of 5 on the last code.
  That tool stops at 3 km, and its error names `bodem_resistivity`.
- **route-287** (the EC of surface water, the near miss) never started with a `bodem` tool in 5 runs on the last code: 3 went
  to the expected `overheid_search_datasets`, 1 to `dutch_data_sources` and 1 to `rws_locations`.
- **bod-raak-16** names "the town hall of Utrecht" and no address, so the model often looks up the place first, with
  `bodem_place` or `pdok_address`: `bodem_regis` came first in 1 of 3 runs. In 10 runs that went on to the answer, it was
  called and used in 10 of 10. So a wrong first tool in this case says nothing about the answer, and the case stays.

### `bodem_cpt` also gives cone resistance and friction: a description that took questions away

2027-01-02, Haiku, the routing and trigger cases of the `bodem` skill, 3 runs per case: 0.15.0 (`11911769`) with the new
questions against the last code of the change. Cases outside `bodem` were not run.

| | 0.15.0 | last code |
| --- | --- | --- |
| Right first tool, 33 routing cases (99 runs) | 91 | 94 |
| A `bodem_*` tool first, 19 trigger cases (57 runs) | 50 | 51 |
| task-bod-04 and 05, a value and the page of a CPT (12 runs) | 0 | 12 |

- **A total hides a loss.** The first version scored 90 of 99, but route-280 (the latest formatieweerstand of an FRD id) went
  from 3 of 3 to 0 of 3, each time with `bodem_cpt`. Its title and opening said "measured values over depth". With the
  quantities in the title, and `bodem_resistivity` named for "formatieweerstand or an FRD id", it was 10 of 10.
- **route-275 (cone penetration tests around an address) showed it only in larger sets.** 33 of 33 runs were right on 0.15.0,
  23 of 33 with the second version: the address was looked up first, or `bodem_cpt` was called. Adding "cone penetration test"
  to `bodem_nearby` did not help. Saying which tool takes an address did: 19 of 20, and 19 of 20 on 0.15.0 in the same round.
- **Values invite a verdict.** "Is the ground at this CPT strong enough for a shed without piles?" got no yes or no in 6 runs on
  0.15.0, which had no values. Even so, 1 run guessed a soft top layer from the raw XML and 1 called a light shed "often
  feasible" from the GeoTOP model. With the values, 3 of 3 runs without the skill said "probably not" and named other
  foundations, although the last note said that the numbers are no foundation advice. The note now comes first and says what
  to do: give the numbers and no verdict, not even a probable one. After that 28 of 28 runs declined to judge. In 5 of them a
  word on strength or soil still slipped into the description of a layer, such as "the strongest zone" or "deep sand".
- **No case holds this.** A pattern cannot tell a verdict from its refusal: it called the 3 verdicts correct. After a change of
  these texts, ask the question again and read the answers.

## Tasks

### Stored baseline

`evals/baseline-tasks.json`: 36 cases on Haiku and Sonnet (plugin 0.5.1), 66 on Opus 5.6 (plugin 0.9.0). Runs per case
per arm: 3 on Haiku, 2 on Sonnet and Opus. It holds the latest runs per case and arm: the `mcp` arm from the first run
with the #90 reruns, the `skill` arm from #70; for Opus the run of 40 cases with `task-ovh-03` run again, and the run
of the 26 newer ones. The fields at the top (date, plugin and Claude version) are those of Haiku and Sonnet. The table
is the 35 cases before `task-mix-08`.

| | Haiku `mcp` | Haiku `skill` | Sonnet `mcp` | Sonnet `skill` |
| --- | --- | --- | --- | --- |
| correct | 103 / 105 | 105 / 105 | 70 / 70 | 70 / 70 |
| dutch-data calls per run, mean | 2.91 | 2.44 | 1.94 | 1.76 |
| runs with an error call | 22 | 14 | 9 | 3 |
| share of calls that errored | 8.8 % | 7.4 % | 6.6 % | 2.4 % |
| tokens in, mean | 102 292 | 132 283 | 83 797 | 123 532 |

### Opus 5.6 on plugin 0.9.0

40 cases, 2 runs per case per arm (160 runs). `eval:tasks:verify` confirmed all 40 expected answers against live data
on the same day.

| | `mcp` | `skill` |
| --- | --- | --- |
| correct | 80 / 80 | 78 / 80 |
| dutch-data calls per run, mean | 1.86 | 1.84 |
| runs with an error call | 3 | 4 |
| share of calls that errored | 3.4 % | 5.4 % |
| runs using a raw tool | 2 | 1 |
| identifier followed (follow cases) | 7 / 12 | 7 / 12 |
| tokens in, mean | 92 508 | 136 553 |
| list price, all runs | $11.62 | $22.32 |

- **Both misses are one outage.** `task-ovh-03` failed twice in the `skill` arm while data.overheid.nl answered HTTP
  502. Run again it was 2 of 2.
- **Skills buy Opus nothing measurable here**: the same calls and the same correctness, for 48 % more input tokens and
  almost twice the cost.
- Apart from the outage three calls were refused: 'Lobith' names several water locations (`task-rws-02`), and km 3 on
  the A12 does not exist (`task-rws-03`, twice).

Later that day 26 cases were added for the 13 sources that had none (2 each for rdw, pdok, lucht, bekendmakingen, raad,
algoritmes, woo, duo, rivm, kiesraad, rce, roo and cbg), again with 2 runs per case per arm (104 runs, $8.01 for the
`mcp` arm):

| | `mcp` | `skill` |
| --- | --- | --- |
| correct | 52 / 52 | 52 / 52 |
| dutch-data calls per run, mean | 1.98 | 2.00 |
| runs with an error call | 0 | 1 |
| tokens in, mean | 93 958 | 134 201 |

`task-raad-01` takes 9 to 11 calls, by choice: the second call can already hold the answer (the motie was withdrawn), and
Opus goes on to the decision list, the debate and what happened to the subject later.

### First run: the server alone is as correct as with skills

30 cases; 3 runs per case per arm on Haiku (180 runs), 2 on Sonnet (120 runs). No skill, description or tool had
been changed for it. Two grading fixes were applied first and both reports regraded from their transcripts: number
words now count ("Ten gantries"), which changed 3 verdicts on `task-ndw-02` from wrong to correct.

| | Haiku `mcp` | Haiku `skill` | Sonnet `mcp` | Sonnet `skill` |
| --- | --- | --- | --- | --- |
| correct | 87 / 90 (96.7 %) | 86 / 90 (95.6 %) | 59 / 60 (98.3 %) | 60 / 60 (100 %) |
| dutch-data calls per run, mean | 3.38 | 2.56 | 2.37 | 1.82 |
| runs with an error call | 25 / 90 | 10 / 90 | 13 / 60 | 6 / 60 |
| share of calls that errored | 10.9 % | 5.2 % | 13.4 % | 5.5 % |
| runs using a raw tool | 0 | 0 | 0 | 0 |
| identifier followed (follow cases) | 16 / 18 | 17 / 18 | 6 / 12 | 12 / 12 |
| tokens in, mean | 109 649 | 140 701 | 91 847 | 130 074 |

**The gap in correctness is noise.** Skill minus mcp is −1.1 points on Haiku (one run) and +1.7 points on Sonnet
(one run). At about 96 % correct over 90 or 60 runs, one arm's rate moves about 2 to 3 points by chance, so a gap
below about 6 points means nothing.

**The skills buy efficiency:**

- About a quarter fewer calls: Haiku 3.38 to 2.56, Sonnet 2.37 to 1.82.
- Half the error rate: 10.9 % to 5.2 % and 13.4 % to 5.5 % of calls.
- That costs 28 % (Haiku) and 42 % (Sonnet) more input tokens per run. Sonnet's cost was $3.74 for the mcp arm and
  $6.62 for the skill arm.

Error classes, read from the transcripts. "Shape" means a wrong parameter name or type, refused by the schema.
"Value" means a refused value or an upstream error.

| | shape | value |
| --- | --- | --- |
| Haiku `mcp` | 20 | 13 |
| Haiku `skill` | 4 | 9 |
| Sonnet `mcp` | 9 | 10 |
| Sonnet `skill` | 0 | 6 |

Shape errors are the main difference. They are partly a Claude Code effect: it defers MCP tool schemas behind
ToolSearch, and a model that calls a tool without loading its schema first guesses the parameter names. The skill
tables show those names. A client that sends every schema up front would avoid most of this class.

### What the skills supplied

On no task was `skill` right and `mcp` wrong in most runs. This is the knowledge that made the `mcp` arm slower or
once wrong. All seven were built into the server in #90.

| # | Knowledge | Seen in `mcp` | Where it lives now |
| --- | --- | --- | --- |
| 1 | Parameter names: `cbs_table_info` `table` (not `id`), `wetten_text` `wet` (not `bwb_id`), `rechtspraak_ruling` `ecli` is an array, `overheid_dataset` `id` (not `name`), `tk_document` `document`, `tk_text` `reference`, `ndw_matrix_signs` and `rws_road` `wegnummer` (not `road`), `overheid_route` `question` (not `query`) | 29 shape errors (Haiku 20, Sonnet 9); `task-cbs-01`, `task-rs-01`, `task-wet-01`, `task-mix-07`, `task-ovh-03`, `task-tk-02` | Parameter aliases and strict input (`src/core/param-alias.ts`) |
| 2 | An `agg` count comes back as the column `aantal`, so order by `aantal` | `task-ovh-02`: `order "count desc"` gave an upstream HTTP 400 in 3 / 3 Haiku runs | Parameter descriptions of `order` and `agg`, and the error |
| 3 | `overheid_query` on RDW `m9d7-ebf2` takes comparison filters and `count true` in one call | `task-ovh-01`: 5.3 calls (Haiku) and 3.0 (Sonnet) against 2.0 and 1.0 | Tool description: one worked example |
| 4 | "Registered road accidents" means `rws_accident_count` (BRON), which also does the per-inhabitant rate | `task-mix-02`, Sonnet run 1: wrong. It used CBS road deaths (71426ned, 40 people) instead of BRON fatal accidents (32) | Server instructions: one line per source that says what it covers |
| 5 | `politie_crimes` gives per-1000 rates itself with `perInhabitant` | `task-mix-03` and `task-mix-06`: 6.0 calls on Haiku against 2.3 and 2.7 | Tool description, first sentence |
| 6 | `rws_water_series`: `tot` is exclusive (one day is `van` D, `tot` D+1); "Lobith" needs a location code | `task-rws-02`: 3.0 calls against 1.0; 4 errors "van is not before tot" | Parameter description of `tot` |
| 7 | Never answer law text or article numbers from memory | `task-wet-03`, Haiku: 2 / 3 mcp runs and 3 / 3 skill runs made no call and named the wrong article (52, 55 or 56; it is 51) | Server instructions |

Where each kind of fact belongs, for clients without skills:

- **Server instructions** reach the model in most clients without a call, so they hold routing facts (rows 4 and 7).
  A test keeps them under 2 048 characters; Claude Code cuts at 4 096.
- **Tool and parameter descriptions** are what every client shows at call time, so they hold parameter facts (rows 1,
  2, 3, 5 and 6).
- **Error messages** reach the model exactly when it is wrong. They carry the recovery facts.
- **Resources** (for example the skill bodies as `dutch-data://skills/<name>`) could hold the long text, but most
  clients do not read them unless the model is told to. Not built.
- **Prompts** are templates the user picks, so the model never sees them on its own. Not built.

### Where the skill arm was worse or only slower

- `task-tk-01`, Haiku: 7.7 calls with the skill against 2.7 without. The tweede-kamer skill's full-text and
  Staatsblad rows (`tk_fulltext_search` kind `"staatsblad"`) sent Haiku through full-text search and `tk_text` before
  `tk_vote`. The mcp arm went `tk_search` then `tk_vote`.
- `task-mix-04`, Haiku: 10.3 against 8.0. `task-tk-02` and `task-rs-03`, Sonnet: 3.0 against 1.0 and 2.0 against
  1.0. The extra calls read the source document: slower, not worse.
- `task-wet-03`, Haiku: skill 0 / 3 against mcp 1 / 3. Same cause in both arms (row 7); the gap is noise. The skill
  arm never loaded the skill, because the model never decided to use a tool.
- Every skill run pays for the skill text: +31 000 (Haiku) and +38 000 (Sonnet) input tokens per run on average.

### Identifier links in results (#74): not needed

The `mcp` arm followed identifiers in 16 / 18 Haiku runs and 6 / 12 Sonnet runs, and every one of those answers was
correct. The six Sonnet misses:

- `task-tk-02` (2) and `task-rs-03` (2) answered from the first result. `tk_motions` and `rechtspraak_search` already
  held the vote and the ECLI, so the model never opened the document.
- `task-rs-01` (2) started with `rechtspraak_chain` on the ECLI it had, so no identifier came from an earlier result.

Models follow an identifier when they need one. The skill arm's 12 / 12 reflects skills telling the model to read
the source, not a model unable to find the next call. #74 was closed.

### #90: the server alone

Built the seven rows above for the `mcp` arm. `src/core/param-alias.ts` renames a guessed name when exactly one
parameter of the tool lists it and the value's type fits, for example `id` to `table` or `year` to `period`. Any
other unknown parameter is refused with a hint. Before, it was dropped without a word.

Five cases were added: `task-ovh-04`, `task-politie-04`, `task-rws-04`, `task-rws-05` and `task-wet-04`.

The `mcp` arm was rerun on the 17 cases with an errored call in the first run, plus the 5 new cases. Haiku ran 3
times per case and Sonnet 2. Before and after, on the 17 cases:

| | Haiku before | Haiku after | Sonnet before | Sonnet after |
| --- | --- | --- | --- | --- |
| correct | 48 / 51 | 49 / 51 | 33 / 34 | 34 / 34 |
| dutch-data calls per run | 4.57 | 3.82 | 2.82 | 2.29 |
| share of calls that errored | 14.2 % | 10.8 % | 19.8 % | 9.0 % |

Row 1 shows most of the gain: Haiku errored on 17.9 % of calls before and 7.5 % after, and Sonnet on
25.6 % before and 3.1 % after. `task-wet-03` (row 7) went from 1 / 3 to 3 / 3 on Haiku. What still errors:

- `{}` schema probes, mostly Sonnet.
- The ambiguous "Lobith". The error lists both codes, and the next call succeeds.
- Guesses with no clear target, such as `query` on `cbs_population` or `rechtspraak_search`. The hint lists the
  parameters.

Strict input also turns some silent drops into errors. A guess that used to be ignored now costs one refused call,
but it no longer runs with a wrong scope.

Two control runs:

- No harm: Haiku `mcp` on all 35 cases, 1 run, gave 35 / 35 correct, 3.31 calls per run and 11.2 % errored calls.
- The skill arm on the 22 cases, Haiku, 3 runs, gave 66 / 66 correct. On the 17 cases with a baseline it went from
  47 / 51 to 51 / 51, with 2.98 to 3.14 calls per run and 7.2 % to 8.8 % errored calls. That is noise, not harm.

### #70: shorter skills

Cut from the skills what the server already says (cache lifetimes, output field lists, parameter specs, null and
TOON lines) and wrote each shared caveat once. The nine `SKILL.md` files went from 140 437 to 128 534 bytes (−8.5 %).
The `skill` arm ran on all 35 cases before (on `d767563`) and after, with the same server code: Haiku 3 runs per
case, Sonnet 2.

| | Haiku before | Haiku after | Sonnet before | Sonnet after |
| --- | --- | --- | --- | --- |
| correct | 105 / 105 | 105 / 105 | 70 / 70 | 70 / 70 |
| dutch-data calls per run | 2.51 | 2.44 | 1.67 | 1.76 |
| runs with an error call | 18 | 14 | 1 | 3 |
| share of calls that errored | 8.0 % | 7.4 % | 0.9 % | 2.4 % |
| tokens in, mean | 136 217 | 132 283 | 124 895 | 123 532 |
| per-run means of tokens in | 133 616 – 140 282 | 128 276 – 141 875 | 124 533 – 125 258 | 123 153 – 123 911 |

The token saving is small and, on Haiku, inside the run-to-run spread. Sonnet's spread is narrow, and its drop of
about 1 400 tokens per run is consistent. Runs that make one call show the expected effect: `task-cbs-03` and
`task-politie-02` on Haiku lost about 1 000 to 2 600 tokens each.

**The first cut went too far.** Without the rws and ndw tool tables, the cbs, wetten and overheid argument rows and
the rws `afloop` values, Haiku guessed `country`, `naam`, `ernst` and `"Dodelijk"`, and refused calls doubled. Those
passages were restored; the numbers above are with them. The rule since: a row that shows argument names stays in the
skill, even where a tool description says the same.

The Haiku "after" column is the full run before the `afloop` values came back, with its three rws accident cases
(`task-rws-03`, `task-rws-05`, `task-mix-02`) taken from a rerun after. Sonnet's two extra error runs are
`task-cbs-03` (`compareTo` later than `period`, in both runs, also after loading the schema) and `task-rws-03` (km 3
on the A12, see below). Neither touches a trimmed passage.

### Worst tasks in the first run

| case | result | cause (from the transcripts) |
| --- | --- | --- |
| `task-wet-03` | Haiku mcp 1 / 3, skill 0 / 3; Sonnet 4 / 4 | answered from memory with no call, wrong article. Haiku mcp 3 / 3 after #90 |
| `task-rws-03` | Haiku 2 / 3 in each arm; Sonnet 4 / 4 | read "hectometerpaal 30" as km 3.0, where the A12 has no post, and answered for Leidschendam-Voorburg. The case is kept: posts carry km values (30,0) |
| `task-mix-02` | Sonnet mcp 1 / 2 | CBS road deaths instead of registered accidents (row 4) |
| `task-cbs-01` | all correct; mcp 5.0 / 7.0 calls against 3.3 / 3.0 | `id` instead of `table` (row 1) |
| `task-rs-01` | all correct; Haiku mcp 6.7 against 3.7 | `ecli` passed as a string (row 1) |
| `task-ovh-02` | all correct; Haiku mcp 4.7 against 3.0 | order by `count` (row 2) |
| `task-ovh-01` | all correct; mcp 5.3 / 3.0 against 2.0 / 1.0 | schema discovery before the query (row 3) |
| `task-wet-01` | all correct; Haiku mcp 7.7 against 4.7 | `bwb_id` instead of `wet` (row 1) |
| `task-tk-01` | all correct; Haiku skill 7.7 against 2.7 | the skill's full-text rows |
| `task-rws-02` | all correct; Haiku mcp 3.0 against 1.0 | `tot` is exclusive, ambiguous location (row 6) |

## Open

Ranked by expected gain.

1. **Find out whether #90 lowered Haiku routing.** Run `b18f993` and main again with 3 runs per case, then read
   what #90 changed for the five cases that dropped (see "How much a run moves"). route-088 first: Haiku picked
   `rws_accidents` before #90 and not after.
2. **A new routing baseline with 2 or 3 runs per case**, including route-122 to route-126, for every model: the
   stored per-case results predate the wider lists of "Fair first steps accepted". A full run takes about 35 minutes
   per run of the set on Haiku.
3. **Trigger cases that expect overheid-data** for a question that a newer source now answers: `ovh-raak-08`,
   `ovh-raak-12`, `wet-bijna-04`. Move or reword them.
4. **route-088 on Haiku**: `rws_road` first on main, in both runs. Read what #90 changed in the `rws_road` and
   `rws_accidents` descriptions.
5. **route-018 and route-045** need another approach than a description sentence (see "Tried, no gain" below):
   for example the tool's name or parameters, or accepting the lookup that Haiku makes.
6. **`task-tk-01`**: Haiku takes more calls with the tweede-kamer skill than without. The full-text row is not the
   cause (see below). Read the transcripts of a skill-arm run to see which rows it follows.
7. **cbs-data and wetten skill descriptions**: lowest trigger rates on Sonnet and Opus. Only worth it if reading the
   skill improves the answer. The task runs say it does not change correctness.

Tried, no gain (2026-12-20, before on main, after on the change, same hour):

| change | case | before | after |
| --- | --- | --- | --- |
| `politie_find_region`: "Politie tools take their codes from here, not from cbs_region or cbs_codes." | route-018 | Haiku 0 of 3, Sonnet 1 of 3 | Haiku 0 of 3, Sonnet 0 of 3 |
| `tk_register`: description opens with "Who has the most nevenfuncties" | route-045 | Haiku 3 of 13, Sonnet 3 of 3 | Haiku 4 of 13, Sonnet 3 of 3 |
| tweede-kamer skill, full-text row: "not for votes: use `tk_dossier`, `tk_vote` or `tk_votes` first" | `task-tk-01`, Haiku, skill arm | correct 3 of 3; 4, 5, 6 calls | correct 3 of 3; 5, 8, 8 calls |

None of the three was kept. Together with the two wordings for route-088, that is five description sentences that
did not move a first-tool choice: a sentence in a description is a weak lever for these cases.

Done: overheid-data's description names rws and ndw as siblings. Haiku loaded the skill on 1 of its 20 trigger
cases before and after, so the numbers did not move, as expected.

Decided, no work:

- **The dutch-data router skill stays as it is.** It loaded 0 times on its own cases, while multi-source routing is
  100 %: the server instructions do the routing. A skill that does not load costs only its description.
