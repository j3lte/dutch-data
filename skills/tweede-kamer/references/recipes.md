# Raw OData recipes

For anything the dedicated `tk_*` tools don't cover. OData v5 names, verified live 2026-12-20. A query that pages ends
its `orderby` with the unique key `Id` (v5 has no stable default row order). Run them with:

- `tk_raw` path `"<EntitySet>"` + `filter` / `select` / `expand` / `orderby` / `apply` / `compute` / `count` / `top`
  (encoding and paging handled; `top` up to 1000),
- `tk_count` entitySet + filter (a number, 1 tiny call),
- `tk_group_by` entitySet + properties + filter + top (`$apply` groupby with `$count as n`, largest first; returns
  `{groepen, afgekapt, rows}`, following up to 10 pages of 250 groups).

`ND` below = `Verwijderd eq false`. Dates: `2026-12-01T00:00:00+01:00` (summer `+02:00`). Each recipe lists the
parameters as `name: value`; long values are wrapped for reading — pass each as one line. `tk_raw` with `apply`
returns the rows (pages followed up to `top`, default all up to 1000), or `{rows, afgekapt, let_op}` when cut.

## Members & fracties

```
# Current members + fractie (1 call, 150 rows) — what tk_members does
path: Persoon
filter: ND and Functie eq 'Tweede Kamerlid'
orderby: Achternaam,Id
select: Id,Roepnaam,Tussenvoegsel,Achternaam
expand: FractieZetelPersoon($filter=TotEnMet eq null and ND;$select=Functie;
          $expand=FractieZetel($select=Id;$expand=Fractie($select=Afkorting)))

# Members of one fractie: add to filter
  and FractieZetelPersoon/any(z: z/TotEnMet eq null and z/Verwijderd eq false and z/FractieZetel/Fractie/Afkorting eq 'SGP')

# Fractievoorzitters history of a fractie
path: FractieZetelPersoon
filter: FractieZetel/Fractie_Id eq <guid> and Functie eq 'Fractievoorzitter' and ND
orderby: Van desc,Id
select: Van,TotEnMet
expand: Persoon($select=Roepnaam,Achternaam)

# Seat distribution (tk_parties does this)
path: Fractie
filter: ND and DatumInactief eq null
select: Afkorting,NaamNL,AantalZetels
orderby: AantalZetels desc,Id

# Photos / logos (binary): Persoon/<id>/resource, Fractie/<id>/resource (check ContentLength not null);
# tk_person details returns the photo URL. tk_raw does not return binaries.
```

## Person details

```
path: Persoon(<guid>)
expand: PersoonLoopbaan($filter=ND;$select=Functie,Werkgever,Van,TotEnMet),
  PersoonOnderwijs($filter=ND;$select=OpleidingNL,Instelling),
  PersoonContactinformatie($filter=ND;$select=Soort,Waarde),
  PersoonNevenfunctie($filter=ND and Actief eq true;$select=Omschrijving,Soort;
      $expand=PersoonNevenfunctieInkomsten($select=Jaar,Bedrag,Frequentie)),
  PersoonReis($filter=ND;$orderby=Van desc;$top=20;$select=Doel,Bestemming,Van,BetaaldDoor),
  PersoonGeschenk($filter=ND;$orderby=Datum desc;$top=20;$select=Omschrijving,Datum)

# Paid side jobs over €10k (cross-member)
path: PersoonNevenfunctie
filter: ND and Actief eq true and PersoonNevenfunctieInkomsten/any(i: i/Bedrag gt 10000)
select: Omschrijving
expand: Persoon($select=Achternaam),PersoonNevenfunctieInkomsten($select=Jaar,Bedrag)
```

## Committees

```
path: Commissie
filter: ND and DatumInactief eq null and NaamNL ne null
select: Afkorting,NaamNL
orderby: NaamNL,Id
expand: CommissieZetel($filter=ND;$select=Id;
     $expand=CommissieZetelVastPersoon($filter=ND and TotEnMet eq null;$select=Functie;
        $expand=Persoon($select=Id,Roepnaam,Achternaam)))
```
Member fractie would be depth 6 → fetch the member→fractie map in a 2nd call (as `tk_committees` does).

## Votes (stemmingen)

