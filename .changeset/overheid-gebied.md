---
"@j3lte/dutch-data": minor
---

`overheid_query` takes `gebied`: an area name (gemeente, woonplaats, wijk, buurt or provincie, e.g. "Utrecht",
"provincie Gelderland", "Lombok Utrecht") limits OGC API, ArcGIS and WFS results to rows inside that area's exact
boundary, looked up in the PDOK Locatieserver. The answer names the area used. WFS now keeps a `bbox` next to a
`filter` instead of dropping it, and a WFS `bbox` without a filter matches again (it was sent longitude first,
which the EPSG:4326 URN reads as latitude: PDOK matched nothing).
