---
"@j3lte/dutch-data": patch
---

Fix `bij` lookups: a street without a house number ("Coolsingel, Rotterdam") now resolves to the street, and a town to its woonplaats instead of the gemeente centroid, which for Rotterdam lies in the port (#23).
