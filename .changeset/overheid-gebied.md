---
"@j3lte/dutch-data": minor
---

`overheid_query` takes `gebied`: a gemeente, woonplaats, wijk, buurt or provincie name limits OGC API, ArcGIS and WFS
results to that area's exact boundary. Fixed: a WFS `bbox` without a filter matched nothing, and a `bbox` next to a
`filter` was dropped.
