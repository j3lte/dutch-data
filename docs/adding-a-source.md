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
   - Optional `commands`: CLI-only `dutch-data <id> <name>` commands, each `{ summary, run }`.
     - Use them for work a person or a spawned child starts, such as building a local index or reading a feed too
       big for a tool call.
     - They are never exposed over MCP. `run` gets the raw arguments and the output format.
     - The source page shows each command with its `--help` text.
   - Optional `extraCacheFiles`: more SQLite files of the source in `CACHE_DIR`.
     - Each has its own `application_id`, so `cache clear <id>` removes them too, only while the stamp matches.
   - See `src/sources/wetten/index.ts`. A source that builds a bulk index needs the written exception in AGENTS.md
     "Data etiquette".
2. **Register it** in `src/app/registry.ts` (`DATA_SOURCES`). Order = order in `tools/list`.
3. **Choose TTLs** per call. Set `defaultTtlSeconds` and `cacheMaxMb` on the source.
   - Catalogs and metadata: long (hours to days), validated against upstream `Modified` stamps where available.
   - Observations: shorter.
   - Live feeds (news, alerts): minutes.
4. **Write tools for an LLM** with `defineTool({ … })` (a `ToolDef`).
   - Every field is in [ToolDef fields](#tooldef-fields).
   - Add the source to `BUDGETS` in `scripts/tool-size.ts` (its measured size plus about 10%);
     `bun run check:tool-size` fails without one.
   - Output: plain JSON data.
     - Keep rows uniform (same keys per row, `null` for missing) so TOON can encode them as a table.
     - Omit absent top-level keys.
     - Always include the ids needed to cite the source.
   - Errors: `inputError(message, hint)` (`src/core/errors.ts`) for bad or ambiguous input.
     - The hint is the candidates or the fix.
     - HTTP failures surface as `UpstreamError` from `Upstream`.
     - A pure function that throws `ToolInputError` runs through `fromPure`.
5. **Effectful functions** are `const name = Effect.fn("<id>.<name>")(function* (…) { … })`.
   - Put the errors in the return type (`Effect.fn.Return<A, ToolInputError | UpstreamError, Upstream>`).
   - Plain helpers stay function declarations.
   - Independent requests run with `Effect.forEach(…, { concurrency })`, not one after the other.
6. **HTTP and cache**: `const up = yield* Upstream`, then `up.json` / `up.text` / `up.bytes` / `up.request` with
   `source: "<id>"`. UA, timeouts, retries, Retry-After, the size cap and the cutoff are handled.
   - Cache a route with `cache: { key, ttlSeconds }` on `json`/`text`, or `Cache.cached(route, effect)` around more
     than one fetch.
   - Every option is in [Upstream and cache options](#upstream-and-cache-options).
7. **Tests**: `test/sources/<id>/*.test.ts` with `runTest` from `test/support/effect.ts`.
   - Use fake upstream routes, a temp `CACHE_DIR`, and `clock: "test"` for anything time-dependent.
   - Fixtures go in `test/fixtures/<id>/`.
   - Per tool: the documented examples decode, the output shape, an upstream error gives `isError: true`,
     `deadlineSeconds`, and the stale fallback of its cached routes.
   - Through MCP: `McpTest.makeClient` over `toolRegistrations`.
   - Live smoke cases in `test/live/<id>.live.ts` (`CACHE_DIR=$(mktemp -d) bun run test:live <id>`).
8. **Skill**: copy two templates, then fill them in.
   - [templates/SKILL.md](../templates/SKILL.md) to `skills/<name>/SKILL.md`.
   - [templates/agents/openai.yaml](../templates/agents/openai.yaml) to `skills/<name>/agents/openai.yaml`.
   - Long reference material goes in `skills/<name>/references/`.
   - Bare tool names only, no shell commands except the source's own CLI-only `dutch-data <id> <command>` (see
     `skills/ndw/SKILL.md`).
   - Run `bun run scripts/skill-requires.ts` (inserts the "Data access" block).
   - Write the "Direct API fallback" section with live-verified requests.
   - Frontmatter must be valid YAML, `description` ≤ 1 024 characters.
9. **Routing**: add a row to the table in `skills/dutch-data/SKILL.md`.
   - Also add it to `overheid_route`'s curated list if the source covers a data need people would ask
     data.overheid.nl about.
10. **Keys**: only when the API needs or offers one. See [API keys](#api-keys).
11. **Source page**: add the source's skill to `SOURCE_SKILLS` (`scripts/source-skills.ts`), run `bun run docs`, then
    write the handwritten part of `docs/sources/<id>.md`. See [The source page](#the-source-page).
12. **Build and commit**: `bun run typecheck && bun run build && bun run docs && bun test`.
    - Commit `dist/` (`dutch-data.js`, `pdf.js`, its licences), `docs/sources/` and the regenerated README with the
      source change. CI fails when one of them is stale.
    - Add a `minor` changeset (`bun run changeset`) that names the source for users.
    - Run `bun run test:live <id>` and the rest of the acceptance checklist in AGENTS.md.

## The source page

Every source has a page for people: `docs/sources/<id>.md`. The boundary maps tool has one too (`map.md`), and
`docs/sources/README.md` lists them all. The page is a required step for a new source. It also changes with an existing
source: after a new or changed tool, parameter, key or CLI command, run `bun run docs` again and read the handwritten
part once more.

1. Run `bun run docs`. It creates a missing page and refreshes the generated parts of every page and of the README.
2. Write the handwritten part. A new page has `TODO` there, and the tests fail until it is gone.
3. Run every CLI example against the built CLI (`node dist/dutch-data.js …`). Each must end with exit code 0.
4. Run `bun run docs --check` and `bun test`.

### Generated and handwritten

| Part | Where | From |
| --- | --- | --- |
| Title, key remark, description, official site, licence, link to the skill | between `<!-- about:start -->` and `<!-- about:end -->` | `Source` |
| Example questions, sample answers, known limits | between the two blocks | written by hand |
| Tools with parameters and flags, CLI-only commands, "API keys" | between `<!-- reference:start -->` and `<!-- reference:end -->` | `ToolDef`, the CLI's own help code, `Source.commands`, `Source.keys` |

**Never edit between the markers**: the next run overwrites it. To change that text, change the tool, the key or
`scripts/gen-docs.ts`. A run never touches the text outside the markers.

### Keys on the page

Both parts follow from `Source.keys` and `requiresEnv` / `requiresOneOf` (see [API keys](#api-keys)). Do not write them
by hand.

| Source | Remark at the top | "API keys" section at the bottom |
| --- | --- | --- |
| Key required, for all tools or for some (`dso`, `kadaster`) | yes | yes |
| Key optional (`rdw`) | no | yes |
| No key | no | no |

The remark is a plain Markdown quote (`>`) right under the title, not a GitHub alert (`> [!IMPORTANT]`): other Markdown
viewers may show an alert as raw text.

### The handwritten part

Three headings, in this order:

- `## Example questions`: 2 to 4 bullets, real questions, each with the tool that answers it.
- `## Sample answers`: 1 or 2, each a `###` heading with the question, one `sh` block with one command, and a line that
  starts with `Answer on YYYY-MM-DD:` (live data: with the time, `Answer on YYYY-MM-DD at 15:05:`).
- `## Known limits`: what the source does not hold, how current it is, what a figure does not mean.

Short sentences, simple English, no marketing. The skill tells an agent how to use the source, the page tells a person
what it offers: link, don't copy.

**Sample answers**

- Real output of a real call, never invented, with the date of that call. Name the source: table id, ECLI, document id
  or link.
- Short: at most about 12 lines. Say so when you left something out.
- Prefer an answer that stays true: a past year, a law on a date.
- **No personal data**: no kentekens of private cars, no home addresses, no names of private persons, no wanted or
  missing persons. Use a public building, a gemeente or a total.
- No API key, and no request headers.

**CLI examples**

- An example runs exactly as written. Pages write `dutch-data …`.
- One command per `sh` block, no pipes. Quote an argument with spaces.
- An example of a tool that needs a key does not show the key or a key file.

### Which check covers what

| Check | Fails when |
| --- | --- |
| `bun run docs --check` (CI), `test/docs-pages.test.ts` | a page is missing or out of date, has no complete handwritten part, or belongs to a source that is gone; the README table or the list of pages is out of date |
| `test/docs-pages.test.ts` | a CLI example names an unknown command or flag, or misses a required argument (offline: it does not check the answer); a link does not resolve |
| `test/gen-docs.test.ts` | the remark or the "API keys" section is in the wrong place, or there for a source without that need; a run would change handwritten text |
| `bun run check:pack` (CI) | a page is missing from the npm package, or the package is over its budget |

No test can see that an answer is wrong, that a sample holds personal data or that a command fails at the source: check
those yourself. The message of a failing test names the file and the step.

## API keys

A key belongs to the source whose own tools use it, never to a raw passthrough tool for another host.

**Read-only.** A key that also gives write access is never used to write. Use POST only for a documented search
endpoint.

1. Describe the key with `KeyInfo` (`src/core/keys.ts`) in the source folder: `name`, `header`, the exact `hosts`,
   `unlocks` (fits after "It unlocks ") and `request` (the page to get one). `src/sources/rdw/keys.ts` is an example.
2. Add the name to `SOURCE_ENV` (`src/core/config.ts`).
3. Put it in `Source.keys`. Then say what needs it:

   | Need | Field |
   | --- | --- |
   | Every tool and command of the source | `Source.requiresEnv` |
   | One tool | `ToolDef.requiresEnv` (all of them) |
   | One tool that works, partly, with any one of several | `ToolDef.requiresOneOf` (at least two names) |
   | The key only adds something or raises a limit | none |

4. Attach it in the client with `withKey`, or `withOptionalKey` for a key that nothing needs. Both refuse to send it
   anywhere but over HTTPS to its own `hosts`. The key must travel in a header: an API that takes it in the URL is not
   supported by `withKey`, and a URL ends up in errors, cache keys and results.
5. Recognise a refused key in the source's own status check and answer with `keyRefused`. Status codes differ per API.
6. Wire it in these five places (a test names the one you forget):
   - `.claude-plugin/plugin.json`: a `userConfig` entry, the name in lower case, `"sensitive": true`.
   - `.mcp.json`: `"DUTCH_DATA_<NAME>": "${user_config.<name>}"`.
   - `deploy/.env.example`: a `#<NAME>=` line.
   - `README.md`: a row in the configuration table.
   - `README.md`: the API key table (`bun run docs`).
7. Mark the live cases that need it with `needsKey: "<NAME>"`, `needsKey: { all: ["<A>", "<B>"] }` or
   `needsKey: { oneOf: ["<A>", "<B>"] }`. Without the keys the runner skips them and says what is missing.
8. The source covers a keyed API from the overheid registry (KNMI, KVK, DNB, …): drop that host from `KEYED_HOSTS` in
   `src/sources/overheid/http.ts`, and when its tools need a key, set `keyed` on its entry in `bronnen.ts` to the
   source itself. The entry then names only the tools that can be called, and only the examples in `voorbeelden` that
   start with the name of such a tool. Its `let` text is shown as it is: keep names of tools that need a key out of it.

`withKey` puts the key in the header and in `RequestSpec.secret`. `Upstream` replaces the secret by `***` in error
messages and in bodies read as text, so also in what the cache stores. It does not do that for `bytes` and `scan`, and
not for a value under 8 characters. Never put request headers in a fixture, and use a fake key in tests.

### A refused key

List every status your check handles in `allowStatus`. The check must return an error for each of them, or
`requestParsed` reads the body as an answer. Here the API answers 401 without a key and 400 with an XML body for a
malformed one:

```ts
const EXAMPLE_KEY: KeyInfo = {
  name: "EXAMPLE_KEY", // in SOURCE_ENV
  header: "x-api-key",
  hosts: ["api.example.org"],
  unlocks: "the example search",
  request: "https://example.org/keys",
};

function refusal(config: Config, spec: RequestSpec, status: number, body: string): UpstreamError | undefined {
  if (status === 401) return keyRefused(config, EXAMPLE_KEY, spec, status);
  if (status !== 400) return undefined;
  if (body.includes("<code>invalid-api-key</code>")) return keyRefused(config, EXAMPLE_KEY, spec, status);
  return new UpstreamError({ source: spec.source, status, url: spec.url, message: "the API refused the query", reason: "status" });
}

const get = Effect.fn("example.get")(function* (url: string) {
  const config = yield* AppConfig;
  const spec = yield* withKey({ source: "example", url, allowStatus: [400, 401] }, EXAMPLE_KEY);
  return yield* requestParsed<Answer>(spec, (status, body) => refusal(config, spec, status, body));
});
```

### A partial answer

A `requiresOneOf` tool that has only some of its keys says what it did not check. `keyGap(config, key, part)` words
that note: the part, the variable, what it unlocks, the request page and how to set it. Call it only for a key that is
not set (`keyState`).

### Offer a document that does not fit

For a document that is too large for an answer and whose own URL needs an API key, a handler can ask for a temporary
download link (`src/core/downloads.ts`). Only offer one when the document does not fit, and only when the source's
licence allows passing the document on. A source whose documents are public gives their own URL instead.

```ts
const document: Downloadable = {
  request: yield* withKey({ source: "example", url, throttle: THROTTLE }, EXAMPLE_KEY),
  filename: `regeling-${id}.json`, // the extension decides the Content-Type
  licence: "Bron: Example, CC-BY 4.0",
};
const offer = yield* (yield* Downloads).offer(document);
return { ...summary, volledig_document: wholeDocument(offer, document, { parts: "Read one article with artikel=…", cli: "Run it with --full." }) };
```

- A link is always a `GET` without a body: a source cannot offer any other request.
- `offer._tag` is `link` (a server with `PUBLIC_URL`), `off` (a server without it) or `local` (stdio and CLI).
  `wholeDocument` words all three.
- The server sends the request again for each download, with the headers you gave, through the same throttle. The
  key stays on the server. Add it with `withKey`, never by hand: a document that repeats the key then
  gets `*` in its place. A key inside a compressed document (zip, some PDFs) or in another encoding (base64) is not
  found.
- The link carries the server's key, so nothing the user typed may change where it goes: validate ids, and encode them
  with `encodeURIComponent`. For a URL from the user, set `publicOnly: true`.
- Never cache an answer that holds a link: it is for one user and works for 15 minutes.
- A download is one request (`retries` is 0 unless you set it) and has its own cutoff: failing downloads do not switch
  off the source's tools.
- A redirect to another origin is refused unless the request sets `allowRedirect`. `maxBytes` can lower the limit of
  64 MiB, never raise it.
- The source must answer 200, uncompressed (the server asks for `accept-encoding: identity`), with a `content-length`
  or chunked: anything else could hide a cut-off document.

### Offer a table as a file

A table that a tool makes itself has no URL at the source. `Downloads.offerFile` lets the tool write it, part by part,
to a file on the hosted server, behind the same kind of link. `cbs_query` is the only tool that does this. Before you
add another:

- Its rows are never about persons, and the licence allows passing the data on.
- It sets `exportsTable: true`. Without it `offerFile` is a defect, and `test/app/registry.test.ts` holds the list of
  tools that may.
- It checks `mode` of `Downloads` and the size of the table before it asks the source for data: with `off` and `local`
  there is no place for a file.
- It writes rows while it reads them, never a whole table in memory, and fails when a page is missing: a part must
  never look like the whole table. Lines go through `csvLine` (`src/lib/csv-write.ts`), which keeps a cell from being
  read as a formula.

## ToolDef fields

Fields of `defineTool({ … })` (step 4).

| Field | What | Rule |
| --- | --- | --- |
| `name` | `<id>_<verb>[_<noun>]` | snake_case, English verbs (`cbs_search_tables`, `tk_votes`) |
| `title` | Short label | A few words |
| `description` | What the LLM reads | See [Writing the description](#writing-the-description) |
| `parameters` | `Schema.Struct({ … })` | See [Writing the parameters](#writing-the-parameters) |
| `readOnly` | `true` | Always |
| `requiresEnv` | Keys this tool needs, all of them | The tool is hidden without them (see [API keys](#api-keys)) |
| `requiresOneOf` | Keys of which one is enough | The tool works partly with any of them |
| `exportsTable` | `true` when the tool may offer its table as a file | See [Offer a table as a file](#offer-a-table-as-a-file) |
| `raw` | `true` for a raw passthrough | Hidden with `RAW_TOOLS=false` |
| `outputFormat` | `"json"` | Only for output that is a format of its own (GeoJSON) |
| `deadlineSeconds` | `180` | When the handler can reach a route whose per-attempt timeout is 60 s or more (bulk observations, CSV, Socrata). Everything else keeps the 60 s default. Test which tools have it |
| `argLimits` | Higher cap for a string argument | See [Argument length](#argument-length) |
| `positional` | Properties the CLI accepts as bare arguments, in order | The last one takes the remaining words |
| `handler(input)` | Returns an `Effect` | Needs only `ToolServices`; fails only with `ToolInputError`, `UpstreamError` or `SourceUnavailable` |

Anything other than those three errors is a defect and reaches the client as "Internal error".

### Writing the description

The description says four things:

- The question the tool answers.
- When to use it instead of its siblings.
- The one or two gotchas that cause wrong calls.
- The output gist.

Every MCP client pays for it on every prompt. Recipes, long examples and rare caveats belong in the source's skill,
which loads only when relevant.

### Writing the parameters

Build `Schema.Struct({ … })` only with the helpers in `src/core/schema.ts` (`str`, `optStr`, `intDefault`, `oneOf`,
`optStrList`, …). Properties are camelCase.

- Every helper takes the field's description: one short line with meaning, format and a tiny example where the format
  isn't obvious.
- Don't repeat defaults or enums the schema already shows.
- Share one description for fields that recur across the source's tools.
- Optional fields are `opt*` helpers (`Schema.optionalKey`), never `Schema.optional`.
- Use `message` on a `pattern` to say how to fix the value ("use YYYY-MM-DD").
- Use `trim` for free text.
- Use `refine` for a check a pattern can't express (a real calendar date).
- Give defaults that keep outputs bounded (`top`, `max`, `chars`).

### Argument length

Every string argument (nested values and object keys too) is capped at 2 000 characters before the handler runs
(`src/core/arg-length.ts`).

- An argument that legitimately takes longer input (a raw OData `$filter`, a full URL) gets a higher cap in `argLimits`.
- The cap is per top-level argument.
- Set it from what the upstream accepts: probe it and say so in a comment.
- `test/core/arg-length.test.ts` pins the table.

## Upstream and cache options

Options of `Upstream` calls and cache routes (step 6).

| Option | What | When |
| --- | --- | --- |
| `source: "<id>"` | Names the source on every `up.*` call | Always |
| `cache: { key, ttlSeconds }` | Caches a route on `json`/`text` | Any route worth caching |
| `Cache.cached(route, effect)` | Caches around more than one fetch | A result built from several requests |
| `staleSeconds` | Limit of the stale fallback | The default is wrong for the data (see below) |
| `ttlSeconds: 0` | No fresh caching, but a fallback with `staleSeconds` | A live call that should still have a fallback |
| `valid` | Check on the cached value (`cache: { key, ttlSeconds, valid }`) | A value that must not replace the fallback row (see below) |
| `timeoutMs` | Per-attempt timeout, default 15 s | Slow endpoints; see `deadlineSeconds` above |
| `throttle: { key, perSecond }` | Rate limit | Documented rate limits |
| `breakerKey` | Cutoff key per upstream host | The source talks to more than one host |
| `publicOnly: true` | SSRF guard, checked on every redirect | Tools that fetch caller-supplied URLs |
| `acceptBody` + `acceptBodyMessage` | `text` only: a 2xx body failing the check (an HTML page instead of CSV) fails as a counted 503 inside the breaker, no retry, stale fallback eligible | The upstream answers 200 with something that is not the data |
| `allowStatus: [404]` | Lets a status through to the handler | A status is an answer the handler turns into a `ToolInputError` |

### Stale fallback

A cached route is also the stale fallback when the source is down. The newest stored value answers within its limit,
and the result says how old it is.

| TTL | Default limit |
| --- | --- |
| 10 min or less | 1 h |
| 1 h or less | 24 h |
| Longer | 30 days |

Set `staleSeconds` when that is wrong for the data: 1 h for anything about people (missing or wanted persons) or live
schedules, whatever the TTL.

### `valid`

`valid` is checked on the fetcher's value before it is stored.

- A value that fails it is returned to the caller but not stored, so it cannot replace the row that serves as
  fallback.
- It is checked again on a stored value (after the JSON round-trip). That value then counts as a miss, not as a
  fallback.
- So it must accept plain JSON data and must not depend on Date objects or undefined fields.

### `breakerKey`

Use one per upstream host when the source talks to more than one (`politie-pdok`, `tk-sru`, `tk-debatdirect`). One
flaky host must not cut off the source's other tools.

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
