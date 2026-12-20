# Value lists (live counts, 2026-12-15; property names OData v5)

Exact strings matter in `eq` filters and in the tools' `kind` / `status` / `relation` arguments. Rediscover any
list with `tk_group_by` entitySet `"<Entity>"`, properties `"<Prop>"` [filter `"…"`].

**Zaak.Soort** (since 2024, by volume): Brief regering · Motie · Schriftelijke vragen · Amendement ·
Brief commissie · Position paper · Verzoek bij commissie-regeling van werkzaamheden ·
Brief van lid/fractie/commissie · Overig · Verzoek bij regeling van werkzaamheden · Begroting ·
Nota n.a.v. het (nader/tweede nader/enz.) verslag · Nota van wijziging · Lijst met EU-voorstellen ·
Wetgeving · Mondelinge vragen · Brief Eerste Kamer · Rapport/brief Algemene Rekenkamer ·
Initiatiefnota · Initiatiefwetgeving · Verdrag · EU-voorstel · Verzoekschrift · Interpellatie

**Document.Soort** (top): Bijlage · Motie · Motie (gewijzigd/nader) · Brief regering ·
Antwoord schriftelijke vragen · Schriftelijke vragen · Mededeling (uitstel antwoord) ·
Convocatie commissieactiviteit · Stenogram · Brief commissie aan bewindspersoon · Sprekerslijst ·
Amendement · Amendement (gewijzigd/nader/vervangend) · Besluitenlijst procedurevergadering ·
Voorstel van wet · Memorie van toelichting · Verslag van een commissiedebat · Eindtekst ·
Advies Afdeling advisering Raad van State en Nader rapport

**Besluit.Soort** (votes; was `BesluitSoort` in v4; all rows 2026-12-17): `Stemmen - aangenomen` (33 188) · `Stemmen - verworpen`
(31 973) · `Stemmen - aangehouden` (15 857) · `Stemmen - uitstellen` (3 643; the vote is postponed, a later besluit
decides) · `Stemmen - aangehouden (al tijdens debat)` (3 217) · `Stemmen - ingetrokken` (2 314) · `Stemmen - zonder
stemming aannemen` (2 149) · `Stemmen - ingetrokken (al tijdens debat)` (553) · rare: `Stemmen - vervallen`,
`Stemmen` (bare), `Stemmen - gestaakt`, `Stemmen - vastgesteld`, `Stemmen - niet aangenomen`, `Stemmen - goedgekeurd`.
Match all with `startswith(Soort,'Stemmen')`; the `outcome` input of the vote tools takes aangenomen, verworpen,
aangehouden, `aangehouden (al tijdens debat)`, uitstellen and ingetrokken.
Other common: Ingediend · Behandelen [en afdoen] · Agenderen - commissiedebat ·
V.k.a. - voor kennisgeving aannemen (commissie) · Afvoeren van de stand der werkzaamheden (plenair)

**Besluit.Tekst** (the vote type; was `StemmingsSoort` in v4): Met handopsteken · Hoofdelijk · Zonder stemming · null (no vote)

**Stemming.Soort**: Voor · Tegen · Niet deelgenomen

**ZaakActor.Rol**: Indiener · Medeindiener · Voortouwcommissie · Volgcommissie · Gericht aan · Rapporteur

**DocumentActor.Rol**: Eerste ondertekenaar · Mede ondertekenaar · Mede namens · Afzender · Geaddresseerde · Namens

**ActiviteitActor.Rol**: Deelnemer · Bewindspersoon c.a. · Volgcommissie · Afgemeld · Deelnemende fractie · Aanvrager · Initiatiefnemer · Interpellant

**Activiteit.Soort** (top): Commissiedebat · Procedurevergadering · Inbreng schriftelijk overleg ·
E-mailprocedure · Inbreng feitelijke vragen · Plenair debat (tweeminutendebat) · Technische briefing ·
Werkbezoek · Petitie · Gesprek · Rondetafelgesprek · Regeling van werkzaamheden ·
Plenair debat (wetgeving) · Stemmingen · Wetgevingsoverleg · Plenair debat (debat) · Hamerstukken ·
Vragenuur · Notaoverleg · Plenair debat (dertigledendebat) · Hoorzitting · Verhoor

**Activiteit.Status**: Uitgevoerd · Gepland · Verplaatst · Geannuleerd · Vervallen

**Toezegging.Status**: Openstaand · Afgedaan · Deels Afgedaan · Vervallen

**Persoon.Functie**: Tweede Kamerlid · Oud Kamerlid · Eerste Kamerlid

**FractieZetelPersoon.Functie**: Lid · Fractievoorzitter

**PersoonContactInformatie.Soort** (entity set `PersoonContactinformatie`): E-mail · Website · Twitter · X · Instagram · Facebook · LinkedIn · Bluesky

**Vergadering.Soort**: Plenair · Commissie — **Verslag.Soort**: Tussenpublicatie · Voorpublicatie · Eindpublicatie

**Commissie.Soort** (v5; holds the old `Inhoudsopgave`): Vaste commissies · Tijdelijke commissies · Algemene commissies · Delegaties naar internationale vergaderingen · Overige commissies · null (167 inactive or unclassified rows)

**Document.Kamer**, **Zaak.Kamer** (v5 strings; were `Organisatie`): Tweede Kamer · Eerste Kamer en Tweede Kamer

**Kamerstukdossier.Kamer**: Tweede Kamer · Eerste Kamer en Tweede Kamer · Eerste Kamer

Zaak/Document numbers: `2026Z12345` (zaak), `2026D12345` (document), `2026A01234` (activiteit),
`TZ202612-072` (toezegging). `Vergaderjaar` runs Sep–Sep: `2026-2027`.
