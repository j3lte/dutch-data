# Skill evals

## What it measures

For each question and model, two things: which of the plugin's 9 skills Claude Code loads (Skill tool calls), and
which dutch-data tool it calls first.

Each case is one headless `claude -p` run with the whole plugin loaded, so the skills compete as they do for a user.
A skill loaded after the first tool call still counts as loaded.

## Running

```sh
bun run eval:skills [flags]
```

| Flag | Meaning |
| --- | --- |
| `--model <id>` | Model to test (default `claude-haiku-5-5`). |
| `--set triggers\|routing\|all` | Which question sets to run (default `all`). |
| `--skill <name>` | Only that skill's trigger cases, and routing cases that list it. |
| `--ids a,b` | Only these case ids. |
| `--limit <n>` | Only the first n selected cases. |
| `--runs <n>` | Runs per case (default 1). |
| `--concurrency <n>` | Parallel runs (default 3). |
| `--timeout <seconds>` | Per-run timeout (default 120). |
| `--resume <report.json>` | Continue a stopped run: finished case runs are carried over. |
| `--transcripts` | Also keep the raw stream-json of every run. |
| `--dry-run` | List the selected cases and the exact `claude` argv. Starts nothing. |
| `--out <dir>` | Report directory (default `.claude/docs/evals`). |

```sh
bun run eval:skills --dry-run --limit 5
bun run eval:skills --set triggers --skill wetten --runs 2
bun run eval:skills --model claude-sonnet-5-5 --set routing --concurrency 2
```

It uses the runner's Claude Code login (subscription or API key). Every case is a real model call. It is not part of
CI.

Reports go to `.claude/docs/evals/` (gitignored) and never into git.

Exit codes:

- `0`: ok.
- `1`: isolation problem, or `claude` did not start.
- `2`: usage or rate limit. Continue with the `--resume` command the runner prints.

## Isolation

Each run starts `claude` with this argv, the question on stdin:

```
claude -p --model <model> --output-format stream-json --verbose --include-hook-events --no-session-persistence \
  --setting-sources "" --plugin-dir <repo> --permission-mode dontAsk --allowed-tools "Skill ToolSearch Read Glob Grep"
```

