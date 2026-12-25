---
"@j3lte/dutch-data": patch
---

KNMI tools no longer report "no data" when KNMI answers without rows during a fault: they return an error or a note naming the station or gauge, leave the affected periods out of summaries and ask again after 5 minutes.
