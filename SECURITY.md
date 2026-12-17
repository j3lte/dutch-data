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
  loopback, link-local or otherwise non-public address.
- Bypassing bearer-token auth, the `Origin` allow-list or the rate limit of the HTTP server.
- A tool input that makes the server use unbounded memory, CPU or upstream requests.
- Reading or writing files outside `CACHE_DIR`, or touching a cache file the server did not create.
- Leaking tokens, keys or request bodies into logs or tool output.

## Out of scope

- Vulnerabilities in the upstream APIs themselves: report them to the provider.
- DNS rebinding against the SSRF guard: a known limit, documented in
  [`docs/self-hosting.md`](./docs/self-hosting.md). A public instance needs egress filtering in front of it.
- An HTTP server exposed without `AUTH_TOKEN`, or with `RAW_TOOLS` on, against the advice in the self-hosting guide.
