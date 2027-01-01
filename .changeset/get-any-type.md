---
"@j3lte/dutch-data": patch
---

`overheid_get` now also reads text and CSV from servers that refused it with HTTP 406 because they have no JSON at that address.
