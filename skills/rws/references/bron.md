# BRON yearly downloads (accidents outside 2022-2024)

The rws tools read BRON through the WFS, which holds 2022, 2023 and 2024 only. Every year from 2003 to 2025 is also
published as one zip file. Use these files when the user needs an older year or 2025; say that you are working from the
download, and cite its URL. (Verified 2026-12-18: HEAD 200, `accept-ranges: bytes`.)

## Files

- URL: `https://downloads.rijkswaterstaatdata.nl/bron/01-01-YYYY_31-12-YYYY.zip`, e.g.
  `https://downloads.rijkswaterstaatdata.nl/bron/01-01-2015_31-12-2015.zip`.
- Size: 234-307 MB per year (2003: 234 MB, 2021: 295 MB, 2024: 236 MB, 2025: 267 MB). Most of it is road network data
  (`Netwerkgegevens/`, e.g. `lijnlocaties.txt` 551 MB unpacked).
- The accidents themselves are small: `<folder>/Ongevallengegevens/ongevallen.txt` (2024: 29 MB unpacked, 3.5 MB
  packed) and `partijen.txt` (the parties, 23 MB). The server supports HTTP range requests, so a zip-aware client can
  read only the central directory and that one member instead of downloading the whole file.
- Code tables: `<folder>/ReferentiebestandenOngevallen/*.txt` (`aardongevallen.txt`, `aflopen3.txt`, `objecttypes.txt`,
  `wegsituaties.txt`, …), each a small CSV of code and description.
- Text files are CSV with a header row, quoted fields, Latin-1 encoding.

## ongevallen.txt columns (2024; earlier years are similar)

`VKL_NUMMER` (accident id), `JAAR_VKL` (year), `AP3_CODE` (outcome: DOD fatal, LET injury, UMS damage only, see
`aflopen3.txt`), `AOL_ID` (kind, `aardongevallen.txt`), `WSE_ID` (road situation), `BEBKOM` (built-up area),
`MAXSNELHD` (speed limit), `LGD_ID` (light), `WVK_ID` (road section id, often empty), `HECTOMETER`, `GME_ID` /
`GME_NAAM` (gemeente), `PVE_CODE` / `PVE_NAAM` (provincie), `PLT_NAAM` (place), `IND_ALC` (alcohol indication).

## What is empty

The public files leave out when and how many: `DATUM_VKL`, `TIJDSTIP`, `UUR` and the victim counts (`ANTL_DOD`,
`ANTL_SLA`, …) are empty (checked in 2015 and 2024). Outcome, kind, place and circumstances are filled. So "how many
people died" cannot be answered from BRON: count accidents with outcome DOD, or use CBS (`cbs-data`, causes of death /
verkeersdoden) for the number of people.

## Counting a year from the file

Count rows of `ongevallen.txt` with the filters wanted (e.g. `GME_NAAM` and `AP3_CODE`). Municipal names follow the
gemeente as it existed in that year (mergers change names over time).
