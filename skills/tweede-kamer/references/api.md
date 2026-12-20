# API behaviour and limits

Base: `https://gegevensmagazijn.tweedekamer.nl/OData/v5` — public, no auth, JSON default.
Metadata: `$metadata` (EDMX). Docs: https://opendata.tweedekamer.nl

Write your own queries with `tk_raw` (any read-only path + `filter`, `select`, `expand`, `orderby`, `apply`,
`compute`, `count`, `top`; it pages for you), `tk_count` and `tk_group_by`. An HTTP 400 comes back as an error with
the server's own message, which names the bad property or token.

## Verified 2026-12-20 (live probes, OData v5)

| Thing | Behaviour |
|---|---|
| `$top` | max **250**; `$top=251` → HTTP 400, also together with `$apply` |
| Page size | 250, also inside `$expand` collections; follow `@odata.nextLink` (`$skiptoken`, `$skip` for `$apply`) — `tk_raw` does this up to `top` (max 1000), `tk_group_by` up to 10 pages. An expanded list longer than 250 carries its own `<Nav>@odata.nextLink`, which the tools do **not** follow: `tk_raw` and `tk_case` report it (`afgekapt` / `let_op`) |
| `$expand` depth | max **5** levels → deeper is HTTP 400. Split into a 2nd call and join yourself |
| `$filter` size | max **100 nodes** → HTTP 400 "The node count limit of '100' has been exceeded" (verified 2026-12-17). A name word as `contains(tolower(Roepnaam),…) or …Tussenvoegsel… or …Achternaam…` costs ~17 nodes on `Persoon` (5 words pass, 6 don't), more under a nav path or inside a lambda. An `in (<guid>,…)` list counts as one node (50 ids next to every `tk_motions` filter pass): look ids up first, as the `member` filters do |
| `$count=true` | works on root and inside `$expand(...;$count=true)` |
| `/$count` | `Persoon/$count` → plain number (`tk_raw` path `"Persoon/$count"`) |
| `$apply` | `filter(...)/groupby((Prop,Nav/Prop),aggregate($count as n \| X with sum as n \| X with countdistinct as n))`. Combine with plain `$orderby=n desc&$top=10` for rankings (`tk_group_by` does this). The `orderby()`/`top()` *transformations* inside `$apply` are **not** supported (400). Results page at 250 groups like collections |
| `$it` | works in lambdas: `Besluit/Stemming/any(s: s/FractieNaam eq 'VVD' and s/Soort eq $it/Soort)` — compare sibling rows server-side, then just count |
| `$compute` | works: `compute "year(Geboortedatum) as jaar"`, `select "Achternaam,jaar"` |
| Minimal metadata | `Accept: application/json;odata.metadata=none` drops `@odata.context`/`@odata.id` (nextLink and count stay); the tools always send it |
| `$batch` | **not supported** (405). Parallelise with concurrent calls instead (4–6 is fine) |
| Compression | none (no gzip even when requested) → `select` is the only way to shrink payloads |
| `$search` | **ignored** (returns unfiltered data). Use `contains(tolower(Onderwerp),'term')` |
| Lambdas | `any`/`all` work, also across nav paths: `FractieZetelPersoon/any(z: z/FractieZetel/Fractie/Afkorting eq 'SGP')` |
| Nav paths in filter | single-valued chains work: `Besluit/Agendapunt/Activiteit/Datum ge …` |
| `$orderby` | nulls sort **first** (e.g. `Aanvangstijd`); add `X ne null` or a secondary key. Works inside `$expand` on a single-valued chain too: `Besluit($orderby=Agendapunt/Activiteit/Datum desc)` (votes of a zaak, newest first) |
| Row order | v5 changed the default order: a query that pages needs an `$orderby` ending in a unique key (`Id`), or rows can repeat or go missing across pages. `tk_raw` does not add one |
| Key syntax | `Persoon(<guid>)` and `Persoon/<guid>` both work; GUIDs are unquoted |
| Errors | HTTP 400 JSON `error.message` is descriptive; 5xx is rare, retried with backoff |
| Latency | ~0.5–1 s per simple call; deep vote expands 1.5–3 s; `Agendapunt/Activiteit/Datum` filters on Besluit are the slowest |

## Gotchas

- **Always** `Verwijderd eq false` (root and every expanded collection). Deleted rows stay in the feed.
- Dates are `DateTimeOffset` in Dutch local time (`2026-12-10T00:00:00+01:00`). Filter with an offset literal:
  `Datum ge 2026-12-01T00:00:00+01:00` (summer: `+02:00`).
- `Toezegging.DatumNakoming = 0001-01-01` means "no date" (`tk_commitments` turns it into null).
- `Persoon.Functie`: `Tweede Kamerlid` (150 current), `Oud Kamerlid`, `Eerste Kamerlid`. Current fractie comes from
  `FractieZetelPersoon` with `TotEnMet eq null`. `Persoon.Fractielabel` is mostly null — don't rely on it.
- `Van`/`TotEnMet` periods (seats, commissie memberships): `TotEnMet` is the **last day, inclusive**, stored as that
  day's midnight (the 2021 Kamer: `TotEnMet 2023-12-05T00:00`, the next one `Van 2023-12-06T00:00`). Sitting on day
  D: `Van lt <D+1> and (TotEnMet eq null or TotEnMet ge <D>)`.
- `Fractie` current = `DatumInactief eq null`. `Fractie.Afkorting` for old fracties can be a full name.
- `Stemming.FractieNaam` is the fractie *name used at the vote* (e.g. `Keijzer` for fractie `Lid Keijzer`);
  `Fractie_Id` is the stable link.
- Vote rows: `Tekst = 'Met handopsteken'` → one row per fractie, weight `FractieGrootte`. `'Hoofdelijk'` →
  one row per member (`Persoon_Id` set), count rows. Hoofdelijk besluiten have **no** fractie rows: to compare
  fracties, derive each fractie's position from its present members' majority (every vote tool does this; an exact
  tie is `verdeeld`). A lambda like `Stemming/any(s: s/FractieNaam eq 'JA21' and s/Soort eq 'Voor')` matches a
  hoofdelijk besluit when *any* JA21 member voted voor. `Vergissing = true` means the fractie (hoofdelijk: the member)
  declared its vote a mistake; the official result does not change.
- Votes live on `Besluit` with `Soort` starting `Stemmen - ` (`aangenomen`, `verworpen`, `aangehouden`,
  `uitstellen`, … see vocab.md). A Zaak can have several such Besluiten (e.g. uitstellen or aangehouden, later voted):
  order them by `Agendapunt/Activiteit/Datum`; `uitstellen` only postpones.
- `Document.Ondernummer = -1` for docs outside a Kamerstukdossier. Kamerstuk citation =
  `Kamerstukdossier.Nummer[-Toevoeging] nr. Document.Ondernummer`.
- v5 meanings: `Zaak.Kamer` and `Document.Kamer` hold the old Organisatie text ("Tweede Kamer", "Eerste Kamer en Tweede Kamer"); `Commissie.Soort` holds the old Inhoudsopgave ("Vaste commissies", …). `Zaak.Status` is gone; `Status` remains on Activiteit, Besluit, Toezegging and Verslag. v4 names are rejected by `tk_raw`/`tk_count`/`tk_group_by` ("<Entity>.<old> is now <new> (OData v5)").
- `PersoonReis.Van` is an ISO date *string* (`Van ge '2026-01-01'`); `PersoonGeschenk.Datum` a DateTimeOffset.
- Agenda: `Activiteit.Datum` is the day; `Aanvangstijd`/`Eindtijd` can be null; `Status` (`Gepland`, `Uitgevoerd`,
  `Geannuleerd`, `Verplaatst`, …).
- `Soort` fields have long, exact Dutch values — use `tk_group_by` to discover them (see vocab.md).

## Efficiency rules (in order of payoff)

1. **Ask the server for the answer, not the rows.** Counts: `tk_count`. Distributions and rankings: `tk_group_by`
   (`$apply=groupby` + `$orderby=n desc` + `$top`). Cross-row comparisons: `$it` lambda + count (PVV–VVD agreement:
   2 count calls / 0.1 KB instead of ~18 pages).
2. **Start from the entity that makes the result smallest.** Agreement matrix: page `Besluit` with nested fractie
   `Stemming` (≈17 rows each) rather than `Stemming` itself; voting day: `Besluit` filtered on
   `Agendapunt/Activiteit/Datum`.
3. `select` at every `$expand` level (no compression on the server).
4. One call with `$expand` beats N calls, within depth 5 and 250 rows per nested list.
5. Push filtering to the server (lambdas, nav paths, `not any`). Never filter locally.
6. Large result sets: split the date range and query the chunks **in parallel** (the vote tools do this); skiptoken
   paging itself is sequential.
7. Bulk/full-history sync is not a tool job: the SyncFeed (Atom,
   `https://gegevensmagazijn.tweedekamer.nl/SyncFeed/2.0/Feed?category=<Entity>`, follow `rel="next"` skiptokens) or
   incremental OData on `ApiGewijzigdOp gt <last>` (`tk_changes` counts what changed).
