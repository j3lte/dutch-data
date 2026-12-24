# Security

## Reporting a vulnerability

Report it privately through [GitHub's private vulnerability reporting](https://github.com/j3lte/dutch-data/security/advisories/new).
Do not open a public issue. Include the version (`dutch-data --version`), how you run it (plugin, stdio, HTTP server,
Docker) and the smallest request that shows the problem.

This is a one-maintainer project: reports get a best-effort reply, usually within a week. There is no bug bounty.

## Supported versions

Only the latest release gets fixes. Update before you report.

## In scope

- Bypassing the SSRF guard (`src/core/http/public-url.ts`): a tool that fetches a caller-supplied URL reaching a private,
  loopback, link-local or otherwise non-public address, DNS rebinding included. The connection is pinned to the
  checked addresses: on Node through a connect-time lookup that re-checks them, on Bun by connecting to the checked
  address with the original `Host`, SNI and certificate check.
- Bypassing bearer-token auth, the `Origin` allow-list or the rate limit of the HTTP server.
- A download link (`/download/<code>`, `src/app/http/downloads.ts`) that reaches anything but the document it was made
  for, works after it expired, or shows its code in our logs.
- A tool input that makes the server use unbounded memory, CPU or upstream requests.
- Reading or writing files outside `CACHE_DIR`, or touching a cache file the server did not create.
- Leaking tokens, keys or request bodies into logs or tool output.

## Out of scope

- Vulnerabilities in the upstream APIs themselves: report them to the provider.
- Known residual limits of the SSRF guard:
  - Node: the guard relies on Node's internal undici `Agent` (found through the global dispatcher, not a public API).
    A runtime that exposes that class but whose fetch ignores the `dispatcher` option would be guarded by the check
    before the request only, which a rebinding DNS server can race.
  - Node with `NODE_USE_ENV_PROXY=1`: a request that goes through the HTTP(S) proxy is resolved by the proxy. Only the
    check before it guards that one (direct `NO_PROXY` connections stay pinned).
  - Bun: only the first checked address (IPv4 first) is tried.
  - Bun 1.2.x: it sends the request to the checked public address before it rejects a certificate for the wrong name.
    The request headers reach that public server. No SSRF impact (the address was checked).
  - See [`docs/self-hosting.md`](./docs/self-hosting.md). A public instance still needs egress filtering in front of
    it.
- An HTTP server exposed without `AUTH_TOKEN`, or with `RAW_TOOLS` on, against the advice in the self-hosting guide.
