---
"@j3lte/dutch-data": patch
---

Wrong values get a hint at the one probably meant: a wrong enum value gets `Did you mean "gemeente"?` on every transport. Fractie variants (`GL-PvdA`, `Partij voor de Dieren`, `cu`) resolve in the tk vote, motion and member tools, and place variants (`Den Haag`, `s Hertogenbosch`, `Fryslan`, `Ljouwert`) find their place in `politie_find_region`, `cbs_region` and `gebied`.
