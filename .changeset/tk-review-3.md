---
"@j3lte/dutch-data": patch
---

Tweede Kamer: faster, and transcripts find more.
- Vote ranges reuse settled months across days, question ranges within a day; a stenogram is downloaded once; PDF text is cached.
- Commissie debates and plenary items (Vragenuur, Stemmingen) find their verslag in `tk_transcript` and `tk_speaking_stats`, which count words the same.
- `tk_dossier` keeps every wetsvoorstel and counts the newest 2 000 moties and amendementen, with a note.
- Old verslag cache entries are refetched once.
