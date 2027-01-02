# AGENTS.md — `@j3lte/dutch-data`

Toolkit that gives LLM agents access to Dutch public data. One codebase, three ways to ship it:

1. **Claude Code plugin**: skills (`skills/`) plus a bundled stdio MCP server (`.mcp.json` → `dist/dutch-data.js mcp`).
   The repo is its own plugin marketplace (`.claude-plugin/`).
2. **npm package** `@j3lte/dutch-data`: CLI plus stdio MCP server for other MCP clients
   (`bunx --bun @j3lte/dutch-data mcp`, or `npx -y @j3lte/dutch-data mcp`).
3. **Self-hostable HTTP MCP server**: Streamable HTTP (`dutch-data serve`), Docker image on GHCR. 2026-07-28 clients
   are served without sessions; 2025-era clients get a session in memory (see `src/app/http/server.ts`).

Sources: **CBS StatLine** (`cbs`), **Politie** (`politie`), **data.overheid.nl + curated government APIs** (`overheid`),
**Rechtspraak** (`rechtspraak`), **Tweede Kamer** (`tk`), **Basiswettenbestand / wetten.overheid.nl** (`wetten`),
**Rijkswaterstaat** (`rws`), **NDW** (`ndw`), **RDW** (`rdw`; live parking occupancy from its NPR API is experimental), **PDOK** (`pdok`), **Luchtmeetnet** (`lucht`), **KNMI** (`knmi`), **TenderNed** (`tenderned`, experimental undocumented API),
**Officiële bekendmakingen** (`bekendmakingen`), **Raadsinformatie** (`raad`, OpenBesluitvorming; see the exception in SCOPE.md), **Algoritmeregister** (`algoritmes`), **Rijksfinanciën** (`rijksfin`: rijksbegroting and subsidy recipients), **Woo documents** (`woo`: published government documents on open.overheid.nl), **DUO Onderwijsdata** (`duo`: schools, pupils, exam results, students), **RIVM** (`rivm`: health per neighbourhood, vaccination, causes of death, care costs; StatLine on dataderden.cbs.nl), **Kiesraad** (`kiesraad`: election results; verkiezingsuitslagen.nl JSON routes are experimental and undocumented), **Rijksmonumenten** (`rce`: the national monuments register of the Rijksdienst voor het Cultureel Erfgoed, over SPARQL), **Register van Overheidsorganisaties** (`roo`: government
bodies, their codes and addresses, mergers; GET only, no people), **CBG medicines** (`cbg`: registered medicines from
the one CSV the Geneesmiddeleninformatiebank publishes; no medical advice), **Omgevingswet** (`dso`: omgevingsplan,
verordeningen, drafts and old bestemmingsplannen at a place; two free keys, one per API, no legal advice),
**Kadaster (BAG history)** (`kadaster`: what an address, building or street was before, from the BAG API; one free key,
no owners, sale prices or WOZ values),
**BRO (ondergrond)** (`bodem`: soil map, groundwater model, ground height and the height of a building or tree at a
point, drillings, CPTs (cone resistance, friction, and the electrical conductivity some of them measured), measured groundwater levels and the
electrical resistance of the ground along wells near it, over publiek.broservices.nl and PDOK; TNO's models GeoTOP and REGIS II
on www.dinodata.nl are experimental and their files refer to other terms, which every answer names; no advice on
foundations or pollution).
All read-only and public. Only `dso` and `kadaster` need API keys; RDW's app token (`RDW_APP_TOKEN`, a higher request limit for the
`rdw_*` tools) is optional; every other source has no key. An API that needs a key (DNB, KNMI Data Platform, KVK, …) gets its own source and skill, with
its key, rather than a key on a raw tool.

## Commands

```sh
bun install
bun run dev -- <args>        # CLI from source, e.g. bun run dev -- cbs search-tables werkloosheid
bun run dev:mcp              # stdio MCP server from source (add `-- --json` or `-- --toon` to force an encoding)
bun run dev:serve            # HTTP MCP server from source (127.0.0.1:3000/mcp)
bun run typecheck            # tsc --noEmit with TypeScript 7 (typescript-native)
bun test                     # unit tests, offline (mocked fetch, temp CACHE_DIR)
bun run test:live            # live smoke tests against the real APIs (network; use a temp CACHE_DIR)
bun run build                # dist/dutch-data.js + dist/pdf.js, bundle guards, then smoke tests on node and bun
bun run check:versions       # package.json, plugin.json, marketplace.json in sync
bun run check:complexity     # every function at most CCN 15 (--top 20 lists the worst)
bun run check:pack           # npm package: exact file allowlist, tarball size budget
bun run check:tool-size      # tools/list bytes per source within budget (no --check: per-tool sizes)
bun run docs                 # regenerate docs/sources/ and the README tables (--check in CI)
bun run docs:diagrams        # regenerate docs/assets/*-light.svg and *-dark.svg from scripts/gen-diagrams.ts (--check in CI)
bun run changeset            # describe a user-facing change (patch/minor/major) for the next release
bun run check:changesets     # each pending changeset at most 500 characters and 6 lines (CI)
bun run eval:skills          # skill trigger + routing evals: real claude -p runs, not in CI (evals/README.md)
                             # `--set tasks`: task mode, whole questions graded on the answer (README "Task mode")
bun run eval:baseline        # finished eval reports (one per model, as arguments) into evals/baseline.json
bun run eval:baseline:tasks  # finished task-mode reports (one per model) into evals/baseline-tasks.json
bun run eval:tasks:verify    # task set vs today's data: runs each case's check commands (live, not in CI)
bun run eval:tasks:regrade  # task reports graded again from their kept transcripts (grader or task set changed)
bun run inspect              # MCP Inspector on the stdio server
```