Environment: `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, `ENABLE_CLAUDEAI_MCP_SERVERS=false` (claude.ai connectors
otherwise load from the account), `WETTEN_INDEX=off`, a temp `CACHE_DIR`. The cwd is a temp empty
directory.

`--setting-sources ""` loads no user, project or local settings. So no personal plugins, skills, hooks, MCP servers
or claude.ai connectors. The plugin comes in through `--plugin-dir`.

`--strict-mcp-config` is not used: it also drops the plugin's own MCP server.

The init message of every run is checked (`scripts/evals/isolation.ts`): only the dutch-data plugin and its server,
no hook events, no memory, no personal skills. The runner stops on the first polluted run.

Claude Code's built-in skills stay visible. Every user has them.

## No upstream traffic

The dutch-data tools are not in `--allowed-tools`, so `--permission-mode dontAsk` denies the call. The runner also
kills the process group at the first dutch-data `tool_use`. A run whose temp `CACHE_DIR` holds any file counts as a
problem.

## Reading the numbers

Scoring is deterministic code (`scripts/evals/score.ts`). No model judges.

Triggers, per skill:

- `raak`: the expected skill was loaded.
- `gemist`: the expected skill was not loaded.
- `vals`: the skill was loaded where another skill, or none, was expected.
- `fout`: timeout or failed run. Counted nowhere else.

Two router rules:

- `dutch-data` loaded next to a data skill is a `vals` only when no skill was expected.
- A data skill loaded on a case that expects `dutch-data` is not a `vals`.

Routing, per source family:

- `goed`: the first dutch-data tool is in `eerste_tool`.
- `fout`: the first tool is another dutch-data tool.
- `geen`: no dutch-data tool was called.
- `skills ok`: every skill in the case's `skills` was loaded.

Two coverage lists: registry tools that no case lists in `eerste_tool`, and tools that no run called first.

## Baseline findings

First baseline: 2026-12-20, plugin 0.5.1, Claude Code 2.1.353. 301 cases (180 trigger, 121 routing), 3 runs per case
on `claude-haiku-5-5`, `claude-sonnet-5-5` and `claude-opus-5-5`: 903 runs per model, none failed. The numbers are in
`evals/baseline.json`. These are findings only: no description was changed with this run. It was measured on main
after #80. #81 and #83 merged during the run: they change results and skill bodies, not a skill or tool description.

The tables below are that first run. `evals/baseline.json` now holds the numbers after the update below.

### Update 2026-12-20: case fixes and two tool descriptions (#85)

What changed:

- **Case fixes.** Fair first steps added to `eerste_tool`: route-022 and route-030 `politie_crime_types` (the
  category code), route-039 `politie_tables` (the table id), route-055 `tk_motions` (filters on a title word),
  route-061 `tk_document` (lists the bijlagen), route-072 `rechtspraak_values` (the exact area name), route-112
  `tk_fulltext_search`, route-117 `cbs_search_tables` (CBS has vehicle-fleet tables per gemeente). dd-raak-05 now
  names a gemeente (Zwolle). The stored runs were rescored; only dd-raak-05 was run again (3 runs, all models).
- **`dutch_data_sources`** got: "Not for government data outside these sources (RDW, KNMI, Kiesraad): use
  overheid_route."
- **`cbs_search_tables`** got: "Not for election results (Kiesraad) or vehicle registrations by make (RDW): use
  overheid_route."
- **`rws_accident_count`: no change.** Two wordings ("Counts only: …, use rws_accidents" at the end, and "Only
  numbers, never the accidents themselves: …" at the start) left route-088 on Sonnet at 0 of 3 and 0 of 2. BRON has
  no road number and the list stops at 100, so a count first may be a sizing step; the case is kept as it is for now.

Before and after, right first tool. On trigger cases a run is right when its first tool belongs to the expected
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

No family dropped. On Sonnet, the cbs-data skill loaded less often on the cbs cases run again (15 of 24 runs before,
5 of 16 after); the first tool stayed right. Watch it in the next run.

How `baseline.json` is built now: Haiku routing is the run above (1 run per case); Haiku and Sonnet keep the first
run for every case that was not run again, and take the new runs for the cases above (`perCase` holds the run count
per case). The Sonnet runs for the `dutch_data_sources` cases were made before the `cbs_search_tables` change. Opus
keeps the first run except dd-raak-05: no Opus runs for this update.

### Headline

| | Haiku | Sonnet | Opus |
| --- | --- | --- | --- |
| Routing: right first tool (of 363 runs) | 82 % | 93 % | 94 % |
| Trigger rate: expected skill loaded (of 447 runs) | 6 % | 38 % | 32 % |
| Right source on a single-source `raak` case, with or without the skill (of 288) | 90 % | 95 % | > 99 % |
| False triggers on `bijna` cases (of 216 runs) | 3 | 0 | 1 |
| Routing runs that loaded every expected skill (of 363) | 18 | 95 | 62 |

The main finding: **models skip the skill and go straight to the right tool.** Most `gemist` runs are not wrong. The
model called a tool of the expected source without loading its skill first ("tool bypass"). On single-source `raak`
cases: Haiku 239 of 288 runs, Sonnet 141, Opus 181. So the trigger rate measures how often the skill text gets read,
not whether the question reaches the right source. The tool descriptions do most of the routing.

### Trigger rate per skill

`raak / (raak + gemist)`.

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
- dutch-data (the router) loaded in 0 of 36 runs on its own cases, on every model. On multi-source questions models call the first
  source's tool, or load one source skill. They still route well: routing family `dutch-data` is 100 % on all three.
- **Haiku loads skills rarely, and that is model behaviour, not a runner artefact.** The skill list is in Haiku's
  context: a probe with the runner's flags listed all 9 `dutch-data:*` skills and quoted their descriptions. With
  `ENABLE_TOOL_SEARCH=false` (all 132 tools loaded, none deferred) Haiku called the MCP tools directly and still loaded
  no skill. Sonnet loads skills with the same flags. In the full run Haiku loaded the expected skill in 27 of 447 runs.

### False triggers on `bijna`

`bijna` cases are near misses that must not load the file's skill. Out of 216 runs per model: Haiku 3 (rechtspraak 2,
tweede-kamer 1), Sonnet 0, Opus 1 (wetten, on `wet-bijna-03`, case law about an artikel). No skill over-triggers.
The descriptions have room to get broader before false triggers become a problem.

### Routing accuracy per source

`goed / (goed + fout + geen)`, first dutch-data tool.

| family | Haiku | Sonnet | Opus |
| --- | --- | --- | --- |
| cbs | 0.86 | 0.96 | 0.94 |
| politie | 0.77 | 0.88 | 0.95 |
| tk | 0.85 | 0.96 | 0.92 |
| rechtspraak | 0.80 | 1.00 | 1.00 |
| wetten | 0.78 | 1.00 | 1.00 |
| rws | 0.90 | 0.83 | 0.93 |
| ndw | 1.00 | 1.00 | 1.00 |
| overheid | 0.57 | 0.80 | 0.87 |
| dutch-data | 1.00 | 1.00 | 1.00 |
| totaal | 0.82 | 0.93 | 0.94 |

overheid is the weakest family on every model. Haiku calls `dutch_data_sources` first in 40 runs, often on government
data outside the eight sources (RDW, Kiesraad, KNMI, Woo, DUO). That tool's description says "Call first when unsure"
and does not point onward to `overheid_route`. Sonnet does this 11 times, Opus 5.

### Worst cases per model

A run counts as bad here when it reached the wrong source or the wrong first tool. Tool bypass (right source, no skill)
is not counted, because it is the norm. Haiku has 61 cases with at least one bad run, Sonnet 23, Opus 13. Ten worst
per model, then the reading.

Haiku (all 3 of 3 runs bad unless noted):

| case | expected | got | reading |
| --- | --- | --- | --- |
| route-018 | `politie_find_region` | `cbs_region`, `cbs_codes` | wijk code question; CBS and politie share the codes |
| route-022 | `politie_crimes` | `politie_crime_types` | looks up the category code first: a fair first step |
| route-039 | `politie_raw`, `politie_table_info` | `politie_tables` | finds the table id first: a fair first step |
| route-055 | `tk_search` | `tk_motions` | `tk_motions` filters on an onderwerp word too: case too strict |
| route-061 | `tk_attachments` | `tk_document` | `tk_document` also lists bijlagen |
| route-072 | `rechtspraak_search` | `rechtspraak_values` | looks up the area name first: a fair first step |
| route-083 | `wetten_raw` | `dutch_data_sources` | unsure, asks the server first |
| route-101 | `overheid_sources` | `dutch_data_sources` | "curated register" read as the server's own source list |
| ovh-raak-01 | overheid-data | `dutch_data_sources`, `cbs_search_tables` | RDW vehicle question sent to CBS |
| ovh-raak-09 | overheid-data | `cbs_search_tables` | Kiesraad election question sent to CBS |

Sonnet:

| case | expected | got | reading |
| --- | --- | --- | --- |
| dd-raak-05 | dutch-data | no tool | names no gemeente, so the model asks which one: case is ambiguous |
| ovh-raak-03 | overheid-data | no tool | answers "which API" (KNMI) from knowledge |
| ovh-raak-04 | overheid-data | no tool | same, Luchtmeetnet |
| ovh-raak-12 | overheid-data | no tool | same, BAG/BRK (PDOK) |
| route-018 | `politie_find_region` | `cbs_region`, `cbs_neighbourhood` | as Haiku |
| route-039 | `politie_raw`, `politie_table_info` | `politie_tables` | as Haiku |
| route-055 | `tk_search` | `tk_motions` | as Haiku |
| route-088 | `rws_accidents` | `rws_accident_count` | the list with parties and weather goes to the count tool |
| route-117 | `overheid_query`, `cbs_population`, `overheid_route` | `cbs_search_tables` | CBS has vehicle-fleet tables: a fair first step |
| wet-bijna-03 | rechtspraak | `wetten_text` | case law about an artikel; reads the artikel first |

Opus (3 of 3 unless noted):

| case | expected | got | reading |
| --- | --- | --- | --- |
| dd-raak-05 | dutch-data | no tool | as Sonnet |
| route-018 | `politie_find_region` | `cbs_neighbourhood` | as Haiku |
| route-055 | `tk_search` | `tk_motions` | as Haiku |
| route-112 | `tk_motions`, `rechtspraak_search` | `tk_fulltext_search` | full-text search on the topic: a fair first step |
| route-116 | `cbs_search_tables`, `politie_crimes` | `cbs_table_info` | knows the Veiligheidsmonitor table id already |
| route-117 | `overheid_query`, `cbs_population`, `overheid_route` | `cbs_search_tables` | as Sonnet |
| route-041 (2/3) | `tk_person`, `tk_members` | `tk_committees` | starts from the commissies part of the question |
| route-088 (2/3) | `rws_accidents` | `rws_accident_count`, `rws_road` | as Sonnet |
| wet-bijna-03 (2/3) | rechtspraak | `wetten_text` | as Sonnet |
| ovh-raak-09 (1/3) | overheid-data | `cbs_search_tables` | as Haiku |

Many routing misses are fair first steps that the case does not accept: route-022, route-039, route-055,
route-061, route-072, route-112, route-117, and route-030 (`politie_crime_types` before `politie_geojson`). Those are
case fixes, not description fixes.

### What to change next

Ranked by expected gain. Each change gets its own before/after run against this baseline. Items 1 to 4 were done in
#85 (see the update above); item 3 was dropped there.

1. **`dutch_data_sources` tool description:** name `overheid_route` for government data outside the eight sources.
   Targets Haiku's 40 detours and overheid routing (Haiku 0.57). Largest expected gain on the smallest model.
2. **Case fixes in `evals/routing.json`:** accept the fair first steps listed above in `eerste_tool`, and rewrite
   dd-raak-05 so it names a gemeente. Not a description change, but it removes noise from every later comparison.
   Re-run the touched cases and update the baseline in the same PR.
3. **`rws_accident_count` tool description:** say it only counts, and send lists with parties, weather or road to
   `rws_accidents`. Fixes route-088 (Sonnet 3 of 3, Opus 2 of 3).
4. **`cbs_search_tables` tool description:** say elections (Kiesraad) and vehicle registrations (RDW) are elsewhere
   (`overheid_route`). Fixes ovh-raak-01 (Haiku 3 of 3, Sonnet 2 of 3) and
   ovh-raak-09 (Haiku 3 of 3, Opus 1 of 3).
5. **cbs-data and wetten skill descriptions:** lowest trigger rates on Sonnet and Opus. Only worth it if reading the
   skill improves the answer after the first tool. These evals stop at the first tool, so this needs a later, deeper
   eval to show a gain.
6. **dutch-data router description:** loaded 0 times, while multi-source routing is already 100 %. Low gain. Rather
   decide whether the router needs to load at all.
7. **overheid-data description does not name rws and ndw as siblings** (it routes to cbs-data, politie-data,
   tweede-kamer, rechtspraak and wetten, and lists Rijkswaterstaat under what it covers). The numbers show no harm:
   no model loaded overheid-data on an rws or ndw question, and the rws/ndw near misses in the overheid-data file
   (ovh-bijna-02, -05) went to `rws_water_now` and `ndw_traffic_now` on every model. Fix it for consistency only.
   Lowest expected gain.

## Task mode

Trigger and routing runs stop at the first tool call. Task mode lets the run finish: a whole question goes in, the
dutch-data tools really run, and the final answer is graded by code against expected ids and numbers.

```sh
bun run eval:skills --set tasks [--arm mcp|skill] [--model <id>] [--runs <n>] [--skill <name>] [--ids a,b]
```

Flags work as above, with these differences: `--set tasks` selects `evals/tasks.json` (`--set all` still means
triggers and routing only); `--skill` selects tasks whose `skills` contain it; `--timeout` defaults to 300 seconds;
`--arm` runs one arm only (default: both). The resume key is `<id>#<arm>#<run>`, and the printed resume command keeps
`--set tasks`.

