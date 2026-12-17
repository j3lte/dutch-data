# AGENTS.md — `@j3lte/dutch-data`

Toolkit that gives LLM agents access to Dutch public data. One codebase, three ways to ship it:

1. **Claude Code plugin**: skills (`skills/`) plus a bundled stdio MCP server (`.mcp.json` → `dist/dutch-data.js mcp`).
   The repo is its own plugin marketplace (`.claude-plugin/`).
2. **npm package** `@j3lte/dutch-data`: CLI plus stdio MCP server for other MCP clients
   (`bunx --bun @j3lte/dutch-data mcp`, or `npx -y @j3lte/dutch-data mcp`).
3. **Self-hostable HTTP MCP server**: stateless Streamable HTTP (`dutch-data serve`), Docker image on GHCR.

Sources: **CBS StatLine** (`cbs`), **Politie** (`politie`), **data.overheid.nl + curated government APIs** (`overheid`),
**Rechtspraak** (`rechtspraak`), **Tweede Kamer** (`tk`). All read-only, public, no API keys. An API that needs a key
(DNB, KNMI, KVK, …) gets its own source and skill, with its key, rather than a key on a raw tool.

## Commands

```sh
bun install
bun run dev -- <args>        # CLI from source, e.g. bun run dev -- cbs search-tables werkloosheid
bun run dev:mcp              # stdio MCP server from source
bun run dev:serve            # HTTP MCP server from source (127.0.0.1:3000/mcp)
bun run typecheck            # tsc --noEmit with TypeScript 7 (typescript-native)
bun test                     # unit tests, offline (mocked fetch, temp CACHE_DIR)
bun run test:live            # live smoke tests against the real APIs (network)
bun run build                # dist/dutch-data.js + dist/pdf.js, then smoke tests on node and bun
bun run check:versions       # package.json, plugin.json, marketplace.json in sync
bun run check:complexity     # every function at most CCN 15 (--top 20 lists the worst)
bun run check:pack           # npm package: exact file allowlist, tarball size budget
bun run check:tool-size      # tools/list bytes per source within budget (no --check: per-tool sizes)
bun run changeset            # describe a user-facing change (patch/minor/major) for the next release
bun run inspect              # MCP Inspector on the stdio server
```

## Layout

```
src/main.ts            argv router: mcp | serve | cache | sources | <source> <command>
src/config.ts          env parsing, frozen typed config (single source of truth for env vars)
src/log.ts             stderr-only logger
src/runtime/           the ONLY place that checks globalThis.Bun; Bun.serve vs node:http adapters
src/db/                SqliteDb adapter: bun:sqlite (bun.ts) and node:sqlite (node.ts), loaded lazily
src/cache.ts           bounded per-source SQLite cache, <CACHE_DIR>/<source>.db
src/http-client.ts     fetch wrapper: UA, timeout, retry/backoff, throttle, UpstreamError, cache routing
src/sources/<id>/      one folder per data source; index.ts exports a `Source` (tools = ToolDef[])
src/net/public-url.ts  SSRF guard: http(s) on public hosts only (CIDR table for IPv4/IPv6, DNS-resolved)
src/lib/               shared, source-agnostic helpers (text, OData, dates, numbers, concurrency, output bounds)
src/sources/index.ts   source registry + built-in meta tool `dutch_data_sources`
src/mcp/               registerTools(), stdio server, stateless HTTP handler
src/cli/               generic CLI derived from the tool registry (no per-source CLI code)
skills/<name>/SKILL.md skills: bare tool names, no shell commands; "Data access" block (scripts/skill-requires.ts)
                       and a per-skill "Direct API fallback" section (test/skills.test.ts enforces both)
skills/<name>/agents/openai.yaml  Codex picker metadata (display_name, short_description)
templates/             skill templates (kept outside skills/ so they are never loaded)
dist/dutch-data.js     COMMITTED bundle (node target); rebuild and commit after any src change
dist/pdf.js            COMMITTED built-in PDF reader (unpdf/pdf.js), imported only when pdftotext is missing
.changeset/            pending changesets; the release workflow turns them into CHANGELOG.md and a version bump
SCOPE.md               what the project is, the bar for issues, what a new source needs
CONTRIBUTING.md        where each request goes, rules for issues written with AI, pull requests
SECURITY.md            private vulnerability reports; what is in scope
.github/ISSUE_TEMPLATE/  issue forms: bug, idea or feedback, new data source
```

