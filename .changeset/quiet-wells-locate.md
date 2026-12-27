---
"@j3lte/dutch-data": patch
---

- `bodem_nearby` with `soort=put` gives `lat` and `lon` for every well (#197).
- Well series without measurement dates are now listed last, named in a note, and counted in `zonderMeetdatum` instead of `nietMeerLopend` (#198); `bodem_groundwater` says it too when such a series is empty.
