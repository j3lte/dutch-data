---
"@j3lte/dutch-data": patch
---

`bodem_nearby` now says that the dates of a groundwater well series (`eersteMeting`, `laatsteMeting`), and so `loopt` and `reeksVanaf`, also count control measurements and rejected or undecided values. The levels in `bodem_groundwater` can therefore start later, end earlier or be absent (#209).
