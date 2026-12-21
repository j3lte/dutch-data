---
"@j3lte/dutch-data": patch
---

`overheid_query` points vehicles, kentekens, APK, recalls, fleet counts and parking to the `rdw_*` tools first: the tool description says so, and a query on one of the RDW datasets those tools read (by 4x4 id, opendata.rdw.nl endpoint or catalog name) now carries a note naming the matching `rdw_*` tool. The query itself is unchanged.
