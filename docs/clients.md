# Client setup

Two ways to connect:

- **Local (stdio)**: the client starts `dutch-data mcp` itself.
  - Needs Bun ≥ 1.2 (recommended) or Node ≥ 24 (current LTS: 26).
  - Use `bunx --bun @j3lte/dutch-data mcp`.
  - The `--bun` flag must come **before** the package name. The bundle has a `#!/usr/bin/env node` shebang, so plain
    `bunx @j3lte/dutch-data` runs it under Node.
  - The Node alternative is `npx -y @j3lte/dutch-data mcp`.
- **Remote (HTTP)**: point the client at a [self-hosted](self-hosting.md) server, e.g.
  `https://mcp.example.org/mcp`.

Settings (see the README):

- Local: put them in the `env` block of the config.
- Remote: put them in the server's environment.
- [API keys](../README.md#api-keys) are settings too. Only the sources `dso` (Omgevingswet) and `kadaster` (BAG
  history) need one; all other sources work without a key.
- `OUTPUT_FORMAT=json` switches tool output from TOON to JSON.

Entries marked *(unverified)* follow the client's documentation but were not tested end to end.

## Claude Code

Install the plugin (MCP server and skills):

```
/plugin marketplace add j3lte/dutch-data
/plugin install dutch-data@dutch-data
```

The plugin asks for the output format, the raw tools, which sources to load and for API keys. Without the
plugin:

```sh
claude mcp add dutch-data -- bunx --bun @j3lte/dutch-data mcp
claude mcp add --transport http dutch-data https://mcp.example.org/mcp --header "Authorization: Bearer <token>"
```

## Claude Code cloud sessions

We have not tested dutch-data in a cloud session. This section follows Anthropic's documentation of
[cloud environments](https://code.claude.com/docs/en/cloud-environments).

- Plugins you installed on your computer are not available there. To use the plugin, add it to your claude.ai
  account ([how](https://code.claude.com/docs/en/plugins/install)).
- **Environment variable**: everyone who uses the environment can read it. Don't put a key there if others use it.
- **Network secret**: Anthropic's agent proxy adds a header to requests for the hosts you list, after each request
  leaves the VM. Give it the hosts and the header of the API, for RDW `opendata.rdw.nl` and `X-App-Token` without a
  prefix.
- The program cannot see such a key. For a key that a tool needs, also set the environment variable `KEYS_FROM_PROXY`
  to the names of those keys, comma-separated. Without it, those tools stay hidden. The `dso_*` and `kadaster_*` tools need it. For RDW the
  network secret alone is enough, because its key is optional.

The documentation does not state these points:

- Whether the requests of an MCP server process get the header, as the requests of a shell command do. For setup
  scripts it says that a command must honor `HTTPS_PROXY`. Node's `fetch` does that only with `NODE_USE_ENV_PROXY=1`.
- Whether an MCP server process gets the environment's variables, such as `KEYS_FROM_PROXY`.
- How the options of a synced plugin, such as a key field, are filled in.

## Claude Desktop

`claude_desktop_config.json` (Settings → Developer → Edit Config):

```json
{
  "mcpServers": {
    "dutch-data": {
      "command": "bunx",
      "args": ["--bun", "@j3lte/dutch-data", "mcp"],
      "env": { "OUTPUT_FORMAT": "toon" }
    }
  }
}
```

Node variant: `"command": "npx", "args": ["-y", "@j3lte/dutch-data", "mcp"]`. On macOS, GUI apps may not see your
shell `PATH`; use the absolute path of `bunx` (`which bunx`) if the server does not start.

## Cursor

`~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (project), same shape as Claude Desktop:

```json
{ "mcpServers": { "dutch-data": { "command": "bunx", "args": ["--bun", "@j3lte/dutch-data", "mcp"] } } }
```

Remote: `{ "mcpServers": { "dutch-data": { "url": "https://mcp.example.org/mcp", "headers": { "Authorization": "Bearer <token>" } } } }`

## Gemini CLI

`~/.gemini/settings.json` or `.gemini/settings.json`:

```json
{ "mcpServers": { "dutch-data": { "command": "bunx", "args": ["--bun", "@j3lte/dutch-data", "mcp"] } } }
```

Remote: `"httpUrl": "https://mcp.example.org/mcp", "headers": { "Authorization": "Bearer <token>" }`.

## Codex CLI

`~/.codex/config.toml`:

```toml
[mcp_servers.dutch-data]
command = "bunx"
args = ["--bun", "@j3lte/dutch-data", "mcp"]
# env = { SOURCES = "cbs,tk" }
```

Remote *(unverified)*: `url = "https://mcp.example.org/mcp"` with `bearer_token_env_var = "DUTCH_DATA_TOKEN"`.

## Grok CLI *(unverified)*

```sh
grok mcp add dutch-data --transport stdio --command bunx --args --bun @j3lte/dutch-data mcp
```

## claude.ai

Settings → Connectors → *Add custom connector* → the server URL. Custom connectors can
[send a request header or an API key](https://claude.com/docs/connectors/custom/remote-mcp), so `AUTH_TOKEN` works:
send `Authorization: Bearer <token>` *(unverified)*. A **secret path** (`MCP_PATH=/mcp-<random>`) works too. Add
`https://claude.ai` to `ALLOWED_ORIGINS`. For real per-user auth put an OAuth proxy in front (see
[self-hosting](self-hosting.md)).

## ChatGPT (developer mode) *(unverified)*

Settings → Apps & Connectors → Advanced → *Developer mode*, then *Create* a connector with the server URL and "No
authentication" plus a secret `MCP_PATH`, or OAuth via a proxy. Add `https://chatgpt.com` to `ALLOWED_ORIGINS` if
requests carry that origin.

## xAI / Grok API *(unverified)*

Remote MCP tool in the Responses API:

```json
{ "type": "mcp", "server_url": "https://mcp.example.org/mcp", "server_label": "dutch-data", "authorization": "Bearer <token>" }
```

## Skills in other clients

The skills in `skills/` only refer to MCP tool names, so they work wherever the MCP server is connected.

| Client | Where skills go |
|---|---|
| Claude Code | installed with the plugin |
| claude.ai / Claude Desktop | Settings → Capabilities → Skills → upload each `<name>.zip` from the GitHub release |
| Codex | copy `skills/<name>/` (with its `agents/openai.yaml`: picker name and description) into `.agents/skills/` (project) or `~/.agents/skills/` (user) |
| Other Agent Skills clients | copy `skills/<name>/` into the client's skills folder (`.agents/skills/` is the shared convention) *(unverified)* |
| Gemini CLI | `~/.gemini/skills/<name>/` or `.gemini/skills/<name>/` *(unverified)* |
| Cursor | `.cursor/skills/<name>/` *(unverified)* |

Start with the `dutch-data` skill: it routes to the source skills.
