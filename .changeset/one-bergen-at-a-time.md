---
"@j3lte/dutch-data": patch
---

"Bergen (NH)" and "Bergen (L)" now name one gemeente, also where a source writes "(NH.)" or "(LI)". In the Politie tools "Bergen (NH)" is the gemeente; add level `woonplaats` for the town.
A province in brackets is taken at its word: "Rijswijk (NB)" no longer becomes Rijswijk in Zuid-Holland.
`bodem_cpt` names the nearest conductivity readings when the depth you ask has none.
