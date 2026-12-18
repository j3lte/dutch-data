---
"@j3lte/dutch-data": patch
---

Every tool refuses a string argument over 2 000 characters before it runs, with an error naming the argument and the
limit. Arguments that take long expressions (the raw tools, `overheid_query` `where`, `tk_count` and `tk_group_by`
`filter`) allow 3 000 to 8 000.