```
# Motions with outcome + per-fractie votes (1 call) — tk_motions
path: Zaak
filter: ND and Soort eq 'Motie' and Datum ge 2026-12-01T00:00:00+01:00
orderby: Datum desc,Id
count: true, top: 25
select: Nummer,Onderwerp,Datum
expand: ZaakActor($filter=ND;$select=Naam,FractieNaam,Rol),
     Besluit($filter=ND and startswith(Soort,'Stemmen');$select=Soort,Tekst;
        $expand=Stemming($filter=ND;$select=Soort,FractieNaam,FractieGrootte,Vergissing))

# Only adopted / filed by fractie X: add to filter
  and Besluit/any(b: b/Verwijderd eq false and b/Soort eq 'Stemmen - aangenomen')
  and ZaakActor/any(a: a/Verwijderd eq false and a/Rol eq 'Indiener' and a/FractieNaam eq 'SGP')

# Filed by a member (what tk_motions member does), 2 calls. Naam holds initials ("C.A.M. van der Plas"):
# contains(tolower(a/Naam),'caroline van der plas') finds nothing. Per-word name clauses inside the lambda
# exceed the 100-node $filter limit, so look the Persoon ids up first (one clause per word, every word must match):
entitySet: Persoon, select: Id
filter: Verwijderd eq false and (contains(tolower(Roepnaam),'caroline') or contains(tolower(Tussenvoegsel),'caroline')
        or contains(tolower(Achternaam),'caroline')) and (… same for 'plas' …)
# then add to the Zaak filter (GUIDs unquoted; an in list is one node):
  and ZaakActor/any(a: a/Verwijderd eq false and (a/Rol eq 'Indiener' or a/Rol eq 'Medeindiener') and a/Persoon_Id in (<id>,<id>))

# A fractie's votes in a period, as counts (1 tiny call) — tk_group_by
entitySet: Stemming
properties: Soort
filter: ND and Persoon_Id eq null and FractieNaam eq 'PVV' and Besluit/Agendapunt/Activiteit/Datum ge 2026-09-01T00:00:00+01:00

# All votes of a plenary vote session (depth 5 max: Activiteit>Agendapunt>Besluit>Stemming>Fractie)
path: Activiteit
filter: ND and Soort eq 'Stemmingen' and Datum ge …
select: Datum
orderby: Datum,Id
expand: Agendapunt($filter=ND;$select=Onderwerp;$expand=Besluit($filter=ND;$select=Soort;
     $expand=Stemming($filter=ND;$select=Soort,FractieNaam,FractieGrootte)))
```
Nested lists page at 250: a Stemmingen session with many agendapunten returns `Agendapunt@odata.nextLink` (dropped
from tool output) — query per agendapunt, or use `tk_votes` (Besluit-based, chunked by day).

## Analysis (server-side aggregation — prefer these over row downloads)

```
# Agreement PVV–VVD: 2 count calls via $it (same vote / both voted) — tk_voting_behaviour
entitySet: Stemming
filter: ND and Persoon_Id eq null and FractieNaam eq 'PVV' and Soort ne 'Niet deelgenomen'
  and Besluit/Agendapunt/Activiteit/Datum ge 2026-09-01T00:00:00+01:00
  and Besluit/Stemming/any(s: s/Verwijderd eq false and s/Persoon_Id eq null and s/FractieNaam eq 'VVD' and s/Soort eq $it/Soort)
#   (2nd tk_count: replace `s/Soort eq $it/Soort` by `s/Soort ne 'Niet deelgenomen'`)

# Agreement matrix for all fracties: page Besluit (≈9 pages for 3 months), ~17 nested rows each — tk_agreement_matrix
path: Besluit
filter: ND and Tekst eq 'Met handopsteken' and Agendapunt/Activiteit/Datum ge …
select: Soort
orderby: Id
expand: Stemming($filter=ND and Persoon_Id eq null;$select=FractieNaam,Soort)

# Seat totals per Besluit without rows (sum aggregate)
path: Stemming
apply: filter(ND and Persoon_Id eq null and Besluit/Agendapunt/Activiteit/Datum ge …)
  /groupby((Besluit_Id,Soort),aggregate(FractieGrootte with sum as n))

# Motion success per fractie (1 call each for: all, aangenomen, verworpen) — tk_success_rate
entitySet: ZaakActor
properties: FractieNaam
filter: ND and Rol eq 'Indiener' and Zaak/Soort eq 'Motie' and Zaak/Datum ge …
   and Zaak/Besluit/any(b: b/Verwijderd eq false and b/Soort eq 'Stemmen - aangenomen')

# Top 10 askers of written questions (1 call, ~0.2 KB) — tk_ranking
entitySet: ZaakActor
properties: Naam,FractieNaam
filter: Rol eq 'Indiener' and Zaak/Soort eq 'Schriftelijke vragen' and Zaak/Datum ge …
top: 10

# Members with most active side jobs (groupby over a nav path) — tk_register nevenfuncties
entitySet: PersoonNevenfunctie
properties: Persoon/Achternaam
filter: ND and Actief eq true and Persoon/Functie eq 'Tweede Kamerlid'

# Distinct votes in a period
path: Stemming
apply: filter(…)/aggregate(Besluit_Id with countdistinct as n)

# Unanswered written questions (not any) — tk_questions open true
entitySet: Zaak
filter: ND and Soort eq 'Schriftelijke vragen' and not Document/any(d: d/Verwijderd eq false and startswith(d/Soort,'Antwoord schriftelijke vragen'))

# Members voting against their fractie: only possible for hoofdelijke stemmingen — tk_dissenters
path: Besluit
filter: ND and Tekst eq 'Hoofdelijk' and Agendapunt/Activiteit/Datum ge …
orderby: Id
expand: Stemming($filter=ND;$select=Naam,FractieNaam,Soort),Zaak($select=Nummer,Onderwerp)
```

