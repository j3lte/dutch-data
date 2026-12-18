---
"@j3lte/dutch-data": minor
---

`cbs_query` and `cbs_population` rank regions on the change between two periods: `compareTo` (one period) gives one row per region with `waarde`, `vorige_waarde`, `verschil` and `verschil_pct`, sorted by `sortBy` (`verschil` or `verschil_pct`), so all gemeenten fit in one call.
- Age bands and age pyramids before 2015 count the 95+ class instead of leaving it out.
