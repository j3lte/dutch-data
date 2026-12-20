# Self-hosting the HTTP MCP server

Web clients (claude.ai, ChatGPT, the xAI API) only speak remote MCP. `dutch-data serve` is a Streamable HTTP MCP
server. Clients on the 2026-07-28 protocol revision are served without sessions. 2025-era clients (2025-11-25 back
to 2024-11-05) get a session (`Mcp-Session-Id`) that lives in the memory of the process that created it, at most
1 000 per process (at capacity a new session evicts the least recently used idle one; its client gets `404` and
starts over). Behind several replicas without sticky sessions those clients break: run one replica, or route on
`Mcp-Session-Id`.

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

Without auth, anyone who reaches the server can also open sessions until the limit and so evict other clients' idle
sessions; set `AUTH_TOKEN` (or a secret path) on any server others can reach.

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
automatically. Several instances may share a volume on one host (SQLite locking); don't share it over NFS. The
cache format is versioned: the first start of a release with a new format wipes the old files once and starts
empty. Bodies of 4 KB and up are stored compressed (zstd, or gzip on a runtime without it); zstd rows written by another
runtime read as a miss on a runtime without zstd (such as Bun 1.2.0), so they are refetched, never an error. Two versions with
different cache formats on one `CACHE_DIR` wipe each other's files while both run (each sees the other's format as
foreign), so give each version its own directory.

Size: each source's file has a budget (cbs, tk, rechtspraak 100 MB; politie 25 MB; rws, overheid, ndw, wetten 50 MB:
525 MB of stored bodies in all), and `CACHE_MAX_MB=N` (a positive whole number) sets every source to N MB instead.
`dutch-data cache stats` and the `cache` block of `dutch_data_sources` show each source's `maxMb`. Worst case on disk,
the wetten index included (see below): about 0.95 GB by default, or 8 × N MB plus about 415 MB with `CACHE_MAX_MB=N`.
CBS and Politie figures stay cached 30 days (their keys hold the table's `Modified` stamp, so a corrected table gets a
new key within a day for CBS (catalog re-read every 24 h) and within 12 hours for Politie); rulings and Kamer publications fall back longer during an upstream outage, with a stale note.
The raw GET tools cache briefly: `cbs_raw`, `politie_raw` and `rechtspraak_raw` 1 h, `tk_raw` 15 min.

The `wetten` source also keeps a local search index of Dutch legislation in `<CACHE_DIR>/wetten-index.db` (tens of MB
of metadata (about 15 MB), plus up to 200 MB of downloaded law text, `WETTEN_TEXT_MAX_MB`, roughly double (about
400 MB) on disk with full-text search; it is not configurable and holds law texts without a time limit, and 29 large
laws (BW, Sv, Sr, Awb, Wet IB 2001 and more) take 19 MB). The server builds it in the background after the first call that needs it: about 23 sequential requests to
`zoekservice.overheid.nl` (~70 MB), then a daily catch-up and a full rebuild at least every 30 days and at each
1 January and 1 July. A one-shot CLI call may run a catch-up inline, bounded to 5 s (a few requests); the full build
always runs in the background (a detached `dutch-data wetten index --quiet` process). A failed build or catch-up is
tried again after an hour at the earliest. While it builds,
`wetten_search` answers live (title words, unranked) and says so. Mount a volume on `CACHE_DIR` (the image's `/data`)
to keep the index across restarts and image updates; without one, every new container builds it again. Set
`WETTEN_INDEX=off` to never build it: the wetten tools then answer live only. `cache clear wetten` removes the index
too.

When an upstream API is down, a tool answers from the newest stored copy if it is recent enough (1 hour for live
data and anything about people, 24 hours for searches and listings, 30 days for statistics, documents and
metadata), with a second text block naming the source, when the data was fetched, how old it is and why the live
call failed. Per source, 5 failed calls within 60 s stop calls to that source for 30 s (stale data or a fast
error instead of a timeout), then one call tests it again. A tool call ends after 60 s (180 s for tools that
query CBS or Politie observation tables, and the data.overheid.nl CSV/Socrata tools).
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
- DNS rebinding: the request connects only to an address that passed the public-host check. On Node the check runs
  again in the connection's own DNS lookup; on Bun the host is resolved once and the request goes to that checked
  address (with the original `Host` header, SNI and certificate check). Behind a proxy (`NODE_USE_ENV_PROXY=1`
  with `HTTP(S)_PROXY`), only direct `NO_PROXY` connections are pinned: the proxy resolves the rest, so only the
  check before the request guards them. Still keep the server on a network where
  internal services require their own auth: the guard is one layer, egress filtering is the other.
- Logs (stderr) contain method, path, status, duration and tool name — never tokens or request bodies.

## Upgrades

```sh
docker compose pull && docker compose up -d     # within the pinned tag
```

The cache schema is created on first use, and recreated when a release changes its format; clearing it
(`cache clear`) is always safe. On `SIGTERM` (`docker stop`) the server stops at once: calls in flight are
interrupted, not drained.
