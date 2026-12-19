---
"@j3lte/dutch-data": patch
---

Faster, more accurate rechtspraak and wetten lookups.
- Rechtspraak: searches reuse cached pages across limits and offsets; cached rulings take half the space; counts for past years are cached 24 h.
- Wetten: an artikel's "nog niet in werking" status follows the date, not the first read; `wetten_text` for one artikel reads only that artikel; searching inside one law is faster; the daily index catch-up skips unchanged records.