## Layout

```
src/main.ts            entry point: runs the CLI router (src/app/cli.ts) under the runtime's runMain (exit codes)
src/app/cli.ts         argv router: mcp | serve | cache | sources | <source> <command>; CLI derived from the registry
src/app/registry.ts    source registry (DATA_SOURCES) + built-in meta tool `dutch_data_sources`
src/app/mcp/           toolkit.ts: ToolDefs as an effect/ai Toolkit for McpServer; stdio.ts: the stdio server
src/app/http/          server.ts: HTTP MCP server (McpServer.layerHttp, /healthz, router middleware);
                       guards.ts: pure bearer, Origin, proxy, rate-limit and batch checks; downloads.ts: temporary
                       download links (/download/<code>, only with PUBLIC_URL); files.ts: the tables behind such
                       links, in files without a name
src/core/config.ts     env parsing, `AppConfig` service (single source of truth for env vars; `CACHE_MAX_MB` overrides every
                       source's `cacheMaxMb`, applied in `registerLimits`, src/app/registry.ts)
src/core/keys.ts       API keys: `KeyInfo`, key state, `withKey`, and every message about a key
src/core/downloads.ts  `Downloads` service: a source offers a document too large for an answer as a link, or a table
                       that it writes itself (only a tool with `exportsTable`)
src/core/log.ts        Effect logger: stderr only, today's line format
src/core/errors.ts     tagged errors (UpstreamError, ToolInputError, SourceUnavailable, ToolTimeout, ConfigError),
                       client messages, which failures count for the cutoff and the stale fallback
src/core/tool.ts       ToolDef, Source, defineTool, ToolServices (what a handler may use)
src/core/schema.ts     field helpers for tool input schemas (str, optStr, intDefault, oneOf, strList, …)
src/core/runner.ts     one tool call: length cap, decode, stale notes, deadline, format, error mapping (MCP and CLI)
src/core/arg-length.ts length cap on every string argument (2 000 by default, nested values and keys included;
                       `ToolDef.argLimits` raises it per argument)
src/core/deadline.ts   per-call deadline (60 s, or 180 s for long-route tools) and each attempt's time budget
src/core/value-limit.ts  the limit on the number of values in one answer (cbs, politie): the checks, the wait of a
                       large read for its turn, and the numbers a refusal names
src/core/breaker.ts    per-source cutoff: 5 counted failures in 60 s open it for 30 s, then one probe
src/core/cache/        store.ts: per-source SQLite file <CACHE_DIR>/<source>.db (versioned, bounded, ownership
                       stamp); cache.ts: `Cache` (TTL, shared in-flight fetch, stale fallback, read-only `peek`); stale.ts: limits, notes;
                       codec.ts: body codec (plain below 4 KB, else zstd or gzip, chosen by runtime feature)
src/core/http/         upstream.ts: `Upstream` (UA, timeouts, retry/backoff, Retry-After, throttle, redirects, size cap,
                       breaker, cache routing); secret.ts: keeps an API key out of errors and bodies;
                       public-url.ts: SSRF guard; throttle.ts; settings.ts; odata.ts (paging);
                       count.ts: the rows and the count in an answer (refused when missing, never "none" or 0)
src/core/memo.ts       short-lived in-memory values per process (parsed catalogs)
src/core/db.ts         `SqliteFiles` service over src/db/
src/core/pdf-text.ts   `PdfText` service tag (implementation: src/sources/tk/files.ts)
src/db/                SqliteDb adapter: bun:sqlite (bun.ts) and node:sqlite (node.ts), loaded lazily
src/runtime/           the ONLY place that checks globalThis.Bun; platform layers (stdio, HTTP server, runMain) for
                       Bun (bun.ts, @effect/platform-bun) and Node (node.ts, @effect/platform-node); teardown.ts:
                       exit codes on SIGTERM/SIGINT (143/130), at the latest 5 s after the signal
src/format.ts          result encoding: TOON, JSON, pretty, NDJSON
src/sources/<id>/      one folder per data source; index.ts exports a `Source` (tools = ToolDef[], optional CLI `commands`,
                       `extraCacheFiles`); wetten also holds its local index (index-db.ts, indexer.ts, commands.ts);
                       ndw its CLI-only commands (commands.ts, planned.ts, travel.ts over the streaming reader stream.ts)
src/lib/               shared, source-agnostic pure helpers (text, OData builders, dates, numbers, XML, WFS, output)
skills/<name>/SKILL.md skills: bare tool names, no shell commands except the source's own CLI-only commands
                       (`dutch-data <id> <command>`); "Data access" block (scripts/skill-requires.ts)
                       and a per-skill "Direct API fallback" section (test/skills.test.ts enforces both)
skills/<name>/agents/openai.yaml  Codex picker metadata (display_name, short_description)
templates/             skill templates (kept outside skills/ so they are never loaded)
evals/                 skill eval question sets (triggers/, routing.json, tasks.json), baselines, README (how to) and FINDINGS
scripts/eval-skills.ts CLI: bun run eval:skills (real claude -p runs, not in CI)
scripts/eval-baseline.ts CLI: bun run eval:baseline (reports into evals/baseline.json)
scripts/eval-baseline-tasks.ts, scripts/eval-tasks-verify.ts  CLIs: task baseline, task set check against live data
scripts/evals/         the eval runner's parts: claude process, isolation check, scoring, set loading, baseline;
                       task mode: tasks.ts (set), grade.ts, task-transcript.ts, task-run.ts, task-score.ts,
                       task-baseline.ts, task-verify.ts, task-regrade.ts
docs/sources/          a page per source for people: generated blocks and a handwritten part (bun run docs)
scripts/gen-docs.ts    CLI: bun run docs; its parts are in scripts/docs/. scripts/source-skills.ts: the skill of each source
scripts/build.ts       builds dist/; scripts/bundle-guards.ts checks the bundle's module graph (platform-bun off the
                       Node path)
dist/dutch-data.js     COMMITTED bundle (node target); rebuild and commit after any src change
dist/pdf.js            COMMITTED built-in PDF reader (unpdf/pdf.js), imported only when pdftotext is missing
test/support/          effect.ts (runTest, fake upstream routes, TestClock), parity.ts, spawn.ts, call-tool.ts
test/resilience/       failure injection: MCP (McpTest), HTTP app, spawned processes
.changeset/            pending changesets; the release workflow turns them into CHANGELOG.md and a version bump
SCOPE.md               what the project is, the bar for issues, what a new source needs
CONTRIBUTING.md        where each request goes, rules for issues written with AI, pull requests
SECURITY.md            private vulnerability reports; what is in scope
.github/ISSUE_TEMPLATE/  issue forms: bug, idea or feedback, new data source
```

