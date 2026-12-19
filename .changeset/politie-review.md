---
"@j3lte/dutch-data": patch
---

Politie tools make fewer requests and cache more.
- Listed buurt/wijk codes are looked up in batches (50 codes: 2 requests, not 50); very long region lists are split.
- Summed cells are cached, so big ranking/geojson queries are cached; cached data follows each table's publication.
- A nationwide buurt query over several months above 100 000 estimated rows is refused with a hint (use `within`).
- Queries over 10 000 rows go straight to the bulk feed. `politie_raw` is not cached.