## Zaken & documents

```
# Zaak by number, everything around it — tk_case
path: Zaak
filter: Nummer eq '2026Z26558'
expand: ZaakActor,Document($select=Nummer,Soort,Datum),
   Kamerstukdossier($select=Nummer,Toevoeging,Titel),Besluit($select=Soort,BesluitTekst),Activiteit($select=Soort,Datum)

# Kamerstuk 37020-XIV nr. 87 → document (+ zaak)
path: Document
filter: ND and Ondernummer eq 87 and Kamerstukdossier/any(k: k/Nummer eq 37020 and k/Toevoeging eq 'XIV')
select: Nummer,Soort,Onderwerp
expand: Zaak($select=Nummer)

# All docs in a dossier (wetsvoorstel history) — tk_dossier
path: Kamerstukdossier
filter: Nummer eq 37097
expand: Document($filter=ND;$orderby=Ondernummer desc;$select=Ondernummer,Soort,Onderwerp,Datum)

# Open bills
path: Zaak
filter: ND and Soort eq 'Wetgeving' and Afgedaan eq false
orderby: Datum desc,Id
select: Nummer,Titel,Datum
expand: Kamerstukdossier($select=Nummer)

# Written questions + answer docs — tk_questions
path: Zaak
filter: ND and Soort eq 'Schriftelijke vragen' and Datum ge …
orderby: Datum desc,Id
expand: Document($filter=ND;$select=Nummer,Soort,Datum),ZaakActor($select=Naam,Rol)
  # answer = Document.Soort 'Antwoord schriftelijke vragen'; minister = ZaakActor 'Gericht aan'

# Title search only: contains(tolower(Onderwerp),'term') on Zaak/Document (tk_search).
# Body text: tk_fulltext_search. File: Document/<id>/resource (tk_document gives the URL, tk_text reads it).
```

## Agenda, debates, verslagen, toezeggingen

```
# Agenda for a day, with agendapunten — tk_agenda details true
path: Activiteit
filter: ND and Datum ge 2026-12-16T00:00:00+01:00 and Datum lt 2026-12-17T00:00:00+01:00
orderby: Aanvangstijd,Id
select: Nummer,Soort,Onderwerp,Aanvangstijd,Status,VoortouwCommissieAfkorting
expand: Agendapunt($filter=ND;$orderby=Volgorde;$select=Onderwerp)

# Who took part in a debate — tk_debate
path: Activiteit
filter: Nummer eq '2026A00692'
expand: ActiviteitActor($filter=ND;$orderby=Volgorde;$select=Naam,FractieNaam,Rol,Spreektijd)

# Stenogram / verslag (VLOS XML via resource) — tk_transcript
path: Vergadering
filter: ND and Datum ge …
select: Titel,Datum,Soort
expand: Verslag($filter=ND;$select=Id,Soort,Status)
  → Verslag/<id>/resource   (prefer Soort 'Eindpublicatie' over Tussen-/Voorpublicatie)

# Open toezeggingen for a ministry — tk_commitments
path: Toezegging
filter: ND and Status eq 'Openstaand' and contains(Ministerie,'Financiën')
orderby: Aanmaakdatum desc,Id
select: Nummer,Naam,Functie,Tekst,DatumNakoming
```

## Incremental sync

```
path: Zaak
filter: ApiGewijzigdOp gt 2026-12-14T00:00:00Z
orderby: ApiGewijzigdOp,Id
select: …
```
`tk_changes` counts changed rows per entity set. For full mirrors use the SyncFeed (see api.md), not the tools.
