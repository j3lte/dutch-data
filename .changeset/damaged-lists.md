---
"@j3lte/dutch-data": patch
---

Damaged answers are errors in more places, where they were read as "none" or as the whole list: the documents of the Omgevingswet at a place (`dso_documents`, `dso_rules`, `dso_zoning`), wijkagenten, the speakers in `tk_video`, the files in `woo_document`, the BAG object in `pdok_address`, the fields of an ArcGIS layer and `lucht_forecast`. `politie_neighbourhood_profile` says so when it could not get the wijkagenten.
