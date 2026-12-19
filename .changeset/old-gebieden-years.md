---
"@j3lte/dutch-data": patch
---

`cbs_region` with `year` and `cbs_query` with `aggregateTo` now work back to 1996 (was 2013). `aggregateTo` skips years without the asked region type with a note (refused only when no year has it), and compareTo/trend keep regions that exist in only one period, named in a note.