Arms. Both allow `--allowed-tools "Skill ToolSearch Read Glob Grep mcp__plugin_dutch-data_dutch-data"`.

- `mcp`: the dutch-data MCP server alone, no plugin, so no dutch-data skills. The argv is the trigger argv with
  `--plugin-dir <repo>` replaced by `--mcp-config <file>` (not `--strict-mcp-config`: without it the tool list equals
  the plugin run's). The runner writes the config once per session into a temp dir and removes it at the end:
  `bun dist/dutch-data.js mcp` with `OUTPUT_FORMAT=toon`, `RAW_TOOLS=true`, `SOURCES=` (the plugin's `userConfig`
  defaults). The server is named `plugin_dutch-data_dutch-data` on purpose: Claude Code then names its tools exactly
  `mcp__plugin_dutch-data_dutch-data__<tool>`, as in the plugin run, so parsing and grading need no change. It needs
  `dist/dutch-data.js` (`bun run build`) and `bun` on the PATH.
- `skill`: the plugin (server plus all skills) and `--append-system-prompt` with exactly:

```
Before you use a dutch-data tool, load the dutch-data skill that matches the question.
```

Run both arms to measure what the skills and that one line add to the bare tools. The skill-timing rows of the report
are `n/a` for the `mcp` arm.

Recorded per run: the ordered tool calls (name, error or not), the plugin skills loaded and whether each came before
the first dutch-data call, the number of dutch-data calls and how many errored, the raw tools used (`*_raw`,
`overheid_get`, `overheid_ckan`), the answer, tokens in (input plus cache) and out, cost and turns. Reports are
`<stamp>-<model>-tasks.json` and `.md` in the report directory (gitignored: the JSON holds answers).

Grading (`scripts/evals/grade.ts`, no model judge):

- Numbers in the answer are read under the Dutch and the English convention (`1.234`, `1,234`, `1 234`, non-breaking
  and thin spaces, decimals, a minus, `%` ignored) and scale words (`miljoen`, `miljard`, `duizend`, `million`,
  `billion`, `thousand`, `mln`, `mld`) give extra readings. A value matches when some reading lies within its
  `tolerance` (default: exact).
- Matching is lenient: every plain digit run in the answer is also a candidate on its own (`1.234` yields 1234, 1.234,
  1 and 234). A tiny expected value such as 3 is therefore a weak check; prefer larger values or add an id.
- Number words count as extra readings, whole words only, case-insensitive: English zero to twenty, Dutch nul, twee to
  twintig, and `één`/`eén`. Not plain `een` (the article "a"), and no compound forms (`tienduizend`, `twenty-one`).
- An id matches as a case-insensitive substring (whitespace collapsed), or as a regex when written `/…/flags`.
- `idsOk`: at least one id matches (true without ids). `valuesOk`: every value matches. `toolsOk`: at least one
  expected tool was called.
- Verdicts: `correct` (idsOk, valuesOk and toolsOk), `no value` (the answer holds no number, or for id-only cases
  no id and no number), `not finished` (run did not end on its result line, result error, empty answer), else `wrong`.
- Follow: `follow.id` is one id or a list (any of). `followOk` is true when a call to a `follow.to` tool carries an
  id that an earlier dutch-data result already showed. `followCalled` is true when such a tool was called at all.
  Following is reported separately and never changes the verdict.

One cache directory is shared by all runs of a session (`dd-eval-tasks-cache-*` in the temp dir, removed at the end),
so repeated runs do not repeat upstream requests. It is the only place a run may write: each run's temp `cwd` must stay
empty, and a file left there is an isolation problem.

Isolation is checked on every run and the runner stops at the first problem (exit 1). The `skill` arm uses the same
check as the other modes. The `mcp` arm uses a variant (`checkMcpArmIsolation`): exactly one MCP server,
`plugin_dutch-data_dutch-data`, connected; no external plugin; no skill starting with `dutch-data:`; no foreign
namespaced skill, personal skill, memory path or hook event. For both arms, every `mcp__*` tool in the init message must
start with `mcp__plugin_dutch-data_dutch-data__` or be Claude Code's own `mcp__claude-code-remote__` (a built-in
present in both arms, not allowed by `--allowed-tools`); a claude.ai connector tool, for example, is a problem. A usage
limit gives exit 2 and a resume command.

