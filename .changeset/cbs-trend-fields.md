---
"@j3lte/dutch-data": minor
---

`cbs_query`: a result with one numeric measure over several periods now carries trend columns per row:
`vorige_periode`, `vorige_waarde`, `verschil` and `verschil_pct`, against the previous period of the same series
(same codes on every other dimension). Years, half years, quarters and months are separate sequences; wide results
(several measures), `top` rankings and a single period stay unchanged.
