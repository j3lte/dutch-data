---
"@j3lte/dutch-data": patch
---

`overheid_query` is more robust and lighter.
- CSV: a stray quote in a cell no longer swallows rows, and CR-only line ends read right.
- An unterminated quoted field stops at 4 MB with the rows so far and a note.
- Count and order use far less memory.
- Query results are cached briefly (15 min rows, 60 min count/group); catalog search shares one cache entry up to 25 results.
- WFS scans fetch fewer fields and later pages in parallel; OGC loads its service metadata in parallel.
