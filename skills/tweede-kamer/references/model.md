# Data model (OData v5, verified 2026-12-20)

Use these names in `tk_raw`, `tk_count` and `tk_group_by` (`entitySet`, `filter`, `select`, `expand`, `properties`).
Every entity also has `GewijzigdOp`, `ApiGewijzigdOp` (DateTimeOffset) and `Verwijderd` (bool,
soft delete — always filter `Verwijderd eq false`). Unmarked props are strings. DTO = DateTimeOffset.
Foreign keys are `<Nav>_Id`.

**v5 renames.** The gegevensmagazijn moved from OData v4 to v5 (`/OData/v5`) and renamed many
properties. `tk_raw`, `tk_count` and `tk_group_by` reject a known v4 name before any request, with
"<Entity>.<old> is now <new> (OData v5)" — use the names below. Two names kept their name but changed meaning; the raw tools' v4-name check cannot catch these:
- `Document.Kamer` is now a string holding the old `Organisatie` values ("Tweede Kamer", "Eerste Kamer en Tweede
  Kamer"); the old Int32 `Document.Kamer` (2/3) is gone. `Zaak.Kamer` (was `Organisatie`) is the same kind of string.
- `Commissie.Soort` now holds what `Inhoudsopgave` held: "Vaste commissies", "Tijdelijke commissies", "Algemene
  commissies", "Delegaties naar internationale vergaderingen", "Overige commissies". The old Soort values ("Dienst
  Commissieondersteuning …", "Contactgroepen", "Interparlementaire betrekkingen", "Algemeen") are gone.
- `Besluit`: `Tekst` = vote type (Hoofdelijk / Met handopsteken), `Soort` = outcome ("Stemmen - aangenomen"),
  `BesluitTekst` = the decision text — three different fields.
- The entity set is still `PersoonContactinformatie`; only its type is `PersoonContactInformatie`.
- The default row order changed: a raw query that pages needs `$orderby` ending in a unique key (`Id`).
- Enumeration values (`Rol` Indiener, Stemming `Soort` Voor/Tegen, …) are unchanged.

## Core relations

```
Persoon ─< FractieZetelPersoon >─ FractieZetel >─ Fractie          (TotEnMet null = current seat)
Persoon ─< CommissieZetelVast/VervangerPersoon >─ CommissieZetel >─ Commissie
Fractie ─< CommissieZetelVast/VervangerVacature >─ CommissieZetel  (vacant seats)

Activiteit ─< Agendapunt ─< Besluit ─< Stemming >─ Fractie | Persoon
                    │           └──>─ Zaak (many-to-many)
Zaak ─< ZaakActor (Indiener, Medeindiener, Voortouwcommissie, …) >─ Persoon|Fractie|Commissie
Zaak >─< Document >─< Kamerstukdossier ;  Zaak >─< Kamerstukdossier ; Zaak >─< Activiteit
Document ─< DocumentActor ; Document ─< DocumentVersie ─< DocumentPublicatie(+Metadata)
Document.BijlageDocument / BronDocument (attachments ↔ parent)
Vergadering ─< Verslag (stenogram XML via /resource)
Toezegging ─< ToegezegdAan >─ Persoon|Fractie ; Toezegging >─< Activiteit ; KamerbriefNakoming→Document
Activiteit ─< Reservering >─ Zaal ; Activiteit ─< ActiviteitActor
```

Binary resources (`/resource`): `Persoon` and `Fractie` (image), `Document` (pdf/docx/…),
`Verslag` (XML). Check `ContentType`/`ContentLength` first; null means no file. `tk_raw` does not return binaries:
read documents with `tk_text` / `tk_attachments`, stenograms with `tk_transcript`; `tk_document` and
`tk_person` details give the download / photo URL.

## Entities

### Persoon
- props: Id:Guid, Nummer:Int32, Titels, Initialen, Tussenvoegsel, Achternaam, Voornamen, Roepnaam, Geslacht, Functie, Geboortedatum:Date, Geboorteplaats, Geboorteland, Overlijdensdatum:Date, Overlijdensplaats, Woonplaats, Land, ContentType, ContentLength:Int32, Fractielabel
- nav: ActiviteitActor[], CommissieZetelVastPersoon[], CommissieZetelVervangerPersoon[], DocumentActor[], FractieZetelPersoon[], PersoonContactinformatie[]→PersoonContactInformatie, PersoonGeschenk[], PersoonLoopbaan[], PersoonNevenfunctie[], PersoonOnderwijs[], PersoonReis[], Stemming[], ZaakActor[], ToegezegdAan[]

### PersoonContactInformatie (entity set `PersoonContactinformatie`)
- props: Id:Guid, Soort, Waarde, Persoon_Id:Guid
- nav: Persoon

### PersoonGeschenk
- props: Id:Guid, Omschrijving, Datum:DTO, Persoon_Id:Guid, Gewicht:Int32
- nav: Persoon

### PersoonLoopbaan
- props: Id:Guid, Functie, Werkgever, OmschrijvingNL, OmschrijvingEN, Plaats, Van, TotEnMet, Persoon_Id:Guid, Volgorde:Int32
- nav: Persoon

### PersoonNevenfunctie
- props: Id:Guid, Persoon_Id:Guid, Omschrijving, Van, TotEnMet, Actief:Boolean, Soort, Toelichting, Volgorde:Int32
- nav: Persoon, PersoonNevenfunctieInkomsten[]

### PersoonNevenfunctieInkomsten
- props: Id:Guid, Jaar, BedragSoort, BedragVoorvoegsel, BedragValuta, Bedrag:Decimal, BedragAchtervoegsel, Frequentie, FrequentieBeschrijving, Opmerking, Nevenfunctie_Id:Guid
- nav: PersoonNevenfunctie

### PersoonOnderwijs
- props: Id:Guid, OpleidingNL, OpleidingEN, Instelling, Plaats, Van, TotEnMet, Persoon_Id:Guid, Volgorde:Int32
- nav: Persoon

### PersoonReis
- props: Id:Guid, Doel, Bestemming, Van, TotEnMet, BetaaldDoor, Persoon_Id:Guid, Volgorde:Int32
- nav: Persoon

### Commissie
- props: Id:Guid, Nummer:Int32, Afkorting, NaamNL, NaamEN, Soort, DatumActief:DTO, DatumInactief:DTO
- nav: Activiteit[], ActiviteitActor[], CommissieContactinformatie[], CommissieZetel[], DocumentActor[], ZaakActor[]

### CommissieContactinformatie
- props: Id:Guid, Soort, Waarde, Commissie_Id:Guid
- nav: Commissie

### CommissieZetel
- props: Id:Guid, Commissie_Id:Guid
- nav: Commissie, CommissieZetelVastPersoon[], CommissieZetelVastVacature[], CommissieZetelVervangerPersoon[], CommissieZetelVervangerVacature[]

### CommissieZetelVastPersoon
- props: Id:Guid, Functie, Van:DTO, TotEnMet:DTO, CommissieZetel_Id:Guid, Persoon_Id:Guid
- nav: CommissieZetel, Persoon

### CommissieZetelVastVacature
- props: Id:Guid, Functie, Van:DTO, TotEnMet:DTO, CommissieZetel_Id:Guid, Fractie_Id:Guid
- nav: CommissieZetel, Fractie

### CommissieZetelVervangerPersoon
- props: Id:Guid, Functie, Van:DTO, TotEnMet:DTO, CommissieZetel_Id:Guid, Persoon_Id:Guid
- nav: CommissieZetel, Persoon

### CommissieZetelVervangerVacature
- props: Id:Guid, Functie, Van:DTO, TotEnMet:DTO, CommissieZetel_Id:Guid, Fractie_Id:Guid
- nav: CommissieZetel, Fractie

### Fractie
- props: Id:Guid, Nummer:Int32, Afkorting, NaamNL, NaamEN, AantalZetels:Int32, AantalStemmen:Int32, DatumActief:DTO, DatumInactief:DTO, ContentType, ContentLength:Int32
- nav: ActiviteitActor[], CommissieVastVacature[]→CommissieZetelVastVacature, CommissieVervangerVacature[]→CommissieZetelVervangerVacature, DocumentActor[], FractieZetel[], Stemming[], ZaakActor[], ToegezegdAan[]

### FractieZetel
- props: Id:Guid, Fractie_Id:Guid
- nav: Fractie, FractieZetelPersoon[], FractieZetelVacature[]

### FractieZetelPersoon
- props: Id:Guid, FractieZetel_Id:Guid, Persoon_Id:Guid, Functie, Van:DTO, TotEnMet:DTO
- nav: FractieZetel, Persoon

### FractieZetelVacature
- props: Id:Guid, FractieZetel_Id:Guid, Functie, Van:DTO, TotEnMet:DTO
- nav: FractieZetel

### Activiteit
- props: Id:Guid, Soort, Nummer, Onderwerp, DatumSoort, Datum:DTO, Aanvangstijd:DTO, Eindtijd:DTO, Locatie, Besloten:Boolean, Status, Vergaderjaar, Kamer, Notitie, VoortouwCommissieNaam, VoortouwCommissieAfkorting, VoortouwCommissieKorteNaam, VoortouwCommissie_Id:Guid, Aanvraagdatum:DTO, DatumVerzoekEersteVerlenging:DTO, DatumMededelingEersteVerlenging:DTO, DatumVerzoekTweedeVerlenging:DTO, DatumMededelingTweedeVerlenging:DTO, Vervaldatum:DTO
- nav: VoortouwCommissie→Commissie, ActiviteitActor[], Agendapunt[], VoortgezetIn[]→Activiteit, VervangenDoor[]→Activiteit, VervangenVanuit[]→Activiteit, VoortgezetVanuit[]→Activiteit, Document[], Reservering[], Toezegging[], Zaak[]

### ActiviteitActor
- props: Id:Guid, Activiteit_Id:Guid, Naam, FractieNaam, Rol, Volgorde:Int32, Functie, Spreektijd, Persoon_Id:Guid, Fractie_Id:Guid, Commissie_Id:Guid
- nav: Activiteit, Commissie, Fractie, Persoon

### Agendapunt
- props: Id:Guid, Nummer, Onderwerp, Aanvangstijd:DTO, Eindtijd:DTO, Volgorde:Int32, Rubriek, Notitie, Activiteit_Id:Guid
- nav: Activiteit, Besluit[], Document[], Zaak[]

### Besluit
- props: Id:Guid, Agendapunt_Id:Guid, Tekst, Soort, BesluitTekst, Notitie, Status, Volgorde:Int32
- nav: Agendapunt, Stemming[], Zaak[]

### Stemming
- props: Id:Guid, Besluit_Id:Guid, Soort, FractieGrootte:Int32, Naam, FractieNaam, Vergissing:Boolean, Persoon_Id:Guid, Fractie_Id:Guid
- nav: Besluit, Fractie, Persoon

### Zaak
- props: Id:Guid, Nummer, Soort, Titel, Citeertitel, Alias, Onderwerp, Datum:DTO, Kamer, Voorhang, Termijn:DTO, Vergaderjaar, Ondernummer:Int32, Afgedaan:Boolean, Kabinetsappreciatie
- nav: ZaakActor[], Activiteit[], Agendapunt[], Besluit[], Document[], Kamerstukdossier[], VervangenDoor[]→Zaak, GerelateerdNaar[]→Zaak, GerelateerdVanuit[]→Zaak, VervangenVanuit[]→Zaak

### ZaakActor
- props: Id:Guid, Zaak_Id:Guid, Naam, FractieNaam, Afkorting, Functie, Rol, Persoon_Id:Guid, Fractie_Id:Guid, Commissie_Id:Guid
- nav: Commissie, Fractie, Persoon, Zaak

### Zaal
- props: Id:Guid, Naam
- nav: Reservering[]

### Reservering
- props: Id:Guid
- nav: Activiteit[], Zaal[]

### Document
- props: Id:Guid, Soort, Nummer, Titel, Onderwerp, Datum:DTO, Vergaderjaar, Ondernummer:Int32, Citeertitel, Alias, Aanhangselnummer, Kamer, ContentType, ContentLength:Int32, HuidigeDocumentVersie_Id:Guid
- nav: DocumentActor[], DocumentVersie[], HuidigeDocumentVersie→DocumentVersie, Activiteit[], Agendapunt[], BijlageDocument[]→Document, BronDocument[]→Document, Kamerstukdossier[], Zaak[]

### DocumentActor
- props: Id:Guid, Document_Id:Guid, Naam, FractieNaam, Functie, Rol, Persoon_Id:Guid, Fractie_Id:Guid, Commissie_Id:Guid
- nav: Commissie, Document, Fractie, Persoon

### DocumentVersie
- props: Id:Guid, Versienummer:Int32, Bestandsgrootte:Int32, Bestandsformaat, Datum:DTO, Document_Id:Guid, ExterneIdentifier
- nav: Document, DocumentPublicatie[], DocumentPublicatieMetadata[]

### DocumentPublicatie
- props: Id:Guid, Identifier, DocumentType, FileName, Source, ContentLength:Int32, ContentType, Url, PublicatieDatum:DTO, DocumentVersie_Id:Guid
- nav: DocumentVersie

### DocumentPublicatieMetadata
- props: Id:Guid, Identifier, DocumentType, FileName, Source, ContentLength:Int32, ContentType, Url, PublicatieDatum:DTO, DocumentVersie_Id:Guid
- nav: DocumentVersie

### Kamerstukdossier
- props: Id:Guid, Titel, Citeertitel, Alias, Nummer:Int32, Toevoeging, AantalDocumenten:Int32, Afgesloten:Boolean, Kamer
- nav: Document[], Zaak[]

### Vergadering
- props: Id:Guid, Soort, Titel, Zaal, Vergaderjaar, Nummer:Int32, Datum:DTO, Aanvangstijd:DTO, Eindtijd:DTO, Kamer
- nav: Verslag[]

### Verslag
- props: Id:Guid, Soort, Status, ContentType, ContentLength:Int32, Vergadering_Id:Guid
- nav: Vergadering

### Toezegging
- props: Id:Guid, Aanmaakdatum:DTO, Nummer, ActiviteitNummer, Naam, Achternaam, Initialen, Voornaam, Achtervoegsel, Titulatuur, Functie, Status, DatumNakoming:DTO, Ministerie, Tekst, Tussenvoegsel
- nav: Activiteit[], KamerbriefNakoming[]→Document, ToegezegdAan[], IsHerhalingVan[]→Toezegging, IsWijzigingVan[]→Toezegging, IsAanvullingOp[]→Toezegging, IsAangevuldVanuit[]→Toezegging, IsHerhaaldDoor[]→Toezegging, IsGewijzigdDoor[]→Toezegging

### ToegezegdAan
- props: Toezegging_Id:Guid, Fractie_Id:Guid, Persoon_Id:Guid
- nav: Toezegging, Fractie, Persoon
