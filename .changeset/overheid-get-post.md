---
"@j3lte/dutch-data": minor
---

`overheid_get` takes `body`: the URL is then POSTed, for query APIs that take their parameters in the body
(Rijkswaterstaat's WaterWebservices). The CLI takes `--full` on raw tools to get the whole reply instead of the
capped one, meant for writing to a file.
