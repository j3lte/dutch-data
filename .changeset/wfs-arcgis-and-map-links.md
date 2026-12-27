---
"@j3lte/dutch-data": patch
---

`overheid_query` reads more map services:

- rows from ArcGIS WFS servers no longer fail, and a WFS refusal sent with HTTP 200 shows the server's message
- `point` no longer asks which map to read when a preview link with `maxFeatures` is the same service
