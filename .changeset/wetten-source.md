---
"@j3lte/dutch-data": minor
---

New source `wetten` (Basiswettenbestand, wetten.overheid.nl) with the `wetten` skill:

- `wetten_search`: find regelingen by title, afkorting or subject.
- `wetten_text`: an artikel, a law's inhoud or every artikel with a word, as in force on any date.
- `wetten_raw`: a CQL query to the BWB SRU.

Search uses a local index that builds itself in the background (`WETTEN_INDEX=off` stops that).
