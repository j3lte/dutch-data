---
"@j3lte/dutch-data": minor
---

New source `wetten`: Dutch national legislation from the Basiswettenbestand (wetten.overheid.nl), keyless, with the
skill `wetten`. `wetten_search` finds regelingen by title, afkorting or subject (filters for type, rechtsgebied and a
peildatum); `wetten_text` reads one artikel (lid and sub included), a law's inhoud, or every artikel with a word in
it, as in force on any date; `wetten_raw` passes a CQL query to the BWB SRU. Every result cites the `bwb_id`, the
version and a wetten.overheid.nl link.

Search uses a local index (`<CACHE_DIR>/wetten-index.db`, every regeling in force, about 20 MB) that builds itself in
the background on first use and catches up daily; until it is ready, and for dates it does not cover, calls answer
live from the SRU. The servers build it in-process, the one-shot CLI in a detached `dutch-data wetten index` child, so
no call ever waits for it; a failed build or catch-up is tried again after an hour at the earliest. `WETTEN_INDEX=off` stops automatic builds, `dutch-data wetten index` builds it by hand,
and `dutch-data cache clear wetten` removes it together with the cache.
