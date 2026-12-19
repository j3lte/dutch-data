# Adding a source

A source is a folder under `src/sources/<id>/` whose `index.ts` exports a `Source` (see `src/core/tool.ts`). The
CLI, the stdio MCP server and the HTTP MCP server pick its tools up from the registry; no other wiring is needed.
Read [AGENTS.md](../AGENTS.md) first: the coding standards (function declarations, Effect conventions, no quadratic
algorithms, fewest requests) apply to every source.

## Checklist

1. **Create `src/sources/<id>/index.ts`** exporting `export const source: Source = { … }`.
   - `id`: short, `[a-z0-9-]+`. It is the tool prefix (`<id>_…`, dashes become underscores), the cache file
     (`<CACHE_DIR>/<id>.db`), the default cutoff key and the CLI namespace (`dutch-data <id> <command>`).
   - Put the API client in its own module(s) (`client.ts`, `http.ts`, …); keep `index.ts` (or `tools.ts`) to tool
     definitions.
   - Optional: `commands` (CLI-only `dutch-data <id> <name>` commands, each `{ summary, run }`, for work a person or a
     spawned child starts, such as building a local index or reading a feed too big for a tool call; never exposed
     over MCP; `run` gets the raw arguments and the output format; the README lists them under the source) and `extraCacheFiles` (more SQLite files of the source in
     `CACHE_DIR`, each with its own `application_id`, so `cache clear <id>` removes them too, only while the stamp
     matches). See `src/sources/wetten/index.ts`. A source that builds a bulk index needs the written exception in
     AGENTS.md "Data etiquette".
2. **Register it** in `src/app/registry.ts` (`DATA_SOURCES`). Order = order in `tools/list`.
3. **Choose TTLs** per call: catalogs/metadata long (hours–days, validated against upstream `Modified` stamps
   where available), observations shorter, live feeds (news, alerts) minutes. Set `defaultTtlSeconds` and
   `cacheMaxMb` on the source.
4. **Write tools for an LLM** with `defineTool({ … })` (a `ToolDef`).
   - Name `<id>_<verb>[_<noun>]`, snake_case, English verbs (`cbs_search_tables`, `tk_votes`). `title`: a few words.
   - `description`: the question it answers, when to use it instead of its siblings, the one or two gotchas that
     cause wrong calls, and the output gist. Every MCP client pays for it on every prompt: recipes, long examples
     and rare caveats belong in the source's skill, which loads only when relevant.
   - `parameters`: `Schema.Struct({ … })` built only with the helpers in `src/core/schema.ts` (`str`, `optStr`,
     `intDefault`, `oneOf`, `optStrList`, …), camelCase properties. Every helper takes the field's description: one
     short line with meaning, format and a tiny example where the format isn't obvious. Don't repeat defaults or
     enums the schema already shows; share one description for fields that recur across the source's tools.
     Optional fields are `opt*` helpers (`Schema.optionalKey`), never `Schema.optional`. Use `message` on a
     `pattern` to say how to fix the value ("use YYYY-MM-DD"), `trim` for free text, `refine` for a check a pattern
     can't express (a real calendar date). Defaults that keep outputs bounded (`top`, `max`, `chars`).
   - `readOnly: true`; `raw: true` for a raw passthrough (hidden with `RAW_TOOLS=false`); `outputFormat: "json"`
     only for output that is a format of its own (GeoJSON).
   - `deadlineSeconds: 180` when the handler can reach a route whose per-attempt timeout is 60 s or more (bulk
     observations, CSV, Socrata); everything else keeps the 60 s default. Test which tools have it.
   - `argLimits`: every string argument (nested values and object keys too) is capped at 2 000 characters before the
     handler runs (`src/core/arg-length.ts`). An argument that legitimately takes longer input (a raw OData
     `$filter`, a full URL) gets a higher cap here, per top-level argument, set from what the upstream accepts (probe
     it and say so in a comment); `test/core/arg-length.test.ts` pins the table.
   - `positional`: properties the CLI accepts as bare arguments, in order (the last one takes the remaining words).
   - `handler(input)` returns an `Effect` that needs only `ToolServices` and fails only with `ToolInputError`,
     `UpstreamError` or `SourceUnavailable`. Anything else is a defect and reaches the client as "Internal error".
   - Add the source to `BUDGETS` in `scripts/tool-size.ts` (its measured size plus about 10%);
     `bun run check:tool-size` fails without one.
   - Output: plain JSON data. Keep rows uniform (same keys per row, `null` for missing) so TOON can encode them as a
     table; omit absent top-level keys. Always include the ids needed to cite the source.
   - Errors: `inputError(message, hint)` (`src/core/errors.ts`) for bad or ambiguous input (hint = the candidates
     or the fix); HTTP failures surface as `UpstreamError` from `Upstream`. A pure function that throws
     `ToolInputError` runs through `fromPure`.
5. **Effectful functions** are `const name = Effect.fn("<id>.<name>")(function* (…) { … })`, with the errors in
   the return type (`Effect.fn.Return<A, ToolInputError | UpstreamError, Upstream>`). Plain helpers stay function
   declarations. Independent requests run with `Effect.forEach(…, { concurrency })`, not one after the other.
