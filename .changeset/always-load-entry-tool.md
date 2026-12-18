---
"@j3lte/dutch-data": patch
---

Claude Code keeps `dutch_data_sources` loaded when it defers MCP tools behind tool search. The server instructions
now say how to read a result: `isError` is a failure to act on, zero results without an error is a real empty
answer, and a `fout` field marks the one part that failed.
