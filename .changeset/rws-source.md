---
"@j3lte/dutch-data": minor
---

New source `rws` (Rijkswaterstaat), with the `rws` skill:

- `rws_water_now`: latest water level, discharge, temperature, waves or wind at up to 10 measuring locations
  (WaterWebservices DD-API 2.0), by place name or code.
- `rws_water_series`: a measured series, forecast (`verwachting`) or tide (`astronomisch`) for up to 93 days, raw
  or in hourly/daily min/mean/max buckets.
- `rws_locations`: find location codes and what they measure.
- `rws_accident_count`: exact counts of registered road accidents (BRON) for 2022-2024, by gemeente, provincie,
  outcome, kind, built-up area or road authority, optionally grouped.
- `rws_accidents`: the accidents themselves, with outcome, circumstances and place.
- `rws_raw`: other DD-API services.

Older accident years (2003-2021) and 2025 are yearly downloads; the skill explains them.