`bun run eval:tasks:verify [--ids a,b]` runs every case's `check` commands with `node dist/dutch-data.js` (live
requests, one at a time, temp cache) and reports `ok` or `DRIFT` with what is missing; exit 1 on drift. It tests that
the expected ids and values still occur in the data. `bun run eval:baseline:tasks <report.json>...` writes
`evals/baseline-tasks.json` (numbers only: per model its `runsPerCase`, per arm the summary counts, per case `[correct, runs]`
per arm; reports of different models may have different run counts).

`bun run eval:tasks:regrade <report.json>...` grades finished reports again with the current grader and `evals/tasks.json`,
for example after a grading rule or a case changed. It needs the transcripts of the run (`--transcripts`), which the
runner keeps in a directory next to the report with the report's name without extension, one
`<id>-<arm>-<run>.jsonl` per run. It replaces only the grade fields (`verdict`, `idsOk`, `valuesOk`, `toolsOk`,
`followOk`, `followCalled`), sets `meta.regraded`, rewrites the `.json` and `.md`, and lists every changed verdict as
`id#arm#run old -> new`. A missing transcript leaves that report untouched and exits 1.

`evals/tasks.json` is an array of:

```json
{
  "id": "task-cbs-01",
  "vraag": "…",
  "skills": ["cbs-data"],
  "expect": {
    "ids": ["03759ned"],
    "values": [{ "value": 374238 }, { "value": 12.5, "tolerance": 0.1 }],
    "tools": ["cbs_population", "cbs_query"],
    "follow": { "to": ["rechtspraak_ruling"], "id": "ECLI:NL:HR:2024:1000" }
  },
  "check": [["cbs", "population", "--region", "GM0344"]],
  "checkValues": [{ "value": 374238 }]
}
```