6. **HTTP and cache**: `const up = yield* Upstream`, then `up.json` / `up.text` / `up.bytes` / `up.request` with
   `source: "<id>"` (UA, timeouts, retries, Retry-After, the size cap and the cutoff are handled). Cache a route
   with `cache: { key, ttlSeconds }` on `json`/`text`, or `Cache.cached(route, effect)` around more than one fetch.
   - A cached route is also the stale fallback when the source is down: the newest stored value answers within its
     limit (by TTL: 1 h for ≤ 10 min, 24 h for ≤ 1 h, 30 days beyond) and the result says how old it is. Set
     `staleSeconds` when that is wrong for the data: 1 h for anything about people (missing or wanted persons) or
     live schedules, whatever the TTL. A live call that should still have a fallback can use `ttlSeconds: 0` with a
     `staleSeconds`.
   - `valid` on the cache route (`cache: { key, ttlSeconds, valid }`) is checked on a fetched value before it is
     stored: a value that fails it is returned to the caller but not stored, so it cannot replace the row that serves
     as fallback. It is checked again on a stored value, which then counts as a miss, not as a fallback.
     `valid` runs on the fetcher's value before storing and on the JSON round-trip on a hit, so it must accept plain
     JSON data and must not depend on Date objects or undefined fields.
   - `timeoutMs` per attempt for slow endpoints (default 15 s); see `deadlineSeconds` above.
   - `throttle: { key, perSecond }` for documented rate limits.
   - `breakerKey` per upstream host when the source talks to more than one (`politie-pdok`, `tk-sru`,
     `tk-debatdirect`): one flaky host must not cut off the source's other tools.
   - `publicOnly: true` for tools that fetch caller-supplied URLs (SSRF guard, checked on every redirect).
   - `allowStatus: [404]` when a status is an answer the handler turns into a `ToolInputError`.
7. **Tests**: `test/sources/<id>/*.test.ts` with `runTest` from `test/support/effect.ts` (fake upstream routes, temp
   `CACHE_DIR`, `clock: "test"` for anything time-dependent); fixtures in `test/fixtures/<id>/`. Per tool: the
   documented examples decode, the output shape, an upstream error gives `isError: true`, `deadlineSeconds`, and the
   stale fallback of its cached routes. Through MCP: `McpTest.makeClient` over `toolRegistrations`. Live smoke
   cases in `test/live/<id>.live.ts` (`CACHE_DIR=$(mktemp -d) bun run test:live <id>`).
8. **Skill**: copy [templates/SKILL.md](../templates/SKILL.md) to `skills/<name>/SKILL.md` and
   [templates/agents/openai.yaml](../templates/agents/openai.yaml) to `skills/<name>/agents/openai.yaml`; long
   reference material in `skills/<name>/references/`. Bare tool names only, no shell commands except the source's
   own CLI-only `dutch-data <id> <command>` (see `skills/ndw/SKILL.md`). Run
   `bun run scripts/skill-requires.ts` (inserts the "Data access" block) and write the "Direct API fallback"
   section with live-verified requests. Frontmatter must be valid YAML, `description` ≤ 1 024 characters.
9. **Routing**: add a row to the table in `skills/dutch-data/SKILL.md`, and to `overheid_route`'s curated list if
   the source covers a data need people would ask data.overheid.nl about.
10. **Keys**: a key belongs to the source whose own tools use it, never to a raw passthrough tool for another
    host. A new env var (e.g. `EXAMPLE_KEY`) goes in `SOURCE_ENV` (`src/core/config.ts`, empty today), `userConfig`
    in `.claude-plugin/plugin.json`, `.mcp.json` (as `DUTCH_DATA_<NAME>`), `deploy/.env.example` and the README. Use
    `requiresEnv` only if the source is useless without it, else `optionalEnv`. When the source covers a keyed API
    from the overheid registry (KNMI, KVK, DNB, …), drop that host from `KEYED_HOSTS` in
    `src/sources/overheid/http.ts` and update its `sleutel` text in `bronnen.ts`.
11. **Build and commit**: `bun run typecheck && bun test && bun run build && bun run docs`, then commit `dist/`
    (`dutch-data.js`, `pdf.js`, its licences) and the regenerated README with the source change (CI fails on a stale
    `dist/` or README). Add a `minor` changeset (`bun run changeset`) that names the source for users. Run
    `bun run test:live <id>` and the rest of the acceptance checklist in AGENTS.md.

## A minimal tool

```ts
import { Effect, Schema } from "effect";
import { inputError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { intDefault, str } from "../../core/schema.ts";
import { defineTool } from "../../core/tool.ts";

const SOURCE = "example";

interface Hit {
  id: string;
  title: string;
}

const search = Effect.fn("example.search")(function* (query: string, top: number) {
  if (query.length > 200) return yield* inputError("query too long", "Use a few keywords.");
  const up = yield* Upstream;
  const url = `https://api.example.nl/search?q=${encodeURIComponent(query)}&top=${top}`;
  const hits = yield* up.json<Hit[]>({ source: SOURCE, url, cache: { key: `search:${query}:${top}`, ttlSeconds: 3_600 } });
  return { hits: hits.map((h) => ({ id: h.id, title: h.title })) };
});

export const searchTool = defineTool({
  name: "example_search",
  title: "Search example records",
  description: "Find example records by keyword; newest first. Returns hits with their id (cite it).",
  parameters: Schema.Struct({
    query: str("Keywords, e.g. stikstof.", { min: 1, trim: true }),
    top: intDefault("Hits to return.", 20, { min: 1, max: 100 }),
  }),
  readOnly: true,
  positional: ["query"],
  handler(input) {
    return search(input.query, input.top);
  },
});
```
