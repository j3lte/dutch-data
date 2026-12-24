---
"@j3lte/dutch-data": minor
---

Self-hosted server: with the new `PUBLIC_URL`, a tool can answer with a temporary download link for a document that is too large for an answer. The server fetches it with its own API key. A link works for 15 minutes and 5 downloads, without your bearer token. Off by default; no tool makes links yet. Also new: on `SIGTERM` the server ends within 5 seconds, even when a client stopped reading.
