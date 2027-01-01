# Skill evals

How to run the evals, read their numbers and write a case. What the runs found is in [FINDINGS.md](FINDINGS.md).

## What it measures

Each case is one headless `claude -p` run. There are three sets:

| Set | File | Question | The run ends |
| --- | --- | --- | --- |
| triggers | `evals/triggers/<skill>.json` | Does this question load the right skill? | at the first dutch-data tool call |
| routing | `evals/routing.json` | Is the first dutch-data tool a right one? | at the first dutch-data tool call |
| tasks | `evals/tasks.json` | Is the final answer correct? | when the model has answered |

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../docs/assets/evals-dark.svg">
    <img src="../docs/assets/evals-light.svg" alt="Trigger cases score which skill is loaded and routing cases the first dutch-data tool, and both stop the run there; task cases let the tools run and grade the final answer" width="100%">
  </picture>
</p>

Trigger and routing runs load the whole plugin, so the 28 skills compete as they do for a user. A skill loaded after
the first tool call still counts as loaded. Task runs really call the tools, in two arms: the server alone (`mcp`) and
the plugin with its skills (`skill`).

Scoring and grading are deterministic code. No model judges.

## Running

```sh
bun run eval:skills [flags]
```

| Flag | Meaning |
| --- | --- |
| `--model <id>` | Model to test (default `claude-haiku-5-5`). |
| `--set triggers\|routing\|all\|tasks` | Which set to run (default `all`: triggers and routing, not tasks). |
| `--arm mcp\|skill` | Task mode only: run one arm (default both). |
| `--skill <name>` | Only that skill's trigger cases, and routing or task cases that list it in `skills`. |
| `--ids a,b` | Only these case ids. |
| `--limit <n>` | Only the first n selected cases. |
| `--runs <n>` | Runs per case (default 1). |
| `--concurrency <n>` | Parallel runs (default 3). |
| `--timeout <seconds>` | Per-run timeout (default 120, task mode 300). |
| `--resume <report.json>` | Continue a stopped run: finished case runs are carried over. |
| `--transcripts` | Also keep the raw stream-json of every run. |
| `--dry-run` | List the selected cases and the exact `claude` argv. Starts nothing. |
| `--out <dir>` | Report directory (default `.claude/docs/evals`). |

```sh
bun run eval:skills --dry-run --limit 5
bun run eval:skills --set triggers --skill wetten --runs 2
bun run eval:skills --model claude-sonnet-5-5 --set routing --concurrency 2
bun run eval:skills --set tasks --arm mcp --ids task-cbs-01,task-wet-03 --runs 3 --transcripts
```

It uses the runner's Claude Code login (subscription or API key). Every case is a real model call. It is not part of
CI.

Reports go to `.claude/docs/evals/` (gitignored) and never into git: a task report holds answers.

Exit codes:

- `0`: ok.
- `1`: isolation problem, or `claude` did not start.
- `2`: usage or rate limit. Continue with the `--resume` command the runner prints. What finished is still written.

Other commands:

| Command | What it does |
| --- | --- |
| `bun run eval:baseline <report.json>...` | Writes `evals/baseline.json` from finished trigger and routing reports, one per model, same `--runs`. |
| `bun run eval:baseline:tasks <report.json>...` | Writes `evals/baseline-tasks.json` from finished task reports, one per model. Run counts may differ per model. |
| `bun run eval:tasks:verify [--ids a,b]` | Runs every task's `check` commands against today's data (live). Exit 1 on drift. |
| `bun run eval:tasks:regrade <report.json>...` | Grades finished task reports again from their kept transcripts. |
| `bun test test/evals` | Validates the case files (offline, part of `bun test`). |

## Isolation

Each trigger or routing run starts `claude` with this argv, the question on stdin:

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

**No upstream traffic in trigger and routing runs.** The dutch-data tools are not in `--allowed-tools`, so
`--permission-mode dontAsk` denies the call. The runner also kills the process group at the first dutch-data
`tool_use`. A run whose temp `CACHE_DIR` holds any file counts as a problem.

## Reading trigger and routing numbers

Scoring is in `scripts/evals/score.ts`.

Triggers, per skill:

