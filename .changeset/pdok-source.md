---
"@j3lte/dutch-data": minor
---

New source PDOK: `pdok_address`, `pdok_parcel`, `pdok_locate` and `pdok_features`. Address parameters in every source also take RD x,y, lon,lat, a place without comma and house letters and toevoegingen. politie, ndw and rws fall back to the number for a letter that does not exist; pdok refuses and lists the real addresses.
