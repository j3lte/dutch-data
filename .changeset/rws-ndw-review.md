---
"@j3lte/dutch-data": patch
---

rws and ndw use less memory and cache space, and fail less often.
- Water series are cached compactly (past 30 days; ending-now and forecast ranges 10 min); the rws catalog is a location list.
- Large NDW feeds are split in 4 MB items with no extra copy; `ndw_raw` caches 60 s.
- ArcGIS error bodies count as failures; FIS and VILD pages load two at a time; PDOK areas are memoised.
- Cache keys change (`series2:`, `catalog:v2`, `gdr2:`); old entries expire unused.
