---
"@j3lte/dutch-data": patch
---

CBS tools are faster, make fewer requests and no longer fail on long code lists.
- Long code lists no longer fail with HTTP 414; selecting many codes is fast.
- Metadata from a failed part is never cached.
- `cbs_query` observation pages are cached for 6 h.
- The aggregate request count is now honest.
- A table republished the same day is picked up at once.
