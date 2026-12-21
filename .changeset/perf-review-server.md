---
"@j3lte/dutch-data": patch
---

Lighter server: `dutch_data_sources` no longer reads the whole cache, parallel reads of one law share a download, expired values leave memory, and a list with thousands of wrong items gives a short error. The Fly.io example now uses 512 MB and a 2 GB volume.
