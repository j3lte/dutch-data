---
"@j3lte/dutch-data": patch
---

A cut `cbs_raw` or `politie_raw` result now says how to go on (`$skip` or a narrower `$filter`), and `cbs_raw` gives `totaal` on filtered v4 queries from the same request. `overheid_query` notes on the 250 KB cut name the total when known, and its GeoJSON form has `getoond`.