Adding a source: follow [docs/adding-a-source.md](docs/adding-a-source.md).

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
  source). A new source starts only from an accepted "New data source" issue.
- **Drafting an issue for this repo:** follow "Issues written with AI" in [CONTRIBUTING.md](CONTRIBUTING.md): one
  problem per issue, the tool call or command first, no pasted specs or rewritten skills. Never file issues for the
  user's own project here.
- **Keep the router honest.** `skills/dutch-data/SKILL.md` maps questions to sources and tools. Whenever you add,
  rename or remove a tool or source, or change what a tool answers, update its table (and `overheid_route`'s curated
  list when a government API is involved) in the same change. A router that names a stale tool sends every agent
  the wrong way.
- **Labels:** issue forms add `bug`, `enhancement` or `new-source` plus `needs-triage`. `needs-info` closes an issue
  after 14 days without a reply (`.github/workflows/needs-info.yml`); a reply puts it back in `needs-triage`.

## Hard rules

- **stdout belongs to the stdio MCP transport.** Log with `src/log.ts` (stderr). Never `console.log` in `src/`
  except the CLI's final result output in `src/cli/`.
- **Runtime boundary.** Only `src/runtime/index.ts` checks for Bun. `bun:sqlite` is imported only in `src/db/bun.ts`,
  `node:sqlite` only in `src/db/node.ts`, `Bun.serve` only in `src/runtime/serve-bun.ts`; all via dynamic `import()`.
  Everything else must run unchanged on Node ≥ 24 and Bun ≥ 1.2. No other Bun-only APIs (`Bun.file`, `Bun.argv`, …).
  Development and CI use the latest Bun, pinned in `.bun-version`; the CI smoke matrix also runs the bundle on Bun
  1.2.0, the `engines` floor. Never write a literal `import("node:sqlite")`: Bun 1.2.x and 1.3.0 resolve it at load
  time and refuse to start (see `src/db/node.ts`).
- **All tools are read-only** and never expose arbitrary SQL. `cache.query()` is internal/CLI only.
- **Errors**: sources throw `UpstreamError` (HTTP) or `ToolInputError` (bad input, with a hint the LLM can act on).
  The MCP layer turns them into `isError: true` results. Never leak stack traces to clients.
- **Secrets**: API keys come from env via `src/config.ts` only. Never log tokens, keys or request bodies.
- **Versions**: `package.json`, `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json` always match.
  Never bump them by hand: every user-facing change adds a changeset (`bun run changeset`), and the release
  workflow's version PR (`bun run version`) bumps all three, writes `CHANGELOG.md` and rebuilds `dist/`
  ([docs/releasing.md](docs/releasing.md)).
- **dist/ is committed**: CI fails when `bun run build` changes it. Build before committing source changes.

## Coding standards

### Style

- **Function declarations** for every named function: `function parsePeriod(s: string): Period { … }`, also when
  exported (`export function …`, `export async function …`). Arrow functions only for short inline callbacks
  (`rows.map((r) => r.id)`) and for closures that must capture `this`-less lexical state. No `const fn = () => {}`
  at module scope.
- TypeScript strict, `noUncheckedIndexedAccess`. No `any`: use `unknown` and narrow. `import type` for types
  (`verbatimModuleSyntax`). Relative imports carry the `.ts` extension.
- **TypeScript 7 type-checks** (`typescript-native`, an npm alias, called by path in `bun run typecheck`).
  `typescript` is TypeScript 6 on purpose: `scripts/complexity.ts` needs its compiler API (TS 7 has no stable one yet)
  and editors that load the workspace `tsserver.js` need it (TS 7 ships none). Nothing else imports either.
- Small pure functions over classes; a class only when it owns a resource with a lifecycle (a DB handle, a throttle).
- Named exports only, no default exports. One concept per file; `index.ts` re-exports nothing it does not own.
- Data contracts with zod v4 schemas (tool inputs). Describe every field (`.describe(…)`): the description is what
  the LLM sees.
