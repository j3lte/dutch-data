---
"@j3lte/dutch-data": minor
---

The MCP server works better for clients without skills:
- Guessed parameter names are accepted (`id` for `table`, `road` for `wegnummer`) and unknown ones refused with a hint.
- Server instructions say what each source covers; `overheid_query` and `politie_crimes` describe their output columns, with an RDW example.
- `politie` accepts compound categories (`woninginbraak`); `rws_water_series` takes one day as `van` = `tot`.
