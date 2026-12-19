---
"@j3lte/dutch-data": patch
---

rws and ndw use less memory and cache space, and fail less often.
- Water series are cached compactly: past periods 30 days, periods ending now and forecasts 10 minutes.
- Large NDW feeds are split in 4 MB items; `ndw_raw` caches 60 s.
- ArcGIS error bodies count as failures; FIS and VILD pages load two at a time.
- `rws_water_series` tells look-alike series apart by parameter, unit or device.
