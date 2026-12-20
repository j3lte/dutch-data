---
"@j3lte/dutch-data": patch
---

A client that guesses parameter names is helped instead of ignored: common aliases (`id` for `table`, `bwb_id` for `wet`, `road` for `wegnummer`, `query` for `zoekterm`, `--road` on the command line) are accepted, a single value is accepted for a list parameter (`ecli: "ECLI:NL:HR:2019:2007"`), and an unknown parameter is refused with a hint (`` `pattern` is not a parameter of this tool. Parameters: wegnummer, km. ``) instead of being dropped without a word.
