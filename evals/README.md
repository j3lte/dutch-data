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

Environment: `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, `WETTEN_INDEX=off`, a temp `CACHE_DIR`. The cwd is a temp empty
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

## Files

- `evals/triggers/<skill>.json`: an array of `{ "id", "vraag", "verwacht", "soort" }`. `verwacht` is a skill name or
  `null`. `soort` is `raak` (the question should load `verwacht`) or `bijna` (a near miss that should not load this
  file's skill). Ids are `<prefix>-<soort>-<nn>`, numbered per soort, e.g. `cbs-raak-01`, `wet-bijna-03`. Prefixes:
  cbs, politie, tk, rs, wet, rws, ndw, ovh, dd.
- `evals/routing.json`: an array of `{ "id", "vraag", "skills", "eerste_tool" }`. `skills` are the skills that should
  load. `eerste_tool` lists the accepted first tools. Ids are `route-NNN`.
- `evals/baseline.json`: the numbers of the first baseline run, added by that run. Compare a description change
  against it.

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
