---
"@j3lte/dutch-data": patch
---

A field with the rare name `__proto__` in data from a source is no longer left out of a result. In TOON, the object around it could also show as null. `overheid_query` treats a row that lacks a field named `constructor` or `__proto__` as empty there when it filters, sorts or adds up.
