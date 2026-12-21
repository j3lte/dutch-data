---
"@j3lte/dutch-data": patch
---

Fewer requests: `knmi_summary` asks for all stations at once and skips decades before a station existed; a higher `top` or `limit` in `rdw_fleet_count`, `overheid_query` groups and `pdok_features` reuses the cached answer; CBS figures for all gemeenten are cached; `tk_search` and `tk_motions` title searches are kept for 5 minutes. `raad_search` and `rijksfin_budget` answer sooner on a first call.
