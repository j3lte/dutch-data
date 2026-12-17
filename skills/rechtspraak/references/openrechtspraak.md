# Open Rechtspraak (openrechtspraak.nl): judges and their rulings

A **third-party** service by Open State Foundation, not the judiciary. It scrapes the judiciary's public register
of judges (functions, side jobs) and links published rulings to judges, which data.rechtspraak.nl cannot do.
Docs: https://openrechtspraak.nl/api_docs. Everything below was verified live on 2026-12-15.

Base `https://openrechtspraak.nl/api/v1`, JSON, no key, no documented rate limit. The tools send these requests
through the same throttle as data.rechtspraak.nl and cache responses for 1 day.

## Routes (the only two)

| Route | Params | Response |
|---|---|---|
| `GET /person` | `q`: substring of the display name, titles and initials included (`V. van den Brink` → 1 hit; `%` = wildcard: `van%brink`; `Brink, V.` → 0). `former_judges=true` (default false). `limit` ≤100 (default 20), `offset` | `{count, data:[person]}`, `count` = total matches |
| `GET /person/<id>/verdicts` | `limit` ≤100, `offset` | `{count, data:[verdict]}`, newest `issued` first |

`/person/<id>` doesn't exist (HTML 404 page). Unknown params are ignored (`?ecli=` returns everyone). There is no
lookup from ECLI to judges and no date filter on verdicts.

Size: 4 164 current judges, 5 458 including former ones.

## Fields

**person**: `id` (uuid), `toon_naam`, `titles`, `initials`, `last_name`, `rechtspraak_id`,
`removed_from_rechtspraak_at` (set = profile gone from the register, i.e. a former judge),
`has_no_side_jobs`, `did_not_self_report_side_jobs`, `professional_details[]`: `function`, `organisation`,
`location`, `start_date`, `end_date`, `outside_of_judiciary` (true = a side job / nevenfunctie), `remarks`.

**verdict**: `ecli`, `title` (`ECLI, Instantie, dd-mm-yyyy, zaaknummer`), `type`, `procedure`, `procedure_type`,
`subject` (rechtsgebied), `legal_area`, `institution` (URIs), `spatial`, `summary`, `uri`. `issued` is the
register date (ECLI creation: a 2011 ruling shows 2013-04-05), **not** the uitspraakdatum, so
`rechtspraak_judge_rulings` takes `datum` from the title.

## Caveats

- **The rulings lag behind.** On 2026-12-15 the newest ruling linked to Hoge Raad judge V. van den Brink was from
  2026-07-14, while the Hoge Raad published 836 rulings dated after it. `totaal` is the number linked so far, not
  the judge's caseload.
- **Order** is by `issued` (registration), newest first. That's close to, but not exactly, uitspraakdatum order:
  for "the most recent", fetch a page and sort by `datum` yourself.
  For recent rulings, search data.rechtspraak.nl (`rechtspraak_search` court `["HR"]`, date `"2026-07.."`) and check
  the signature with `rechtspraak_ruling` (match `"gewezen door"`).
- Judges are matched to rulings by Open Rechtspraak, not by the judiciary. Treat a link as an indication and check
  the ruling text before attributing a decision to a judge.
- Functions come from the register as-is: overlapping or duplicate entries occur.
- Judges are public officials, and their functions and side jobs are public by law (nevenfunctieregister). Parties
  in rulings stay pseudonymised.
