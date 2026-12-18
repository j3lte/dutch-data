---
"@j3lte/dutch-data": patch
---

Claude Code keeps `dutch_data_sources` loaded when it defers MCP tools behind tool search (`_meta`
`"anthropic/alwaysLoad": true` on that one tool), so the entry tool is there without a search step. The server
instructions now also say how to read a result: `isError: true` is a failure whose message says what to change, zero
results without an error are a real empty answer, and a `fout` field marks the one part that failed (a bijlage, a
video, an unknown ECLI) while the rest of the result is valid.
