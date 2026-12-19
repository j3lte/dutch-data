---
"@j3lte/dutch-data": patch
---

The response cache is several times smaller and faster to prune: bodies of 4 KB and up are stored compressed (zstd, or gzip on a runtime without it) and text values without JSON quoting.
- A value failing a route's `valid` is no longer stored, and eviction drops the rows of least remaining value first.
- The cache format changes: the first start wipes the old cache files once. Two versions on one `CACHE_DIR` wipe each other's files, so use separate directories.
