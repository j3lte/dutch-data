---
"@j3lte/dutch-data": minor
---

`cbs_query` divides a count by the population: `perInhabitant` adds `inwoners` and `per1000` per row (1 January of the row's year, nearest year as fallback), `top` or `sortBy: "per1000"` ranks on the rate, `minInhabitants` keeps tiny gemeenten out, and with `compareTo` the rates are compared. %, averages and per-something measures are refused.