Ids are `task-<cbs|politie|tk|rs|wet|rws|ndw|ovh|mix>-NN`. `skills` (non-empty) are the skills a good run loads;
`expect.tools` (non-empty) are registry tools of which at least one must be called; at least one of `ids` or `values`
is required. `check` is a list of CLI argvs (after `dutch-data`) whose output must still hold the expected ids and
`checkValues` (default `expect.values`). The usual rules apply: ids and questions are unique across all sets, and a
question must not copy a quoted description phrase. No local paths, session ids or e-mail addresses in a case.

## Task findings

First task baseline: 2026-12-20, plugin 0.5.1, Claude Code 2.1.353, 30 cases. Runs per case per arm: 3 on
`claude-haiku-5-5` (180 runs) and 2 on `claude-sonnet-5-5` (120 runs). All 300 planned runs finished, with no limit
pauses and no isolation stop. The numbers are in `evals/baseline-tasks.json`. Two grading fixes were applied before the
numbers were taken, and both reports were regraded from their transcripts (`eval:tasks:regrade`). Number words now
count ("Ten gantries"), which changed 3 verdicts on `task-ndw-02` from wrong to correct. These are findings only:
no skill, description or tool changed with this run. It was measured on main before #86 merged. #86 adds one
"not for … use overheid_route" sentence to the `dutch_data_sources` and `cbs_search_tables` descriptions, which may
touch `task-ovh-01` and `task-ovh-02`.

**Opus is not measured yet.** Add it with
`bun run eval:skills --set tasks --model claude-opus-5-5 --runs 2`, then rebuild the baseline from all three reports
with `bun run eval:baseline:tasks <haiku.json> <sonnet.json> <opus.json>`.

The question behind the arms: this server is also used by agents and models outside Claude Code, where skills do not
exist. `mcp` is that case: the server alone. `skill` adds the plugin's skills and one line telling the model to load
the matching skill first.

### Update 2026-12-20: the server alone (#90)

#90 built the seven items in (b) below for the `mcp` arm:

- Item 1: parameter aliases and strict input. `src/core/param-alias.ts` renames a guessed name when exactly one
  parameter of the tool lists it and the value's type fits, for example `id` to `table` or `year` to `period`. Any
  other unknown parameter is refused with a hint. Before, it was dropped without a word.
- Items 2, 3, 5 and 6: description and error fixes.
- Items 4 and 7: one line per source in the server instructions.

Five cases were added: `task-ovh-04`, `task-politie-04`, `task-rws-04`, `task-rws-05` and `task-wet-04`.

The `mcp` arm was rerun on the 17 cases with an errored call in the baseline, plus the 5 new cases. Haiku ran 3 times
per case and Sonnet 2. Before and after, on the 17 cases:

| | Haiku before | Haiku after | Sonnet before | Sonnet after |
| --- | --- | --- | --- | --- |
| correct | 48 / 51 | 49 / 51 | 33 / 34 | 34 / 34 |
| dutch-data calls per run | 4.57 | 3.82 | 2.82 | 2.29 |
| share of calls that errored | 14.2 % | 10.8 % | 19.8 % | 9.0 % |

