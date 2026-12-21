---
"@j3lte/dutch-data": patch
---

Only the `dutch-data` command itself starts the background build of the wetten index. A script that imported the source could start copies of itself without end.