- `raak`: the expected skill was loaded.
- `gemist`: the expected skill was not loaded.
- `vals`: the skill was loaded where another skill, or none, was expected.
- `fout`: timeout or failed run. Counted nowhere else.

The trigger rate is `raak / (raak + gemist)`.

Two router rules:

- `dutch-data` loaded next to a data skill is a `vals` only when no skill was expected.
- A data skill loaded on a case that expects `dutch-data` is not a `vals`.

Routing, per source family:

- `goed`: the first dutch-data tool is in `eerste_tool`.
- `fout`: the first tool is another dutch-data tool.
- `geen`: no dutch-data tool was called.
- `skills ok`: every skill in the case's `skills` was loaded.

Routing accuracy is `goed / (goed + fout + geen)`. The `totaal` row counts every case once.

Two coverage lists: registry tools that no case lists in `eerste_tool`, and tools that no run called first.

## Task mode

A whole question goes in, the dutch-data tools really run, and the final answer is graded against expected ids and
numbers.

```sh
bun run eval:skills --set tasks [--arm mcp|skill] [--model <id>] [--runs <n>] [--skill <name>] [--ids a,b]
```

The resume key is `<id>#<arm>#<run>`, and the printed resume command keeps `--set tasks`.

### Arms

The question behind the arms: this server is also used by agents and models outside Claude Code, where skills do not
exist. `mcp` is that case. `skill` adds the plugin's skills. Run both to measure what the skills add to the bare
tools.

Both arms allow `--allowed-tools "Skill ToolSearch Read Glob Grep mcp__plugin_dutch-data_dutch-data"`.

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

### What a run records

The ordered tool calls (name, error or not), the plugin skills loaded and whether each came before the first
dutch-data call, the number of dutch-data calls and how many errored, the raw tools used (`*_raw`, `overheid_get`,
`overheid_ckan`), the answer, tokens in (input plus cache) and out, cost and turns. Reports are
`<stamp>-<model>-tasks.json` and `.md`. The skill-timing rows of the report are `n/a` for the `mcp` arm.

### Grading

In `scripts/evals/grade.ts`:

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

### Cache and isolation

One cache directory is shared by all runs of a session (`dd-eval-tasks-cache-*` in the temp dir, removed at the end),
so repeated runs do not repeat upstream requests. It is the only place a run may write: each run's temp `cwd` must stay
empty, and a file left there is an isolation problem.

Isolation is checked on every run and the runner stops at the first problem (exit 1):

- **`skill` arm:** the same check as the other modes.
- **`mcp` arm:** a variant (`checkMcpArmIsolation`). Exactly one MCP server, `plugin_dutch-data_dutch-data`,
  connected; no external plugin; no skill starting with `dutch-data:`; no foreign namespaced skill, personal skill,
  memory path or hook event.
- **Both arms:** every `mcp__*` tool in the init message must start with `mcp__plugin_dutch-data_dutch-data__` or be
  Claude Code's own `mcp__claude-code-remote__` (a built-in present in both arms, not allowed by `--allowed-tools`).
  A claude.ai connector tool, for example, is a problem.

### Verify and regrade

`bun run eval:tasks:verify [--ids a,b]` runs every case's `check` commands with `node dist/dutch-data.js` (live
requests, one at a time, temp cache) and reports `ok` or `DRIFT` with what is missing. It tests that the expected ids
and values still occur in the data. Run it before a task run when the set has not run for a while.

`bun run eval:tasks:regrade <report.json>...` grades finished reports again with the current grader and
`evals/tasks.json`, for example after a grading rule or a case changed.

- It needs the transcripts of the run (`--transcripts`). The runner keeps them in a directory next to the report,
  named as the report without extension, one `<id>-<arm>-<run>.jsonl` per run.
- It replaces only the grade fields (`verdict`, `idsOk`, `valuesOk`, `toolsOk`, `followOk`, `followCalled`), sets
  `meta.regraded` and rewrites the `.json` and `.md`.
- It lists every changed verdict as `id#arm#run old -> new`.
- A missing transcript leaves that report untouched and exits 1.

## Comparing a change

Run the same cases, model and `--runs` before and after the change, and put both in the PR.

