---
"@j3lte/dutch-data": minor
---

`cbs_query` sums gemeente rows into larger regions: `aggregateTo` gives one row per veiligheidsregio, GGD-regio, arbeidsmarktregio, COROP or provincie, each year by its own indeling, with `aantalGemeenten`. Counts only; a region with a gemeente without a value is null and named. Works with `top`, `perInhabitant` and `compareTo` (part of #32).
