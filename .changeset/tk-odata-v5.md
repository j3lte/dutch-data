---
"@j3lte/dutch-data": minor
---

Tweede Kamer tools now read the Kamer's OData v5 API; the old v4 address is being switched off. Answers keep their fields, except:
- `tk_raw`, `tk_count` and `tk_group_by` take v5 field names; an old name gets an error naming the new one.
- `tk_case` no longer has the zaak `Status` (gone in v5).
- `tk_committees` `soort` shows the Kamer's new kinds ("Vaste commissies", …).
