---
"@j3lte/dutch-data": minor
---

New source `rdw` (RDW vehicle register and parking), no key needed:
- `rdw_vehicle`: vehicle details by kenteken (make, fuel, emissions, APK expiry).
- `rdw_apk`: APK history, defects and recalls of one plate.
- `rdw_fleet_count`: grouped counts of registered vehicles, never plates.
- `rdw_parking`: parking garages and areas per gemeente.
Optional `RDW_APP_TOKEN` raises the request limit of these tools.
