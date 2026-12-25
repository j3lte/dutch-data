---
"@j3lte/dutch-data": patch
---

`overheid_route` and `overheid_search_datasets` now offer the nationwide PDOK OGC APIs (`pdok`). Catalog links to
retired services (geodata.nationaalgeoregister.nl, drone no-fly zones) are no longer offered: `overheid_dataset` and
`overheid_query` use the PDOK API with the same title, or say the service is gone (#177).