- **Routing on Haiku moves by chance.** The same commit scored 100 and 104 of 121 in two runs on one day, and another
  107 and 100 (see FINDINGS.md, "How much a run moves"). One run against the stored baseline proves nothing. Take the
  "before" on the same day, with at least 2 runs per case, and look at the cases that fail in every run.
- **Task correctness is near 100 %.** One arm's rate moves 2 to 3 points by chance. Compare calls per run, the share
  of calls that errored and tokens in.
- **A targeted rerun is the cheap check.** For a description change, rerun the cases that the change targets and the
  cases where the tool is a right answer (`--ids`), then one full run for harm.
- A baseline holds the latest runs per case, not one run: `perCase` gives the run count per case.

## Sources that need a key

A trigger or routing run stops at its first tool call, which is denied, so it makes no request. The runner names every
required key in `KEYS_FROM_PROXY` for such a run: the keyed tools (`dso_*`, `kadaster_*`) are listed and their cases can pass without
a key. A task run does call the tools. `eval:skills --set tasks` and `eval:tasks:verify` skip a task whose expected tools
all need a key that is not set, and print which key. Set the key in the shell to run it.

## Files

- `evals/triggers/<skill>.json`: an array of `{ "id", "vraag", "verwacht", "soort" }`. `verwacht` is a skill name or
  `null`. `soort` is `raak` (the question should load `verwacht`) or `bijna` (a near miss that should not load this
  file's skill). Ids are `<prefix>-<soort>-<nn>`, numbered per soort, e.g. `cbs-raak-01`, `wet-bijna-03`. Ids are stable: a
  removed or moved question leaves a gap (the baseline keys its results by id), never a renumbering. Prefixes: cbs,
  politie, tk, rs, wet, rws, ndw, rdw, pdok, lucht, knmi, tn, bm, raad, alg, rf, woo, duo, rivm, kies, mon, org, med, ow, kad, bod, ovh, dd.
- `evals/routing.json`: an array of `{ "id", "vraag", "skills", "eerste_tool" }`. `skills` are the skills that should
  load (may be empty). `eerste_tool` lists the accepted first tools. Ids are `route-NNN`.
- `evals/tasks.json`: an array of task cases, see below.
- `evals/baseline.json`: trigger and routing numbers per model: trigger and routing tables, `bijna` results and
  `[ok, runs]` per case.
- `evals/baseline-tasks.json`: task numbers only: per model its `runsPerCase`, per arm the summary counts, per case
  `[correct, runs]` per arm.

A task case:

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

Ids are `task-<cbs|politie|tk|rs|wet|rws|ndw|knmi|tn|rf|woo|duo|rivm|kies|rdw|pdok|lucht|bm|raad|alg|rce|roo|cbg|ow|ovh|mix>-NN`. `skills` (non-empty) are the skills a good run loads;
`expect.tools` (non-empty) are registry tools of which at least one must be called; at least one of `ids` or `values`
is required. `check` is a list of CLI argvs (after `dutch-data`) whose output must still hold the expected ids and
`checkValues` (default `expect.values`). An argv starts with a source id or `map`.

## Writing a case

- Our own wording. Never copy or adapt a question from another project's eval set.
- Not the quoted phrases of the skill descriptions. The loader rejects a question that contains one, sits inside one,
  or shares 70 % or more of its words with one.
- About 80 % Dutch. Mix registers. Each question stands alone: no follow-ups.
- No private persons. Office holders only by role.
- No local paths, session ids or e-mail addresses in a case.
- One clear right answer that a careful human who knows the skills would agree with. Rewrite or drop an ambiguous
  case. Never keep it "to see what happens".
- Accept every fair first step in `eerste_tool`: a lookup of a code, a table id or an exact name before the real
  query is right, not wrong.
- Ids and questions are unique across all sets. Ids stay stable once committed. Never renumber. Retire an id instead
  of reusing it.
- Every registry tool appears in at least one routing case's `eerste_tool`. A new tool needs a case.
- A task's expected value should be large enough to be a real check (see Grading), and its `check` must pass
  `eval:tasks:verify`.

`bun test test/evals` validates the files.