Item 1 shows most of the gain: Haiku errored on 17.9 % of calls before and 7.5 % after, and Sonnet on 25.6 % before
and 3.1 % after. `task-wet-03` (item 7) went from 1 / 3 to 3 / 3 on Haiku. What still errors:

- `{}` schema probes, mostly Sonnet.
- The ambiguous "Lobith". The error lists both codes, and the next call succeeds.
- Guesses with no clear target, such as `query` on `cbs_population` or `rechtspraak_search`. The hint lists the
  parameters.

Strict input also turns some silent drops into errors. A guess that used to be ignored now costs one refused call,
but it no longer runs with a wrong scope.

Two control runs were also made:

- No harm: Haiku `mcp` on all 35 cases, 1 run, gave 35 / 35 correct, 3.31 calls per run and 11.2 % errored calls.
- The skill arm on the 22 cases, Haiku, 3 runs, gave 66 / 66 correct. On the 17 cases with a baseline it went from
  47 / 51 to 51 / 51, with 2.98 to 3.14 calls per run and 7.2 % to 8.8 % errored calls. That is noise, not harm.

`evals/baseline-tasks.json` now holds the latest runs per case and arm. The rerun cases replace their baseline runs,
and the other cases keep theirs. Sonnet's `skill` arm was not rerun, so it has no runs on the 5 new cases.

### Update 2026-12-20: shorter skills (#70)

#70 cut from the skills what the server already says (cache lifetimes, output field lists, parameter specs, null and
TOON lines) and wrote each shared caveat once. The nine `SKILL.md` files went from 140 437 to 128 534 bytes (−8.5 %).
The `skill` arm ran on all 35 cases before (on d767563) and after, with the same server code: Haiku 3 runs per case,
Sonnet 2.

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

The first cut went too far. Claude Code defers MCP tool schemas, so a model often calls a tool without loading its
schema, and a skill's tool table is then the only place it reads the argument names (see (a) below). Without the rws
and ndw tool tables, the cbs, wetten and overheid argument rows and the rws `afloop` values, Haiku guessed `country`,
`naam`, `ernst` and `"Dodelijk"`, and refused calls doubled. Those passages were restored; the numbers above are with
them. Rows that show argument names stay in the skills, even where a tool description says the same.

The Haiku "after" column is the full run before the `afloop` values came back, with its three rws accident cases
(`task-rws-03`, `task-rws-05`, `task-mix-02`) taken from a rerun after. Sonnet's two extra error runs are
`task-cbs-03` (`compareTo` later than `period`, in both runs, also after loading the schema) and `task-rws-03` (km 3
on the A12, see the worst tasks). Neither touches a trimmed passage.

`evals/baseline-tasks.json` now holds these `skill` runs for both models; the `mcp` runs are unchanged.

### Headline

| | Haiku `mcp` | Haiku `skill` | Sonnet `mcp` | Sonnet `skill` |
| --- | --- | --- | --- | --- |
| correct | 87 / 90 (96.7 %) | 86 / 90 (95.6 %) | 59 / 60 (98.3 %) | 60 / 60 (100 %) |
| dutch-data calls per run, mean | 3.38 | 2.56 | 2.37 | 1.82 |
| runs with an error call | 25 / 90 | 10 / 90 | 13 / 60 | 6 / 60 |
| share of calls that errored | 10.9 % | 5.2 % | 13.4 % | 5.5 % |
| runs using a raw tool | 0 | 0 | 0 | 0 |
| identifier followed (follow cases) | 16 / 18 | 17 / 18 | 6 / 12 | 12 / 12 |
| tokens in, mean | 109 649 | 140 701 | 91 847 | 130 074 |

### (a) The gap between the arms

Correctness: skill minus mcp is −1.1 points on Haiku (one run) and +1.7 points on Sonnet (one run). This is noise.
At about 96 % correct over 90 or 60 runs, one arm's rate moves about 2 to 3 points by chance, so a gap below about 6
points means nothing. Per source, the arms are equal everywhere except `wet` on Haiku (mcp 7 / 9, skill 6 / 9: the
same cause in both arms, see `task-wet-03` below) and `mix` on Sonnet (mcp 13 / 14, skill 14 / 14: one run).

**On these 30 tasks, the server alone gives correct answers as often as the server with skills.** The skills buy
efficiency rather than correctness:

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

Shape errors are the main difference. They are partly a Claude Code effect. Claude Code defers MCP tool schemas
behind ToolSearch, and only `dutch_data_sources` has `alwaysLoad`. A model that calls a tool without loading its
schema first guesses the parameter names. The skill tables show those names; without them the model guesses wrong.
A client that sends every schema up front would avoid most of this class, but the guesses show which names are not
guessable (list below).

### (b) What the skills supplied, and where it must live for MCP-only clients

No task met the bar: on no task was `skill` right and `mcp` wrong in most runs. The list below is the knowledge that
made the `mcp` arm slower or once wrong, with the skill sentence that supplied it in the `skill` arm.

