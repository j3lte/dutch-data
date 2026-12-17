# Self-hosting the HTTP MCP server

Web clients (claude.ai, ChatGPT, the xAI API) only speak remote MCP. `dutch-data serve` is a stateless Streamable
HTTP MCP server: every request gets a fresh server instance, so it scales horizontally and needs no sticky
sessions. It serves the 2026-07-28 protocol revision and falls back to stateless serving for 2025-era clients.

Endpoints: `POST <MCP_PATH>` (default `/mcp`) and `GET /healthz` (no auth, returns `ok`).

## Docker

```sh
TOKEN=$(openssl rand -hex 32) && echo "AUTH_TOKEN: $TOKEN"   # your MCP clients need it
docker run -d --name dutch-data -p 127.0.0.1:3000:3000 \
  -e AUTH_TOKEN="$TOKEN" \
  -v dutch-data-cache:/data \
  ghcr.io/j3lte/dutch-data:latest
```

`-p 127.0.0.1:3000:3000` keeps the port on loopback for a reverse proxy in front: Docker bypasses host firewalls
(ufw) for published ports. Pin a release tag once you rely on it.

Images: `ghcr.io/j3lte/dutch-data:<version>`, `:<major>.<minor>`, `:latest` (linux/amd64, linux/arm64); `:<major>`
from 1.0 on.
The image (Bun on Alpine, ~140 MB) runs as the unprivileged `bun` user and keeps its cache in the `/data` volume.
It includes poppler's `pdftotext` for Tweede Kamer PDF text: out of process, so a large PDF never stalls other
clients. Outside Docker the server falls back to a built-in pdf.js reader (in process) when `pdftotext` is missing;
install poppler on a shared server.

### Compose

```sh
cd deploy
cp .env.example .env        # set AUTH_TOKEN, ALLOWED_ORIGINS
docker compose up -d
```

### Fly.io

`deploy/fly.toml` runs one machine in `ams` with auto-stop, a volume for the cache and the `/healthz` check:

```sh
cd deploy
fly launch --copy-config --no-deploy
fly volumes create dutch_data_cache --size 1
TOKEN=$(openssl rand -hex 32) && echo "AUTH_TOKEN: $TOKEN"   # Fly secrets can't be read back: keep it
fly secrets set AUTH_TOKEN="$TOKEN"
fly deploy
```

### Without Docker

```sh
HOST=0.0.0.0 PORT=3000 AUTH_TOKEN=… bunx --bun @j3lte/dutch-data serve   # or: npx -y @j3lte/dutch-data serve
```

## Reverse proxy and TLS

Put the server behind a TLS-terminating proxy (Caddy, nginx, Traefik, Cloudflare Tunnel). Requirements:

- Don't buffer responses on the MCP path: answers may stream as Server-Sent Events
  (nginx: `proxy_buffering off;`, plus `proxy_read_timeout 300s;` for slow upstream calls).
- Set `TRUST_PROXY=true` only when a proxy you control sets `X-Forwarded-For`; otherwise every client shares the
  proxy's rate-limit bucket. The client key is the entry your proxy appended, counted from the right: entries
  further left are whatever the client sent and are ignored. With more than one proxy in front of the server (e.g.
  Cloudflare, then nginx), set `TRUSTED_PROXY_HOPS` to their number (default `1`): the key is then the Nth entry
  from the right. Make sure every proxy appends to `X-Forwarded-For` rather than replacing it.

Caddy:

```
mcp.example.org {
  reverse_proxy 127.0.0.1:3000 {
    flush_interval -1
  }
}
```

## Authentication

| Option | When | How |
|---|---|---|
| Bearer token | Clients that can send headers (Claude Code, Cursor, Codex, xAI API, MCP Inspector) | `AUTH_TOKEN=…` (at least 16 characters: `openssl rand -hex 32`); clients send `Authorization: Bearer …` |
| Secret path | Clients that only take a URL (claude.ai custom connectors, ChatGPT developer mode) | `MCP_PATH=/mcp-<long random string>`; the path never appears in logs (logged as `<mcp>`) |
| OAuth | Real per-user auth | Put an OAuth proxy in front (e.g. oauth2-proxy, Cloudflare Access, Pomerium); the server itself has no OAuth |

Both mechanisms can be combined. Without either, anyone who can reach the port can use your instance: bind to
`127.0.0.1` (the default `HOST`) for local use. `serve` logs a warning at startup when `HOST` is not a loopback
address and no `AUTH_TOKEN` is set. `serve` refuses to start (exit code 2) when `AUTH_TOKEN` is shorter than 16
characters or still an unexpanded placeholder (`${…}`), rather than run with a weak token or without auth. The stdio
server (`mcp`) and CLI runs never use `AUTH_TOKEN` and ignore it.

The right token always passes. Failed bearer attempts (a wrong or missing token) are counted per client: past 10 per
minute, further failures get `429` with `Retry-After` instead of `401` until the bucket refills. A correct token is
never held back by that, so clients behind one proxy (without `TRUST_PROXY` they all share the proxy's address)
can't lock each other out. Guessing is kept impractical by the token's length, not by this throttle: use a long
random token.

## Origin check (not CORS)

`ALLOWED_ORIGINS` is the Origin check the MCP spec asks for against DNS rebinding: a request that **carries** an
`Origin` header is refused (403) unless the origin is listed (comma-separated, e.g.
`https://claude.ai,https://chatgpt.com`; `*` allows any). Requests without `Origin` (server-to-server clients such
as the claude.ai and ChatGPT connectors, Claude Code, the xAI API) pass.

The server sends no CORS headers and answers no CORS preflight, so listing an origin does not let JavaScript on that
origin call the server from a browser. A browser-based MCP client needs a proxy that adds CORS headers, or a
server-side connector.

## Rate limits

`RATE_LIMIT_PER_MIN` (default 60) is a token bucket per client IP, in memory per process. `0` disables it.
A request costs one token; a JSON-RPC batch (2025-03-26 clients) costs one per `tools/call` in it, and batches of
more than 20 messages are refused (`400`). Responses over the limit get `429` with `Retry-After`; a batch with more
tool calls than the whole per-minute limit can never pass and gets a JSON-RPC error (`400`, code `-32600`) instead. Upstream APIs have
their own limits; the server retries `429`/`5xx` with backoff and spaces Rechtspraak requests to stay under
10 req/s. When that spacing would queue a request for more than 30 s, the tool call fails at once with an upstream
error instead of waiting.

## Cache

One SQLite file per source in `CACHE_DIR` (`/data` in the image), WAL mode, bounded per source and pruned
automatically. Several instances may share a volume on one host (SQLite locking); don't share it over NFS.
Inspect or clear it inside the container:

```sh
docker exec dutch-data bun dutch-data.js cache stats
docker exec dutch-data bun dutch-data.js cache clear cbs
```

## Security notes

- All tools are read-only. Tools that fetch caller-supplied URLs (data.overheid.nl dataset endpoints) refuse
  non-public targets (loopback, private, link-local, metadata IPs) and re-check every redirect.
- The server holds no upstream API keys and sends no credentials upstream, so a public instance spends no paid or
  quota-limited key. APIs that need a personal key (KNMI, KVK, DNB) answer 401/403 and are not supported yet.
- The public-host check resolves DNS before the request and fetch resolves again, so a hostile DNS server could
  rebind in between. Keep the server on a network where internal services require their own auth.
- Logs (stderr) contain method, path, status, duration and tool name — never tokens or request bodies.

## Upgrades

```sh
docker compose pull && docker compose up -d     # within the pinned tag
```

The cache schema is created on first use; clearing it (`cache clear`) is always safe.
