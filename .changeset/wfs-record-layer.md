---
"@j3lte/dutch-data": patch
---

`overheid_query` uses the WFS layer that a dataset record names, so most RIVM, Rijkswaterstaat and provincial maps work
without `layer`; when a record names several, only those are listed. A `layer` that fits several layers is an error, no
longer the first match. Noise action plans on haleconnect.com can be read, and so can the first 1,000 rows of RIVM maps
that gave HTTP 400. The `rivm` skill points to RIVM's environment maps.
