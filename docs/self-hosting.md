# Self-hosting the HTTP MCP server

Web clients (claude.ai, ChatGPT, the xAI API) only speak remote MCP. `dutch-data serve` is a Streamable HTTP MCP
server.

Endpoints:

- `POST <MCP_PATH>` (default `/mcp`)
- `GET /healthz` (no auth, returns `ok`)
- `GET /download/<code>` (only with `PUBLIC_URL`; see [Download links](#download-links))

Every request to the MCP path passes these checks in order. The first one that fails answers:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/http-request-dark.svg">
    <img src="assets/http-request-light.svg" alt="A request passes the TLS proxy, then the path, Origin, token, rate limit and body checks in that order; each failed check answers with its own status code before the request reaches the MCP tools" width="100%">
  </picture>
</p>

## Sessions

Whether a client gets a session depends on its protocol revision.

| Protocol revision | Sessions | Behind several replicas |
|---|---|---|
| 2026-07-28 | None | Nothing to do |
| 2025-11-25 back to 2024-11-05 | `Mcp-Session-Id`, held in the memory of the process that created it | Run one replica, or route on `Mcp-Session-Id` (sticky sessions) |

- At most 1 000 sessions per process.
- At capacity, a new session evicts the least recently used idle one. Its client gets `404` and starts over.
- Without sticky sessions, 2025-era clients break behind several replicas.
- Without `AUTH_TOKEN`, anyone who reaches the server can evict other clients' idle sessions
  (see [Authentication](#authentication)).

## Docker

```sh
TOKEN=$(openssl rand -hex 32) && echo "AUTH_TOKEN: $TOKEN"   # your MCP clients need it
docker run -d --name dutch-data -p 127.0.0.1:3000:3000 \
  -e AUTH_TOKEN="$TOKEN" \
  -v dutch-data-cache:/data \
  ghcr.io/j3lte/dutch-data:latest
```

`-p 127.0.0.1:3000:3000` keeps the port on loopback for a reverse proxy in front. Docker bypasses host firewalls
(ufw) for published ports. Pin a release tag once you rely on it.

Images:

- Tags: `ghcr.io/j3lte/dutch-data:<version>`, `:<major>.<minor>`, `:latest` (linux/amd64, linux/arm64). `:<major>`
  from 1.0 on.
- Bun on Alpine, ~140 MB, runs as the unprivileged `bun` user.
- The cache lives in the `/data` volume.
- It includes poppler's `pdftotext` for Tweede Kamer PDF text. It runs out of process, so a large PDF never stalls
  other clients.
- Outside Docker the server falls back to a built-in pdf.js reader (in process) when `pdftotext` is missing. Install
  poppler on a shared server.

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
fly volumes create dutch_data_cache --size 2
TOKEN=$(openssl rand -hex 32) && echo "AUTH_TOKEN: $TOKEN"   # Fly secrets can't be read back: keep it
fly secrets set AUTH_TOKEN="$TOKEN"
fly deploy
```

- **Volume:** 2 GB, because a full [cache](cache.md#size-budgets) with the wetten index takes about 1.4 GB. On a full
  disk new answers are no longer cached.
- **Memory:** 512 MB. The server alone reaches about 300 MB after a few thousand requests, before any upstream data.

### Without Docker

```sh
HOST=0.0.0.0 PORT=3000 AUTH_TOKEN=… bunx --bun @j3lte/dutch-data serve   # or: npx -y @j3lte/dutch-data serve
```

## Reverse proxy and TLS

Put the server behind a TLS-terminating proxy (Caddy, nginx, Traefik, Cloudflare Tunnel). Requirements:

- **Buffering:** don't buffer responses on the MCP path: answers may stream as Server-Sent Events. In nginx use
  `proxy_buffering off;`, plus `proxy_read_timeout 300s;` for slow upstream calls.
- **HTTP/1.1:** let the proxy speak HTTP/1.1 to the server. nginx before 1.29.7 uses 1.0 unless you set
  `proxy_http_version 1.1;`.
- **`TRUST_PROXY`:** set `TRUST_PROXY=true` only when a proxy you control sets `X-Forwarded-For`. Otherwise every
  client shares the proxy's rate-limit bucket.
- **Client key:** it is the entry your proxy appended, counted from the right. Entries further left are whatever the
  client sent and are ignored.
- **Several proxies:** with more than one proxy in front (e.g. Cloudflare, then nginx), set `TRUSTED_PROXY_HOPS` to
  their number (default `1`). The key is then the Nth entry from the right.
- **Appending:** make sure every proxy appends to `X-Forwarded-For` rather than replacing it.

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
| Bearer token | Clients that can send headers (Claude Code, Cursor, Codex, claude.ai custom connectors, xAI API, MCP Inspector) | `AUTH_TOKEN=…` (at least 16 characters: `openssl rand -hex 32`); clients send `Authorization: Bearer …` |
| Secret path | Clients that only take a URL (ChatGPT developer mode) | `MCP_PATH=/mcp-<long random string>`; the path never appears in logs (logged as `<mcp>`) |
| OAuth | Real per-user auth | Put an OAuth proxy in front (e.g. oauth2-proxy, Cloudflare Access, Pomerium); the server itself has no OAuth |

Both mechanisms can be combined. The stdio server (`mcp`) and CLI runs never use `AUTH_TOKEN` and ignore it.

- **Without auth:** anyone who can reach the port can use your instance. Bind to `127.0.0.1` (the default `HOST`) for
  local use. `serve` logs a warning at startup when `HOST` is not a loopback address and no `AUTH_TOKEN` is set.
- **Sessions:** without auth, anyone who reaches the server can also open sessions until the limit and so evict other
  clients' idle sessions. Set `AUTH_TOKEN` (or a secret path) on any server others can reach.
- **Weak or placeholder token:** `serve` refuses to start (exit code 2) when `AUTH_TOKEN` is shorter than 16
  characters or still an unexpanded placeholder (`${…}`), rather than run with a weak token or without auth.
- **Failed attempts:** a wrong or missing bearer token is counted per client. Past 10 per minute, further failures get
  `429` with `Retry-After` instead of `401` until the bucket refills.
- **Right token:** it always passes. Clients behind one proxy (without `TRUST_PROXY` they all share the proxy's
  address) can't lock each other out.
- **Guessing:** the token's length keeps it impractical, not the throttle. Use a long random token.

## Upstream API keys

Only the sources `dso` (Omgevingswet) and `kadaster` (BAG history) need API keys; all other sources work without one
([the keys](../README.md#api-keys)). Set them in the server's environment, for example in `deploy/.env`.

- **Everybody who can reach the server uses your keys.** Many key terms are personal: a key may only be used by the
  person or body it was issued to. Read the terms, and set `AUTH_TOKEN` (or OAuth) on a server with a key.
- The published terms of the Kadaster do not say whether one key for the BAG API may serve several users of a server. Its
  limit of 50,000 requests a day counts for the key, so for all your users together.
- Without a key, the tools that need it are hidden. `dutch_data_sources` tells users that only the server's owner can
  set it.
- Key values are not logged. An API that repeats a key has it replaced by `***` in error messages and in bodies read
  as text or JSON, so also in answers and the cache. A reply that repeats the key in another encoding is not caught,
  nor is a value under 8 characters.
- When a proxy between the server and the API adds the key, set `KEYS_FROM_PROXY=<NAME>`. The server then offers the
  tools without seeing the key.

## Download links

Some documents are larger than a tool answer can hold. When the source needs an API key, its own URL is no use to your
users: they don't have the key. With `PUBLIC_URL` set, a tool that supports it answers with a temporary link instead:

```
https://mcp.example.org/dutch-data/download/<code>
```

The server fetches the document with its own key and streams it to whoever opens the link. The link and the answer do
not hold the key. Only `serve` makes these links.

Two tools offer them:

- `dso_text`, for a long document of the Omgevingswet. With stdio or the CLI it gives no link: read the document in
  parts.
- `cbs_query` with `asFile`, for rows of a CBS table that the user wants as a file, of at most 500 000 values and 12 MB. The server
  writes the table to a CSV file and sends that file to whoever opens the link: see
  [CSV files of tables](#csv-files-of-tables). With stdio or the CLI there is no link: send the output of the CLI to
  a file.

**Turn it on:** set `PUBLIC_URL` to the address your users reach the server at, with the path prefix if your proxy
strips one (`https://mcp.example.org/dutch-data`). Leave `MCP_PATH` out: every link shows this address, so a secret path
would leak. It must be `https` (`http` only for localhost). Unset (the default)
there are no links: a tool then says that the whole document is not available here, and how to read it in parts.

**What to know before you do:**

- **The code is the credential.** Whoever has the link can open it, without your bearer token. The code is 32 random
  bytes; it expires after 15 minutes. A wrong, expired or used-up code gets the same `404`.
- **What a link can reach:** only the one document or table that a tool offered. The route takes no URL, host or path from the
  visitor, and answers `GET` and `HEAD` only.
- **Limits:** 5 downloads per link, 64 MiB per document, 20 requests per client and minute, 8 downloads at once (3 per
  client), 5 minutes per download, 1 000 links at a time (a new one replaces the oldest). A link preview in a chat app can use one of the 5. Behind a proxy, set
  [`TRUST_PROXY`](#reverse-proxy-and-tls): without it all clients count as one.
- **Memory:** documents are streamed, not held. Eight slow downloads of 60 MiB at once took about 90 MB extra here.
- **Cost:** every download of a document is a new request to the source, with your key and within the source's own rate
  limit. Check that the terms of your key allow passing documents on. A download of a table asks the source nothing.
- **Several replicas, restarts:** links live in the memory of the process that made them. Run one replica, or route
  a client to the same one (sticky sessions). A restart ends all links, and so does a host that stops an idle server
  (`auto_stop_machines` on Fly.io), also before the 15 minutes are over.
- **A key in the document:** when the source repeats your key in its answer, the server overwrites it with `*`. It does
  not find a key inside a compressed document (zip, some PDFs) or in another encoding (base64).
- **A download that breaks off** shows as failed, not as a shorter document. Ask the tool for a new link once the
  five downloads are used.
- **Who can open it:** a person, in a browser. Don't count on the assistant itself: Claude's API, for one, does not let
  its web fetch open a URL that came only from its MCP connector.

### CSV files of tables

`cbs_query` with `asFile` keeps its file on disk until the fifth download, for at most 15 minutes. A download that
starts just before the 15 minutes are over can keep the file up to 5 minutes longer.

- **Where:** in the system's temporary folder, `/tmp` in the Docker image. Set `TMPDIR` to use another folder. Nothing
  is written in `CACHE_DIR`.
- **A file has no name.** The server removes the name as soon as the file is open, so `ls` does not show it and no
  other program can open it by a path; `df` does count its space. The system frees that space when the server closes
  the file, and also when the server crashes or is killed. A crash while a file is being made can leave a folder
  `dutch-data-…` that is empty or holds one empty file.
- **How much:** at most 500 000 values and 12 MB per file, 128 MB and 32 files in all. The server makes no file when
  less than 256 MB would stay free on that disk. A row of one measure takes about 40 bytes, so a file of one measure
  reaches 12 MB before it reaches 500 000 values; a file of two measures does not. A call may read up to 1 000 000 values
  for its file, because combinations without a value are read and left out. A table that by its code lists would become
  more than twice 12 MB is refused before reading, also when most of it is empty.
- **How long:** 500 000 values take about half a minute, and up to a minute and a half for an old (v3) table of one
  measure or a table that is mostly empty. One file is made at a time, and a call waits at most a minute for another
  file; then it is told that the server is busy.
- **Places:** one file is made at a time and three calls can wait for it. One client has at most 2 of these 4 places;
  its next call is told that the server is busy.
- **Who loses a link when there is no room:** the client that holds the largest share of the files, counted by number or
  by size. Its oldest link goes first, so a client that makes many files loses its own. A file that is being downloaded
  keeps its link. When removing links would not make enough room, no link goes and `asFile` asks to try again later.
- **One address counts as one client:** clients are told apart as for the rate limit. Everybody behind a proxy without
  [`TRUST_PROXY`](#reverse-proxy-and-tls), or behind one hosted assistant, shares the 2 places and one share.
- **Every export asks CBS again** for the rows of the table, also an export that is refused half-way because the file
  becomes too large. Before the rows it asks CBS for the change date of the table, and after more than one request for
  rows it asks the date once more. When the date differs, there is no file.
- **It must be a local disk.** When the temporary folder cannot hold a file without a name (some network folders), is
  full or is read-only, `asFile` answers with an error and everything else goes on. A container with a read-only file
  system needs a writable `/tmp`.
- **A temporary folder in memory** (`tmpfs`) keeps the files in the server's memory. The server then holds at most
  32 MB of them, so two slow downloads of large files can keep new files from being made for some minutes. To keep them
  out of memory, mount a folder of a local disk on `/tmp`, or set `TMPDIR` to one.
- **Bun sends no `Content-Length`** with the download of a file. A client then sees a cut file only over HTTP/1.1, so the
  proxy must speak that to the server: see [Reverse proxy and TLS](#reverse-proxy-and-tls).

### Let only this path through without a token

If your proxy checks the bearer token itself, it must let the download path pass: by the exact pattern, and only for
`GET` and `HEAD`. Everything else keeps its check. Caddy, for a server under `/dutch-data`:

```
{
  log {
    # Caddy's own error lines carry the request path too
    format filter {
      wrap json
      request>uri regexp /download/[A-Za-z0-9_-]+ /download/REDACTED
      request>headers>Referer delete
    }
  }
}

mcp.example.org {
  log {
    format filter {
      wrap json
      request>uri regexp /download/[A-Za-z0-9_-]+ /download/REDACTED
      request>headers>Referer delete
    }
  }

  # download links: no bearer token, the random code is the credential
  @download {
    method GET HEAD
    path_regexp ^/dutch-data/download/[A-Za-z0-9_-]{43}$
  }
  handle @download {
    uri strip_prefix /dutch-data
    reverse_proxy 127.0.0.1:3000 {
      header_up -Authorization
      flush_interval -1
    }
  }

  # everything else needs the token
  handle_path /dutch-data/* {
    @denied not header Authorization "Bearer {$DUTCH_DATA_TOKEN}"
    respond @denied "Unauthorized" 401
    reverse_proxy 127.0.0.1:3000 {
      flush_interval -1
    }
  }

  handle {
    respond "Not found" 404
  }
}
```

If the server checks the token (`AUTH_TOKEN`) and the proxy does not, no exception is needed.

### Keep the code out of the logs

The server logs these requests as `/download/<code>`, never with the code. **Your proxy logs the full path**, and so
does anything in front of it (a CDN, a tunnel, a load balancer). For 15 minutes such a log line is a working link.

- **Caddy:** the `format filter` blocks above. Don't leave Caddy's `debug` option on: its extra lines carry the path in
  other fields.
- **nginx:** switch the access log off for the path. The second `location` catches a mistyped link, which nginx would
  else log with the code in it:

  ```nginx
  location ~ "^/dutch-data/download/[A-Za-z0-9_-]{43}$" {
    limit_except GET { deny all; }   # also allows HEAD
    access_log off;
    error_log /dev/null crit;        # error lines quote the request
    rewrite ^/dutch-data(/.*)$ $1 break;
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;          # over 1.0 a cut document can look complete; the server refuses some
    proxy_set_header Authorization "";
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_buffering off;
  }
  location ~ "/download/" {
    access_log off;
    error_log /dev/null crit;
    return 404;
  }
  ```
- **A CDN or tunnel:** check its request logs and who can read them.
- **`Referer`:** the server tells browsers not to send the link on as `Referer` (`Referrer-Policy: no-referrer`).

## Origin check (not CORS)

`ALLOWED_ORIGINS` is the Origin check the MCP spec asks for against DNS rebinding.

- A request that **carries** an `Origin` header is refused (403) unless the origin is listed.
- List origins comma-separated, e.g. `https://claude.ai,https://chatgpt.com`. `*` allows any.
- Requests without `Origin` pass: server-to-server clients such as the claude.ai and ChatGPT connectors, Claude Code
  and the xAI API.

This is not CORS:

- The server sends no CORS headers and answers no CORS preflight.
- Listing an origin does not let JavaScript on that origin call the server from a browser.
- A browser-based MCP client needs a proxy that adds CORS headers, or a server-side connector.

## Rate limits

`RATE_LIMIT_PER_MIN` (default 60) is a token bucket per client IP, in memory per process. `0` disables it.

- **Cost:** a request costs one token. A JSON-RPC batch (2025-03-26 clients) costs one per `tools/call` in it.
- **Over the limit:** the response is `429` with `Retry-After`.
- **Batches:** batches of more than 20 messages are refused (`400`). A batch with more tool calls than the whole
  per-minute limit can never pass and gets a JSON-RPC error (`400`, code `-32600`) instead.

Upstream APIs have their own limits:

- The server retries `429`/`5xx` with backoff.
- It spaces Rechtspraak requests to stay under 10 req/s.
- When that spacing would queue a request for more than 30 s, the tool call fails at once with an upstream error
  instead of waiting.

## Cache

The cache explanation (budgets, lifetimes, stale fallback, wetten index) is in [cache.md](cache.md). On a server:

- **Location:** `CACHE_DIR` is `/data` in the image: mount a volume there.
- **Sharing:** several instances may share a volume on one host (SQLite locking). Don't share it over NFS.
- **Wetten index:** a volume on `CACHE_DIR` keeps it across restarts and image updates. Without one, every new
  container builds it again.
- **Format versions:** a release with a new cache format wipes the old files once and starts empty. Two versions
  with different formats on one `CACHE_DIR` wipe each other's files while both run, so give each its own directory.
- **Runtimes:** zstd rows written by another runtime read as a miss on a runtime without zstd (such as Bun 1.2.0).
  They are refetched, never an error.

Inspect or clear the cache inside the container:

```sh
docker exec dutch-data bun dutch-data.js cache stats
docker exec dutch-data bun dutch-data.js cache clear cbs
```

## Security notes

- All tools are read-only. Tools that fetch caller-supplied URLs (data.overheid.nl dataset endpoints) refuse
  non-public targets (loopback, private, link-local, metadata IPs) and re-check every redirect.
- Without [upstream API keys](#upstream-api-keys) the server sends no credentials upstream. With one, every user of
  the instance spends its quota. APIs that need a key (KNMI Data Platform, KVK, DNB) are not supported yet.
- DNS rebinding: the request connects only to an address that passed the public-host check.
  - On Node the check runs again in the connection's own DNS lookup.
  - On Bun the host is resolved once and the request goes to that checked address (with the original `Host` header,
    SNI and certificate check).
  - Behind a proxy (`NODE_USE_ENV_PROXY=1` with `HTTP(S)_PROXY`), only direct `NO_PROXY` connections are pinned. The
    proxy resolves the rest, so only the check before the request guards them.
  - Still keep the server on a network where internal services require their own auth: the guard is one layer,
    egress filtering is the other.
- Logs (stderr) contain method, path, status, duration and tool name — never tokens, request bodies or
  the code of a download link. Your proxy does log that code: see
  [Keep the code out of the logs](#keep-the-code-out-of-the-logs).

## Upgrades

```sh
docker compose pull && docker compose up -d     # within the pinned tag
```

- The cache schema is created on first use, and recreated when a release changes its format.
- Clearing the cache (`cache clear`) is always safe.
- On `SIGTERM` (`docker stop`) the server stops at once: calls and downloads in flight are interrupted, not drained.
  A client that stopped reading its answer can hold that up; the process then ends after 5 s.