| # | Knowledge | Skill sentence | Seen in `mcp` | Where it must live |
| --- | --- | --- | --- | --- |
| 1 | Parameter names: `cbs_table_info` `table` (not `id`), `wetten_text` `wet` (not `bwb_id`), `rechtspraak_ruling` `ecli` is an array, `overheid_dataset` `id` (not `name`), `tk_document` `document`, `tk_text` `reference`, `ndw_matrix_signs` and `rws_road` `wegnummer` (not `road`), `overheid_route` `question` (not `query`) | the tool tables, e.g. `skills/wetten/SKILL.md` "`wetten_text` wet `"Awb"`, artikel `"3:4"`", `skills/cbs-data/SKILL.md` "`cbs_query` table, filters …" | 29 shape errors (Haiku 20, Sonnet 9); `task-cbs-01` (3 / 3 Haiku), `task-rs-01` (3 / 3), `task-wet-01` (3 / 3), `task-mix-07`, `task-ovh-03`, `task-tk-02` | Tool schema: one name per concept across tools, or accepted aliases; a single string accepted where an array is expected (`ecli`) |
| 2 | An `agg` count comes back as the column `aantal`, so order by `aantal` | `skills/overheid-data/SKILL.md`: "`agg` (`count` \| `sum:v` …; columns `aantal` / `<fn>_<veld>`), `order` (`"veld desc"`)" | `task-ovh-02`: `order "count desc"` gave an upstream HTTP 400 in 3 / 3 Haiku runs | Parameter description of `order` and `agg`; and an error note that names `aantal` instead of passing the raw Socrata 400 through |
| 3 | `overheid_query` on RDW `m9d7-ebf2` takes comparison filters and `count true` in one call | `skills/overheid-data/SKILL.md`: "`overheid_query` dataset `"m9d7-ebf2"`, filter `["datum_eerste_toelating>=20250101"]`, group `["merk"]`, limit 10 · count true" | `task-ovh-01`: 5.3 calls (Haiku) and 3.0 (Sonnet) against 2.0 and 1.0, with a `schema: true` call first | Tool description: one worked example |
| 4 | "Registered road accidents" means `rws_accident_count` (BRON), which also does the per-inhabitant rate | `skills/rws/SKILL.md`: "Accidents per 100 000 inhabitants (which provincie is worst, a gemeente's rate) → `rws_accident_count` with `perInwoners`" | `task-mix-02`, Sonnet run 1: wrong. It used CBS road deaths (71426ned, 40 people) instead of BRON fatal accidents (32) | Server instructions: name what each source covers in a few words ("Rijkswaterstaat: water, registered road accidents, roads"), not only its name |
| 5 | `politie_crimes` gives per-1000 rates itself with `perInhabitant` | `skills/politie-data/SKILL.md`: "add perInhabitant true to `politie_crimes`, `politie_nuisance`, …" | `task-mix-03` and `task-mix-06`: 6.0 calls on Haiku against 2.3 and 2.7, with extra population and table searches | Tool description: say it in the first sentence, not only in the parameter |
| 6 | `rws_water_series`: `tot` is exclusive (one day is `van` D, `tot` D+1); "Lobith" needs a location code | `skills/rws/SKILL.md`: "pass a place name … if several remain the error lists their codes: pick one and call again" | `task-rws-02`: 3.0 calls against 1.0; 4 errors "van is not before tot" | Parameter description of `tot` ("exclusive"), or accept `van` = `tot` as that whole day |
| 7 | Never answer law text or article numbers from memory | `skills/wetten/SKILL.md`: "Never quote a law from memory: read it with `wetten_text`" | `task-wet-03`, Haiku: 2 / 3 mcp runs and 3 / 3 skill runs made no call and named the wrong article (52, 55 or 56; it is 51). The skill arm never loaded the skill, because the model never decided to use a tool | Server instructions: "never quote figures or law text from memory" (today it says figures only) |

Already covered by the server: `wetten_text` artikel `3.4` (the error suggests `3:4`) and a nested
`rechtspraak_count` area (the error points to `rechtspraak_values`). Both runs recovered in one more call.

### (c) Reverse cases: the skill arm worse or only slower

- `task-tk-01`, Haiku: 7.7 calls with the skill against 2.7 without. The tweede-kamer skill's full-text and
  Staatsblad rows (`tk_fulltext_search` kind `"staatsblad"`) sent Haiku through full-text search and `tk_text` before
  `tk_vote`. The mcp arm went `tk_search` then `tk_vote`.
- `task-mix-04`, Haiku: 10.3 against 8.0. `task-tk-02` and `task-rs-03`, Sonnet: 3.0 against 1.0 and 2.0 against
  1.0. The extra calls read the source document (see (d)): slower, not worse.
- `task-wet-03`, Haiku: skill 0 / 3 against mcp 1 / 3. Same cause in both arms (row 7 above); the gap is noise.
- Every skill run pays for the skill text: +31 000 (Haiku) and +38 000 (Sonnet) input tokens per run on average.

### (d) Is #74 (identifier links in results) needed?

Not on this evidence. The `mcp` arm followed identifiers in 16 / 18 Haiku runs and 6 / 12 Sonnet runs, and every one
of those answers was correct. The six Sonnet misses:

