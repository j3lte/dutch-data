# Adding a source

A source is a folder under `src/sources/<id>/` whose `index.ts` exports a `Source` (see `src/sources/types.ts`).
The CLI, the stdio MCP server and the HTTP MCP server pick its tools up from the registry; no other wiring is
needed. Read [AGENTS.md](../AGENTS.md) first: the coding standards (function declarations, no quadratic algorithms,
fewest requests) apply to every source.

## Checklist

1. **Create `src/sources/<id>/index.ts`** exporting `export const source: Source = { … }`.
   - `id`: short, `[a-z0-9-]+`. It is the tool prefix (`<id>_…`, dashes become underscores), the cache file
     (`<CACHE_DIR>/<id>.db`) and the CLI namespace (`dutch-data <id> <command>`).
   - Put the API client in its own module(s) (`client.ts`, `lib.ts`, …); keep `index.ts` to tool definitions.
2. **Register it** in `src/sources/index.ts` (`DATA_SOURCES`). Order = order in `tools/list`.
3. **Choose TTLs** per call: catalogs/metadata long (hours–days, validated against upstream `Modified` stamps
   where available), observations shorter, live feeds (news, alerts) minutes or uncached. Set `defaultTtlSeconds`
   and `cacheMaxMb` on the source.
4. **Write tools for an LLM.**
   - Name `<id>_<verb>[_<noun>]`, snake_case, English verbs (`cbs_search_tables`, `tk_votes`).
   - `description`: the question it answers, when to use it instead of its siblings, the one or two gotchas that
     cause wrong calls, and the output gist. Every MCP client pays for it on every prompt: recipes, long examples
     and rare caveats belong in the source's skill, which loads only when relevant.
   - `inputSchema`: `z.object({…})` (zod v4), camelCase properties, `.describe()` on every field: one short line
     with meaning, format and a tiny example where the format isn't obvious. Don't repeat defaults or enums the
     schema already shows; share one describe text for fields that recur across the source's tools. Defaults that
     keep outputs bounded (`top`, `max`, `chars`).
   - Add the source to `BUDGETS` in `scripts/tool-size.ts` (its measured size plus about 10%);
     `bun run check:tool-size` fails without one.
   - `positional`: properties the CLI accepts as bare arguments, in order (the last one takes the remaining words).
   - Output: plain JSON data. Keep rows uniform (same keys per row, `null` for missing) so TOON can encode them as a
     table; omit absent top-level keys. Always include the ids needed to cite the source.
   - Errors: `ToolInputError(message, hint)` for bad or ambiguous input (hint = the candidates or the fix);
     HTTP failures surface as `UpstreamError` from `src/http-client.ts`.
5. **HTTP and cache**: use `fetchJson` / `fetchText` / `request` from `src/http-client.ts` with `source: "<id>"`
   (UA, timeout, retries and Retry-After are handled), `cache: { key, ttl }` or `cached()` from `src/cache.ts`.
   Respect documented rate limits with a module-level `Throttle`. Tools that fetch caller-supplied URLs must pass
   `publicOnly: true`.
6. **Tests**: `test/sources/<id>/*.test.ts` with mocked `fetch` (`test/helpers.ts`) and a temp `CACHE_DIR`; fixtures
   in `test/fixtures/<id>/`. Live smoke cases in `test/live/<id>.live.ts` (`bun run test:live <id>`).
7. **Skill**: copy [templates/SKILL.md](../templates/SKILL.md) to `skills/<name>/SKILL.md` and
   [templates/agents/openai.yaml](../templates/agents/openai.yaml) to `skills/<name>/agents/openai.yaml`; long
   reference material in `skills/<name>/references/`. Bare tool names only, no shell commands. Run
   `bun run scripts/skill-requires.ts` (inserts the "Data access" block) and write the "Direct API fallback"
   section with live-verified requests. Frontmatter must be valid YAML, `description` ≤ 1 024 characters.
8. **Routing**: add a row to the table in `skills/dutch-data/SKILL.md`, and to `overheid_route`'s curated list if
   the source covers a data need people would ask data.overheid.nl about.
9. **Keys**: a key belongs to the source whose own tools use it, never to a raw passthrough tool for another
   host. A new env var (e.g. `EXAMPLE_KEY`) goes in `SOURCE_ENV` (`src/config.ts`, empty today), `userConfig` in
   `.claude-plugin/plugin.json`, `.mcp.json` (as `DUTCH_DATA_<NAME>`), `deploy/.env.example` and the README. Use
   `requiresEnv` only if the source is useless without it, else `optionalEnv`. When the source covers a keyed API
   from the overheid registry (KNMI, KVK, DNB, …), drop that host from `KEYED_HOSTS` in
   `src/sources/overheid/http.ts` and update its `sleutel` text in `bronnen.ts`.
10. **Build and commit**: `bun run typecheck && bun test && bun run build && bun run docs`, then commit `dist/`
    (`dutch-data.js`, `pdf.js`, its licences) and the regenerated README with the source change (CI fails on a stale
    `dist/` or README). Add a `minor` changeset (`bun run changeset`) that names the source for users. Run
    `bun run test:live <id>` and the rest of the acceptance checklist in AGENTS.md.
