---
"@j3lte/dutch-data": patch
---

Two processes opening a new cache file at the same moment no longer trip over each other. The one that judged the
file could see the other's half-finished setup and either refuse the file ("not a dutch-data cache file") or reset
it, deleting the other's live file (which then failed with "disk I/O error"). The stamp, version and tables are now
read in one consistent snapshot.
