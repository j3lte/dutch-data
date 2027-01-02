---
"@j3lte/dutch-data": patch
---

"Bergen (NH)" and "Bergen (L)" now name one gemeente, also where CBS writes "(NH.)" or "(LI)". In the Politie tools "Bergen (NH)" is the gemeente; add level `woonplaats` for the town.
A damaged answer of CBS, Politie, RIVM or the Tweede Kamer, without its rows, is an error now and not an empty result.
`bodem_cpt` names the nearest conductivity readings when the depth you ask has none.
