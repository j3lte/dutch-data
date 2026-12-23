---
"@j3lte/dutch-data": patch
---

`rdw_parking` now lists garages that gemeenten register as general parking or under a municipal company, and P+R areas
registered that way, merges double registrations (`ookAls`) and lists unclear areas apart. Gemeenten with a short id
(Almere, 34) no longer get operators' garages of others (344, Utrecht). In `rdw_fleet_count`, `_` and `%` in a model
name are plain characters.