- `task-tk-02` (2) and `task-rs-03` (2) answered from the first result. `tk_motions` and `rechtspraak_search` already
  held the vote and the ECLI, so the model never opened the document.
- `task-rs-01` (2) started with `rechtspraak_chain` on the ECLI it had, so no identifier came from an earlier result.

Models follow an identifier when they need one. The skill arm's 12 / 12 reflects skills telling the model to read
the source, not a model unable to find the next call. #74 would make following cheaper, but it does not fix a wrong
answer here.

### (e) MCP-native ways to carry skill knowledge

The server exposes tools and server instructions, nothing else. `src/app/mcp/stdio.ts` passes `instructions` and the
tool `registrations` to `McpServer.layerStdio`, and the HTTP server does the same. There are no resources and no
prompts.

The instructions (`instructions()` in `src/app/mcp/toolkit.ts`) list the enabled sources by name, name the raw tools,
say "never quote figures from memory", and explain how to read errors. A test keeps them under 2 048 characters;
Claude Code cuts at 4 096. Only `dutch_data_sources` is `alwaysLoad`.

The channels compare as follows:

- **Server instructions** reach the model in most clients without a call, so they suit routing facts (rows 4 and 7).
  There is room for one short line per source within the budget.
- **Tool and parameter descriptions** are what every client shows at call time, so they suit parameter facts (rows 1,
  2, 3, 5 and 6).
- **Error messages** reach the model exactly when it is wrong. They already carry the recovery facts.
- **Resources** (for example the skill bodies as `dutch-data://skills/<name>`) could hold the long text, but most
  clients do not read them unless the model is told to.
- **Prompts** are templates the user picks, so the model never sees them on its own.

Recommended split: routing facts in the instructions, parameter facts in schemas and descriptions, recovery facts in
errors. Resources are optional extra depth for clients that read them.

### Worst tasks

| case | result | cause (from the transcripts) |
| --- | --- | --- |
| `task-wet-03` | Haiku mcp 1 / 3, skill 0 / 3; Sonnet 4 / 4 | answered from memory with no call, wrong article |
| `task-rws-03` | Haiku 2 / 3 in each arm; Sonnet 4 / 4 | read "hectometerpaal 30" as km 3.0, where the A12 has no post, and answered for Leidschendam-Voorburg. The case is kept: posts carry km values (30,0) |
| `task-mix-02` | Sonnet mcp 1 / 2 | CBS road deaths instead of registered accidents (row 4) |
| `task-cbs-01` | all correct; mcp 5.0 / 7.0 calls against 3.3 / 3.0 | `id` instead of `table` (row 1) |
| `task-rs-01` | all correct; Haiku mcp 6.7 against 3.7 | `ecli` passed as a string (row 1) |
| `task-ovh-02` | all correct; Haiku mcp 4.7 against 3.0 | order by `count` (row 2) |
| `task-ovh-01` | all correct; mcp 5.3 / 3.0 against 2.0 / 1.0 | schema discovery before the query (row 3) |
| `task-wet-01` | all correct; Haiku mcp 7.7 against 4.7 | `bwb_id` instead of `wet` (row 1) |
| `task-tk-01` | all correct; Haiku skill 7.7 against 2.7 | the skill's full-text rows (reverse case) |
| `task-rws-02` | all correct; Haiku mcp 3.0 against 1.0 | `tot` is exclusive, ambiguous location (row 6) |

## Files

- `evals/triggers/<skill>.json`: an array of `{ "id", "vraag", "verwacht", "soort" }`. `verwacht` is a skill name or
  `null`. `soort` is `raak` (the question should load `verwacht`) or `bijna` (a near miss that should not load this
  file's skill). Ids are `<prefix>-<soort>-<nn>`, numbered per soort, e.g. `cbs-raak-01`, `wet-bijna-03`. Prefixes:
  cbs, politie, tk, rs, wet, rws, ndw, ovh, dd.
- `evals/routing.json`: an array of `{ "id", "vraag", "skills", "eerste_tool" }`. `skills` are the skills that should
  load. `eerste_tool` lists the accepted first tools. Ids are `route-NNN`.
- `evals/baseline.json`: the current baseline numbers (first run plus the #85 update), per model: trigger and routing tables, `bijna`
  results and `[ok, runs]` per case. Compare a description change against it. Rebuild it from finished reports with
  `bun run eval:baseline <report.json>...` (one report per model, same `--runs`).

## Writing a case

- Our own wording. Never copy or adapt a question from another project's eval set.
- Not the quoted phrases of the skill descriptions. The loader rejects a question that contains one, sits inside one,
  or shares 70 % or more of its words with one.
- About 80 % Dutch. Mix registers. Each question stands alone: no follow-ups.
- No private persons. Office holders only by role.
- One clear right answer that a careful human who knows the skills would agree with. Rewrite or drop an ambiguous
  case. Never keep it "to see what happens".
- Ids stay stable once committed. Never renumber. Retire an id instead of reusing it.
- Every registry tool appears in at least one routing case's `eerste_tool`. A new tool needs a case.

`bun test test/evals` validates the files.
