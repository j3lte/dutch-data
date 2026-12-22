---
"@j3lte/dutch-data": patch
---

data.overheid.nl: `overheid_query` counts and sums right on more servers.

- `gebied` with `count` counts what lies inside the boundary, not the rectangle around it
- Repeated pages are not counted twice; a partial count says so
- CSV files: Dutch number notation, dates and character sets are read correctly; an unknown field is refused