Adding a source: follow [docs/adding-a-source.md](docs/adding-a-source.md).

**Every source has a page for people, `docs/sources/<id>.md`**: generated from the tools and keys, with a part written by
hand. A change to an existing source (a new tool, parameter, key or CLI command) means `bun run docs` again, and a look at
the handwritten part. Never edit between the markers. The rules:
[The source page](docs/adding-a-source.md#the-source-page).

## Workflow

Use the **superpowers** skills when your agent has them (Claude Code plugin `superpowers`, also packaged for Codex and
others); otherwise follow the same steps by hand:
- `brainstorming` before a new source, tool or behaviour change; `writing-plans` for multi-step work.
- `test-driven-development` for parsing, selection and query-building logic (table-driven tests).
- `systematic-debugging` for a failing test, a wrong upstream answer or a flaky live test, before changing code.
- `requesting-code-review` after finishing a source or feature, before committing it.
- `verification-before-completion` before calling anything done: run the commands, read their output.

Working documents that skills produce (superpowers specs and plans, reviews, notes) go in `.claude/docs/`, for
example `.claude/docs/superpowers/specs/` and `.claude/docs/superpowers/plans/`. `.claude/` is gitignored: never
commit specs or plans, and never put them in `docs/`, which holds user-facing documentation only.

## Scope, issues and routing

- **Judge new work against [SCOPE.md](SCOPE.md)** before you start a new source, tool or behaviour change: official
  public body, mostly documented stable APIs (experimental allowed, no scraping), read-only, no key (or its own keyed
  source). An external contributor's new source starts only from an accepted "New data source" issue; the
  maintainer (and agents working for them) may start one directly.
- **Drafting an issue for this repo:** follow "Issues written with AI" in [CONTRIBUTING.md](CONTRIBUTING.md): one
  problem per issue, the tool call or command first, no pasted specs or rewritten skills. Never file issues for the
  user's own project here.
- **Keep the router honest.** `skills/dutch-data/SKILL.md` maps questions to sources and tools. Whenever you add,
  rename or remove a tool or source, or change what a tool answers, update its table (and `overheid_route`'s curated
  list when a government API is involved) in the same change. A router that names a stale tool sends every agent
  the wrong way.
- **Skill evals.** Run `bun run eval:skills` before you change a skill description (the frontmatter `description:`) or
  the routing table in `skills/dutch-data/SKILL.md`, and compare with the stored baseline (`evals/baseline.json`,
  findings in `evals/FINDINGS.md`). Take the "before" on the same day: one run moves by chance (README, "Comparing a
  change"). Put the numbers before and after in the PR. It calls a model, so it is not part of
  CI. A new case follows the rules in `evals/README.md`.
- **Labels:** issue forms add `bug`, `enhancement` or `new-source` plus `needs-triage`. `needs-info` closes an issue
  after 14 days without a reply (`.github/workflows/needs-info.yml`); a reply puts it back in `needs-triage`.

## Hard rules

- **stdout belongs to the stdio MCP transport.** Log with Effect's `Effect.log*` (the logger in `src/core/log.ts`
  writes to stderr). Never write to stdout in `src/` except the CLI's final result output in `src/app/cli.ts`.
- **Runtime boundary.** Only `src/runtime/index.ts` checks for Bun. `bun:sqlite` is imported only in `src/db/bun.ts`,
  `node:sqlite` only in `src/db/node.ts`, `@effect/platform-bun` (and with it `Bun.serve`) only in
  `src/runtime/bun.ts`, `@effect/platform-node` only in `src/runtime/node.ts`; all loaded via dynamic `import()`.
  `scripts/bundle-guards.ts` fails the build when `@effect/platform-bun` lands on the Node path.
  Everything else must run unchanged on Node ≥ 24 and Bun ≥ 1.2. No other Bun-only APIs (`Bun.file`, `Bun.argv`, …).
  Development and CI use the latest Bun, pinned in `.bun-version`; the CI smoke matrix also runs the bundle on Bun
  1.2.0, the `engines` floor. Never write a literal `import("node:sqlite")`: Bun 1.2.x and 1.3.0 resolve it at load
  time and refuse to start (see `src/db/node.ts`).
- **All tools are read-only** and never expose arbitrary SQL. POST is allowed for query APIs that take their parameters
  in the body (Rijkswaterstaat's DD-API, `overheid_get` with `body`): a query, never an upload or a change. `CacheStore.query` is internal/CLI only
  (`dutch-data cache query`). `asFile` on `cbs_query` keeps its file in the hosted server's temporary folder, without a
  name (`src/app/http/files.ts`); on stdio and in the CLI no tool writes a file.
- **Errors** are tagged (`src/core/errors.ts`) and part of every function's type. Handlers fail with
  `ToolInputError` (bad input, with a hint the LLM can act on), `UpstreamError` (from `Upstream`) or
  `SourceUnavailable` (open cutoff); the runner adds `ToolTimeout`. The runner turns them into `isError: true`
  results with their client message. Anything else is a defect: the client gets "Internal error while running the
  tool.", the log gets the cause. Never leak stack traces to clients, never let `unknown` errors reach the MCP layer.
- **TLS verification is never switched off.** A server that omits an intermediate gets it through
  `RequestSpec.intermediates`, for its own host only (`src/sources/kiesraad/ca.ts`).
- **Secrets**: API keys come from env via `src/core/config.ts` only. Never log tokens, keys or request bodies.
  Only `src/core/keys.ts` turns a key into a header or a sentence (`withKey`, `keyRefused`). A key goes only to its own
  hosts, over HTTPS, and never into a URL, a result, a fixture or a commit. A key that can also write is never used to
  write. Adding one: [docs/adding-a-source.md](docs/adding-a-source.md#api-keys).
- **Versions**: `package.json`, `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json` always match.
  Never bump them by hand: every user-facing change adds a changeset (`bun run changeset`), and the release
  workflow's version PR (`bun run version`) bumps all three, writes `CHANGELOG.md` and rebuilds `dist/`
  ([docs/releasing.md](docs/releasing.md)).
- **dist/ is committed**: CI fails when `bun run build` changes it. Build before committing source changes.

## Coding standards

### Style

- **Function declarations** for every named plain function: `function parsePeriod(s: string): Period { … }`, also
  when exported (`export function …`). Arrow functions only for short inline callbacks (`rows.map((r) => r.id)`) and
  for closures that must capture `this`-less lexical state. No `const fn = () => {}` at module scope, with one
  exception: effectful functions (below).
- TypeScript strict, `noUncheckedIndexedAccess`. No `any`: use `unknown` and narrow. `import type` for types
  (`verbatimModuleSyntax`). Relative imports carry the `.ts` extension.
- **TypeScript 7 type-checks** (`typescript-native`, an npm alias, called by path in `bun run typecheck`).
  `typescript` is TypeScript 6 on purpose: `scripts/complexity.ts` needs its compiler API (TS 7 has no stable one yet)
  and editors that load the workspace `tsserver.js` need it (TS 7 ships none). Nothing else imports either.
- Small pure functions over classes; a class only when it owns a resource with a lifecycle (a DB handle). Effect's
  own class idioms are the other exception: `Context.Service` tags and `Data.TaggedError` / `Schema.TaggedError`.
- Named exports only, no default exports. One concept per file; `index.ts` re-exports nothing it does not own.
- **Tool input schemas** use Effect `Schema`, built with the helpers in `src/core/schema.ts` (`str`, `optStr`,
  `strDefault`, `int`, `optInt`, `intDefault`, `boolDefault`, `optBool`, `oneOf`, `optOneOf`, `oneOfDefault`,
  `strList`, `optStrList`, `optNumList`). Every helper takes the field's description: describe every field, it is
  what the LLM sees. String options: `min`, `pattern`, `message` (the decode error for a missed pattern, written as a
  hint), `trim`, `refine` (an extra check with its own message). Optional fields use `Schema.optionalKey` (the
  `opt*` helpers), never `Schema.optional`: it emits `anyOf [T, null]` and costs bytes in every `tools/list`.
  Defaults are decoding defaults, shown as `default` in the JSON Schema.
- Comments explain *why* (API quirks, limits, data caveats), not what the code does. Keep the upstream quirks the
  original skills documented: they were hard-won.
- No new runtime dependencies without a strong reason. Everything is bundled into `dist/`; deps are devDependencies.
- `@effect/sql-sqlite-node` / `@effect/sql-sqlite-bun` are not used on purpose: they import `node:sqlite` /
  `bun:sqlite` statically, which breaks the one bundle for both runtimes (and Bun 1.2.x refuses to start on a
  literal `node:sqlite` import). The own adapters in `src/db/` stay, wrapped as the `SqliteFiles` service.

### Effect conventions

- **Effect is the foundation, not an add-on.** Everything that does I/O, can fail, waits, or holds a resource is an
  `Effect` (services, layers, typed errors, scopes), so a tool call can never crash or hang the server. Plain
  TypeScript is for pure transformations only. Do not mix in raw Promises, `try/catch` around effects, or
  module-level state; reach for Effect's own modules (`Schema`, `Schedule`, `Semaphore`, `Clock`, `Scope`) before a
  hand-rolled equivalent.
- **Effectful functions** are `const name = Effect.fn("<area>.<name>")(function* (…) { … })`, where `<area>` is the
  source id (`cbs`, `tk`, …), `core` or `app`; qualify with the module (`core.memo.get`) when a name would collide —
  the uniqueness test is the rule. This is the one allowed module-scope `const` function: the name becomes a tracing
  span and a named frame in error causes, and `test/core/effect-fn.test.ts` keeps the names unique across `src/`.
  Plain helpers (no Effect in the result) stay function declarations.
- **Services** are `Context.Service` tags provided by layers (`AppConfig`, `Upstream`, `Cache`, `CacheStore`,
  `Breaker`, `SqliteFiles`, `Memo`, `PdfText`). No module-level mutable state: throttles, probes, stats and
  in-flight maps live inside a service, so each test builds a fresh world. A handler may only require
  `ToolServices` (`src/core/tool.ts`).
- **Errors** in signatures: `Effect.fn.Return<A, ToolInputError | UpstreamError, …>`. Wrap a third-party Promise
  (fetch, pdf.js, child process, `dns.lookup`) in one place with interruption wired in; no floating promises.
- **Parallel work** uses `Effect.forEach` / `Effect.all` with a `concurrency` bound: the first failure interrupts
  the siblings. Never `yield*` in a loop when the iterations don't depend on each other.
- Effect is pinned to an exact version (`effect`, `@effect/platform-node`, `@effect/platform-bun`): `effect/ai`,
  `effect/http` and the Toolkit are unstable APIs. An upgrade is its own change and runs the full acceptance
  checklist, including the server, CLI, cache, plugin and Docker part.

### Complexity and reuse

- **Every function stays at or below cyclomatic complexity 15** (`bun run check:complexity`, enforced in CI). Bring
  it down with table-driven lookups instead of `if`/`else` chains, one small pure function per filter clause or
  output field, and early returns. Tool handlers orchestrate: resolve input, build the query, fetch, shape; each step
  is its own function.
- **Reuse before you write.** A helper that more than one source needs lives in `src/lib/<topic>.ts` (one concept per
  file, no barrel `index.ts`), with unit tests in `test/lib/`. Never copy a helper into a second source: move it to
  `src/lib/` and import it from both. Helpers that only make sense for one source stay in that source's folder.
- `src/lib/` knows nothing about sources: no source ids, tool names or upstream URLs in it; pass them in.

### Performance: no quadratic algorithms

This code processes tables with 10⁵–10⁶ observations. Every pass over data must be O(n) or O(n log n).

- **Lookups go through a `Map`/`Set`**, built once. Never `array.find` / `includes` / `indexOf` / `filter` inside a
  loop (or `map`/`reduce` callback) over the same data: that is O(n·m). Index first, then join.
- **No accumulate-by-copy**: no `[...acc, x]` or `{ ...acc, [k]: v }` inside `reduce`/loops. Push or assign in place.
- **Strings**: build large output with `array.push` + one `join`, not `+=` in a loop over rows.
- **Sort once**, with a precomputed key if the comparator is expensive. For top-N on large inputs prefer a single
  pass with a bounded heap or let the server do it (`$orderby` + `$top`).
- **Hoist invariants**: compile `RegExp`s, build lookup tables and `Intl` formatters at module scope or once per
  call, never per row. `toLowerCase()`/`normalize()` a needle once, not per comparison.
- No `JSON.parse(JSON.stringify(x))` deep clones in hot paths; no `delete` on hot objects (shape changes).
- Nested loops are only acceptable when one side is a small constant (a handful of dimensions/measures), and then
  say so in a comment.

### Performance: network and I/O are the real cost

- **Fewest requests wins.** Push filtering, projection, ordering and limits to the server (`$filter`, `$select`,
  `$top`, `$orderby`, `$count`, `in` filters) instead of fetching and filtering locally. One request with an `in`
  filter beats N requests.
- **Cache metadata aggressively** (catalogs, table metadata, code lists) through the `Cache` (`cache:` on
  `Upstream.json`/`text`, or `Cache.cached`) with a TTL that matches how often upstream changes; validate against
  upstream `Modified` stamps where available. Concurrent callers of the same key share one in-flight fetch. A cached
  route also gives the stale fallback when the source is down: set `staleSeconds` where the default class (1 h for
  TTL ≤ 10 min, 24 h for ≤ 1 h, 30 days beyond) is wrong, e.g. 1 h for data about people.
- **Versioned cache.** Bump `CACHE_SCHEMA_VERSION` in `src/core/cache/store.ts` whenever the table layout or the
  stored value format changes; a different version wipes the file on open (with its `-wal`/`-shm`).
- **Independent requests run in parallel** (`Effect.forEach`/`Effect.all` with `concurrency`), bounded by the
  source's throttle.
- **Lazy everything**: import runtime-specific modules and heavy source modules only when used; open a source's DB
  on first use; don't do work at module load beyond building constants.
- Stream large HTTP bodies; never buffer twice. Use prepared statements (the adapter caches them by SQL).
- Measure before and after optimising (`hyperfine`, `bun test` timings), and keep the numbers in the PR.

## Testing

- `bun test` (Bun's runner) must stay offline. Effect code runs through `runTest` / `runTestExit` from
  `test/support/effect.ts`: every service on fakes, a fake fetch over a route table (`json`, `text`; an unmatched URL
  is a 404), a temp `CACHE_DIR`, the recorded calls in `world()`, and `clock: "test"` for `TestClock`.
- Time-dependent behaviour (retries, backoff, throttle waits, breaker, 60/180 s deadlines, stale limits) is tested on
  `TestClock`, never with real sleeps. Wrap the call in `drive(...)` (`test/support/effect.ts`) so throttle waits,
  backoff and route timeouts advance virtually; the tk, politie and cbs harnesses do this for every call. Virtual time
  advances about 100 ms per event-loop turn even while real I/O is pending: give real work inside a virtual timeout a
  large limit (see `pdfJsTimeoutMs`).
- A test passes on every day of the year. One whose outcome depends on the date (a year or half-year boundary, a fixture
  with a fixed period) pins it: `setSystemTime` (reset it in `afterEach`), or `TestClock.setTime` inside the driven
  effect (`drive` moves a clock that is behind the wall clock forward). Check with a shifted clock
  (`test/support/shifted-clock.ts`): `TEST_DATE=2027-01-01 bun test`, or a time at which the UTC and Amsterdam dates
  differ, such as `TEST_DATE=2026-12-31T23:30:00Z`.
- MCP behaviour goes through `McpTest.makeClient` from `effect/ai` (in memory, real JSON-RPC encoding) over
  `toolRegistrations` (`src/app/mcp/toolkit.ts`).
- Every tool: input schema accepts the documented examples and keeps parity with 0.2.0 (`expectParity`,
  `test/support/parity.ts`); handler output shape; upstream error → `isError: true`; `deadlineSeconds` matches the
  routes it can reach.
- Failure injection lives in `test/resilience/`: MCP (McpTest), the HTTP app, and spawned processes
  (`test/support/spawn.ts`: exit codes, signals, stdin closing, stdout/stderr split).
- Pure parsing/selection logic (periods, region names, OData filter building) gets table-driven unit tests.
- Live tests (`test/live/*.live.ts`, `bun run test:live`) hit real APIs through `test/support/call-tool.ts`; they
  are not part of `bun test`. Run them with a temp cache: `CACHE_DIR=$(mktemp -d) bun run test:live <source>`. A case
  with `needsKey` is skipped, and says so, when that key is not set (CI has no keys).
- `test/smoke.mjs` runs the built `dist/` under both node and bun (stdio MCP, HTTP, CLI, cache).

## Acceptance checklist

A change is done when the checks below pass. Run them; read the output (don't assume).

Every change:
- [ ] `bun run typecheck` and `bun test` are green (offline).
- [ ] `bun run build` rebuilt `dist/dutch-data.js` (with its `#!/usr/bin/env node` shebang) and `dist/pdf.js`; the
      smoke tests it runs pass on node and bun; a second build gives no diff. Commit `dist/` with the source change.
- [ ] `bun run docs --check` passes. The source pages in `docs/sources/` and the README tables are generated: run
      `bun run docs` after a change to tools, parameters, keys or CLI commands
      ([The source page](docs/adding-a-source.md#the-source-page)).
- [ ] `bun run check:versions`, `bun run check:complexity`, `bun run check:pack` and `bun run check:tool-size`
      pass.
- [ ] A change users notice has a changeset (`bun run changeset`); `bunx changeset status --since=main` passes
      (a change under `src/`, `dist/` or `skills/` that users don't notice: `bun run changeset --empty`).
- [ ] A changeset is a changelog entry, not a PR description: one sentence on what users get, at most a few short
      bullets (tool names yes, internals no), within 500 characters and 6 lines (`bun run check:changesets`).
- [ ] A changed source: `bun run test:live <source>` passes (network), and its skill still matches the tools
      (`test/skills.test.ts`: Data access block, Direct API fallback, `agents/openai.yaml`, tool names exist).

When touching the server, CLI, cache, plugin, packaging or Docker:
- [ ] `bun dist/dutch-data.js --version` and `node dist/dutch-data.js --version` both print the version.
- [ ] After a tool call there is `<CACHE_DIR>/<source>.db`; `dutch-data cache clear <source>` removes only that
      source's files (`.db`, `-wal`, `-shm`, plus the source's `extraCacheFiles`: `cache clear wetten` also removes
      `wetten-index.db`).
- [ ] `bun run inspect`: the stdio server lists the tools and calls `dutch_data_sources`.
- [ ] `bun run dev:serve` + MCP Inspector over HTTP works; bearer auth, Origin allow-list and rate limit behave.
- [ ] `claude plugin validate .` passes; `claude --plugin-dir .` shows the MCP server and the skills.
- [ ] `docker build -t dutch-data . && docker run -p 3000:3000 dutch-data`: `/healthz` is ok, `/mcp` answers, and
      `pdftotext -v` works inside the container.
- [ ] `bun run package:skills` produces one zip per skill in `out/skills/`.
- [ ] The CI workflow passes on a branch before merging to `main`.

When upgrading Effect (`effect`, `@effect/platform-node`, `@effect/platform-bun`, pinned exactly):
- [ ] Every check above, both lists, plus `bun run test:live` for every source.

## Data etiquette

- Identify as `dutch-data/<version> (+https://github.com/j3lte/dutch-data)`. Respect documented rate limits
  (Rechtspraak: ≤ 10 req/s) via the source throttle. No bulk downloads through tools. An export
  (`asFile`) is one selection of at most 500 000 values and 12 MB, within the source's throttle.
- Answers must cite the source (table id, ECLI, document id, URL). Tools return those ids; keep them in outputs.
- **Exception: the wetten metadata index.** The BWB SRU has no free-text search, so the `wetten` source builds a local
  index (`<CACHE_DIR>/wetten-index.db`): one bounded full metadata listing (about 23 sequential SRU pages of 1 000
  records, ~70 MB), repeated at least every 30 days and at each 1 January and 1 July, plus a daily catch-up of
  changed records. The full build runs in the background only (server daemon fiber, or a detached
  `dutch-data wetten index --quiet` child after a one-shot CLI call), never per tool call, never in parallel, one
  process at a time (lease in the index file). The one exception to "background only": a one-shot CLI call may run a
  catch-up inline, bounded to 5 s (`CLI_CATCH_UP_MS`, a few SRU pages at most); the full build and long gaps always go
  to the detached child. A failed build or catch-up is not started again automatically within an hour; a catch-up of
  more than 25 000 records becomes a full build. `WETTEN_INDEX=off` disables all of it in every mode. Law texts are fetched one version at a
  time, only when read.
- **Exception: the ndw CLI commands.** `dutch-data ndw roadworks-planned` (the planning feed, 12 MB gzip / 157 MB of
  XML, hourly) and `dutch-data ndw travel-times` (the measurements, 1.9 MB gzip / 56 MB each minute, plus the segment
  list, 11.6 MB gzip / 144 MB) read feeds too big for a tool call. They are CLI-only `Source.commands`, never MCP
  tools: a person or an agent runs one on request and writes the output to a file. Each feed is streamed item by
  item (`src/sources/ndw/stream.ts`, at most 32 MB compressed and 512 MB of text) and reduced to rows that are
  cached (planned 1 hour, segment list 7 days, measurements 60 s), so a feed is fetched at most once per period.
  `opendata.ndw.nu` answers 429 Too Many Requests after a few big downloads within minutes (seen 2026-12-18): never
  lower those cache periods, and in development and live tests download each big feed once per run (one live case
  per command, a temp `CACHE_DIR` reused across runs, local copies for exploring the XML).
- **Exception: the DUO exam file.** The `duo` source reads DUO's datastore one query at a time; exam results are
  only published as a file, so `duo_exams`, and `duo_school` only when asked with `examens=true`, download one CSV from duo.nl
  (about 4 MB, at most 16 MB), keep the rows cut from it for 7 days and fetch nothing else from the site. No other
  tool downloads it, and no other DUO file is downloaded. A missing five-year window answers 200 with HTML: the
  source then tries the one before (at most 3).
- **Exception: the CBG register file.** The Geneesmiddeleninformatiebank has no query API; the register of medicines
  is one CC0 file (`metadata.csv`, about 16 MB, renewed weekly). The `cbg` source streams it, keeps reduced rows (one
  cached value of under 1 MB) and asks again at most once a day with `If-None-Match`, so the file is downloaded only
  after it changed. A body that is not the whole register is refused and the stored rows answer for at most 30 days: a
  wrong header, a cut line, too few rows, fewer bytes than an uncompressed `Content-Length`, or a tenth fewer rows than
  the stored file. A refusal is remembered for a day, so that file too is downloaded at most once a day, and for ten
  minutes after a transfer that broke off or while nothing stored can answer. A whole file with a tenth fewer rows is
  accepted when it is offered again a day later (same `ETag` and number of rows); it is stored without the `ETag`, so
  the next day downloads it once more. A file cut at a line end with little missing cannot be seen on a first download without
  `Content-Length`. "Not listed" answers rest on `src/sources/cbg/assessed.ts`, every excipient and substance name that
  was judged; a name outside it is unclear. After a new file, `bun scripts/cbg-names.ts <metadata.csv>` shows the new
  names (`--write` adds them as unknown); judge them there and in `ingredients.ts`. No
  other download from the site: leaflets and SmPC documents are linked, never fetched. In development use a local copy;
  the live tests download it once per run.
- **Exception: the kiesraad station files.** Votes per polling station are only published as one ZIP per election on
  data.overheid.nl (at most 8 MB, 64 MB unpacked). Only `kiesraad_polling_stations` downloads it, for the election
  asked, one at a time, and keeps the reduced rows 30 days; no other tool fetches it.
- **The kiesraad election seed** (`src/sources/kiesraad/elections-seed.json`) is generated by the dev script `scripts/kiesraad-elections.ts`, never by a tool: the list exists only as HTML pages, and no tool parses HTML.
- **The lucht station seed** (`src/sources/lucht/stations-seed.json`) is generated by the dev script `scripts/lucht-stations.ts`, never by a tool: one request per station would break Luchtmeetnet's limit of 100 requests per 5 minutes.
- **The KNMI rain-gauge seed** (`src/sources/knmi/rain-stations.json`) is generated by the dev script `scripts/knmi-rain-stations.py`, never by a tool: the keyless service gives no positions, they come from a handful of KNMI Data Platform grids that need a key. No key is stored or used at runtime.
- **The roo change seed** (`src/sources/roo/changes-seed.json`: names, former bodies and change events) is generated
  by the dev script `scripts/roo-changes.ts <raw-dir>`, never by a tool: one request per event and one per existing
  body (its `afkorting`), about 1,500 in all, spaced 300 ms. Rerun it after a herindeling date (1 January) or when a
  `roo_*` tool reports events it did not fetch. The raw folder keeps every answer; what can have changed since the
  committed seed (the lists, existing bodies, events after its check date) is asked again once the answer is a week
  old, so the same command refreshes and resumes. Tests use their own small seed (`test/fixtures/roo/seed.ts`).
- **The FRD index** (`src/sources/bodem/frd-seed.json`: the well, place, period, number of measurements and measured
  range of every formation resistance dossier) is generated by the dev script `scripts/bodem-frd.ts <raw-dir>`, never by
  a tool: BRO's FRD API has no list of all dossiers and no search by place, so the ids are asked one by one until 200 in
  a row after the last one that exists. That is about 560 requests to publiek.broservices.nl, 700 ms apart, and a few to
  PDOK for the places of the wells. The script compares the ids with `/bro-ids` of each owner and fails on a difference.
  Rerun it when `bodem_resistivity` reports dossiers that are not in the index. The raw folder keeps every answer, so a
  broken run resumes; a refresh asks every id again, also the ones that did not exist, once its answer is a week old,
  because ids are not handed out in order. Tests use their own small seed.
- **Exception: the NPR index.** RDW's NPR API (`npropendata.rdw.nl`) has no filter on its list of parking facilities
  (4.7 MB, 1 MB gzip). `rdw_parking_now` downloads it at most once a day and keeps only the few hundred entries with
  live data; after a timeout or a wrong answer it waits 10 minutes before it asks again. Readings are fetched one
  facility at a time, at most 60 per call.
- **The dso documents.** The text of one document of the Omgevingswet is only served whole (`documentstructuur`, about
  11 MB for the largest seen). `dso_rules` and `dso_text` fetch it only when it is read, one document at a time, and
  keep the reduced text of that version for 30 days. Nothing is fetched in the background. Both APIs are only read
  (`GET`, and `POST` only to `_zoek` searches), each with its own throttle: Presenteren 10 requests per second,
  Ruimtelijke plannen 4 per second with at most 3 open, download links 1 per second with at most 2 open.
- **The kadaster BAG API** is for one or a few objects that are used at once (the Kadaster's own guidelines), not for
  filling a database. `kadaster_history` follows one address, building or street, mostly in 1 to 10 requests (1 to 8
  measured). The caps in the code add up to about 70, without retries, for an address that is hard to find and is in
  three very large buildings. The throttle is 5 per second with 3 open. Answers are kept for 10 minutes and nothing is
  fetched in the background. A key may make 50,000 requests a day: never use it for a scan, in a test or a script either.
- No other source may bulk download without the same written exception here.