- Comments explain *why* (API quirks, limits, data caveats), not what the code does. Keep the upstream quirks the
  original skills documented: they were hard-won.
- No new runtime dependencies without a strong reason. Everything is bundled into `dist/`; deps are devDependencies.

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
- **Cache metadata aggressively** (catalogs, table metadata, code lists) through `src/cache.ts` with a TTL that
  matches how often upstream changes; validate against upstream `Modified` stamps where available. Concurrent callers
  of the same key share one in-flight fetch.
- **Independent requests run in parallel** (`Promise.all`), bounded by the source's throttle. Never `await` in a loop
  when the iterations don't depend on each other.
- **Lazy everything**: import runtime-specific modules and heavy source modules only when used; open a source's DB
  on first use; don't do work at module load beyond building constants.
- Stream large HTTP bodies; never buffer twice. Use prepared statements (the adapter caches them by SQL).
- Measure before and after optimising (`hyperfine`, `bun test` timings), and keep the numbers in the PR.

## Testing

- `bun test` must stay offline: mock `fetch` (see `test/helpers.ts`), use a temp `CACHE_DIR` per test.
- Every tool: input schema accepts the documented examples; handler output shape; upstream error → `isError: true`.
- Pure parsing/selection logic (periods, region names, OData filter building) gets table-driven unit tests.
- Live tests (`test/live/*.live.ts`, `bun run test:live`) hit real APIs; they are not part of `bun test`.
- `test/smoke.mjs` runs the built `dist/` under both node and bun (stdio MCP, HTTP, CLI, cache).

## Acceptance checklist

A change is done when the checks below pass. Run them; read the output (don't assume).

Every change:
- [ ] `bun run typecheck` and `bun test` are green (offline).
- [ ] `bun run build` rebuilt `dist/dutch-data.js` (with its `#!/usr/bin/env node` shebang) and `dist/pdf.js`; the
      smoke tests it runs pass on node and bun; a second build gives no diff. Commit `dist/` with the source change.
- [ ] `bun run docs --check` passes (README tool tables are generated: run `bun run docs` after changing tools).
- [ ] `bun run check:versions`, `bun run check:complexity`, `bun run check:pack` and `bun run check:tool-size`
      pass.
- [ ] A change users notice has a changeset (`bun run changeset`); `bunx changeset status --since=main` passes
      (a change under `src/`, `dist/` or `skills/` that users don't notice: `bun run changeset --empty`).
- [ ] A changed source: `bun run test:live <source>` passes (network), and its skill still matches the tools
      (`test/skills.test.ts`: Data access block, Direct API fallback, `agents/openai.yaml`, tool names exist).

When touching the server, CLI, cache, plugin, packaging or Docker:
- [ ] `bun dist/dutch-data.js --version` and `node dist/dutch-data.js --version` both print the version.
- [ ] After a tool call there is `<CACHE_DIR>/<source>.db`; `dutch-data cache clear <source>` removes only that
      source's files (`.db`, `-wal`, `-shm`).
- [ ] `bun run inspect`: the stdio server lists the tools and calls `dutch_data_sources`.
- [ ] `bun run dev:serve` + MCP Inspector over HTTP works; bearer auth, Origin allow-list and rate limit behave.
- [ ] `claude plugin validate .` passes; `claude --plugin-dir .` shows the MCP server and the skills.
- [ ] `docker build -t dutch-data . && docker run -p 3000:3000 dutch-data`: `/healthz` is ok, `/mcp` answers, and
      `pdftotext -v` works inside the container.
- [ ] `bun run package:skills` produces one zip per skill in `out/skills/`.
- [ ] The CI workflow passes on a branch before merging to `main`.

## Data etiquette

- Identify as `dutch-data/<version> (+https://github.com/j3lte/dutch-data)`. Respect documented rate limits
  (Rechtspraak: ≤ 10 req/s) via the source throttle. No bulk downloads through tools.
- Answers must cite the source (table id, ECLI, document id, URL). Tools return those ids; keep them in outputs.
