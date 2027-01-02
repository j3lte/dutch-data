---
"@j3lte/dutch-data": patch
---

A damaged answer is an error now, and no longer "none" or 0: when a source leaves out its rows or its count, the tool says so and nothing of it is stored. An empty result that the source did send stays a normal answer.
When a connection breaks halfway through an answer, most tools try the request again.
`tk_raw` returns the entity when a path leads to one (`FractieZetelPersoon/<guid>/Persoon`); it was a refused query, or an empty list with a `top` of 250 or more.
