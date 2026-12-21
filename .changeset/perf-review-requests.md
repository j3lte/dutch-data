---
"@j3lte/dutch-data": patch
---

Fewer slow requests: CBS figures for all gemeenten are cached, title searches in `tk_search` and `tk_motions` are kept for 5 minutes, and a higher `limit` on a grouped `overheid_query` over a CSV, WFS or OGC source reuses the cached answer.
