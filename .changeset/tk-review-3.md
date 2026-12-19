---
"@j3lte/dutch-data": patch
---

Tweede Kamer: faster, and transcripts find more.
- Vote ranges reuse settled months across days, question ranges within a day; a stenogram is downloaded once; PDF text is cached and scans remembered.
- A commissie debate finds its commissie verslag, and plenary items (Vragenuur, Stemmingen) find theirs, with fallback, in `tk_transcript` and `tk_speaking_stats`. Both count words the same.
- `tk_dossier` stops at 2 000 zaken, with a note.
- Old verslag cache entries are refetched once.
