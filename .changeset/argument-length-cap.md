---
"@j3lte/dutch-data": patch
---

Every tool now refuses an overlong string argument before it runs, in MCP (stdio and HTTP) and the CLI alike: at
most 2 000 characters (code points) per string, nested values and object keys included, with the usual invalid-input
error naming the argument and the limit (`query: too long: 2345 characters, at most 2000`). Arguments that take long
expressions get a higher limit, set from what the upstream APIs accept: `cbs_raw` `path`/`params` 8 000,
`politie_raw` `params` 6 000, `tk_raw` `filter`/`expand`/`apply`/`compute` and the `filter` of `tk_count` and
`tk_group_by` 4 000, `overheid_query` `where` 8 000, `overheid_get` `url` 8 000, `overheid_ckan` `params` 3 000.
The published input schemas are unchanged.
