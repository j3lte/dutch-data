---
"@j3lte/dutch-data": patch
---

A map server (WFS or WMS) that refuses a request with an error status now shows its own explanation instead of the start of the raw XML (#202). `overheid_query` refuses a filter without a column name as input, and accepts an order with a line break in it.
