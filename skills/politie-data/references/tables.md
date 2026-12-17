# Tables, dimensions, codes

Catalog `Politie` on dataderden.cbs.nl, checked 2026-12-15 (`politie_tables` / `politie_table_info` for the live state).

| Id | Title | Frequency, years | Rows | Dimensions (count) | Topics |
|---|---|---|---|---|---|
| 47002NED | Landelijke indicatoren | Onregelmatig, 2013-2017 | <0.001M | Perioden 8 2014HJ01…2017JJ00 | ReactietijdPrio1MeldingNoodhulp_1 (%), ReactietijdTelefonieLTP_2 (%), Overdrachtsdossiers_3, IdentiteitsonderzoekenPSHV_4 (%), Vreemdelingennummers_5 (%) |
| 47003NED | HRM indicatoren; organisatieonderdeel | Onregelmatig, 2013-2017 | <0.001M | Organisatieonderdelen 14; Perioden 8 2014HJ01…2017JJ00 | OperationeleSterkteOpPeildatum_1 (%), NietOperationeleSterkteOpPeildatum_2 (%), AspirantenFTEOpPeildatum_3, ZiekteverzuimGemiddelde_4 (%) |
| 47004NED | Misdrijven; gemeente (2014 - 2017) | Stopgezet, 2013-2017 | 0.070M | SoortMisdrijf 24; Gemeenten 417; Perioden 7 2014JJ00…2017JJ00 | Misdrijven_1 |
| 47005NED | Misdrijven, soort misdrijf (2014 - 2017) | Stopgezet, 2013-2017 | <0.001M | SoortMisdrijf 24; Perioden 8 2014HJ01…2017JJ00 | Misdrijven_1 |
| 47008NED | Reactietijd Prio 1-meldingen, gemeente | Permaand, 2015-2026 | 0.066M | RegioS 429; Perioden 154 2015MM01…2026MM11 | Reactietijd0Tot15MinutenRelatief_1 (%), Totaal_2, Reactietijd0Tot15Minuten_3, Reactietijd15Tot30Minuten_4, Reactietijd30Tot45Minuten_5, Reactietijd45Tot60Minuten_6, Reactietijd60Tot120Minuten_7, ReactietijdMeerDan120Minuten_8, ReactietijdFoutiefOnbekend_9 |
| 47013NED | Misdrijven en aangiften per gemeente | Permaand, 2012-2026 | 4.3M | SoortMisdrijf 59; RegioS 375; Perioden 193 2012MM01…2026MM11 | GeregistreerdeMisdrijven_1, Aangiften_2, Internetaangiften_3 |
| 47015NED | Misdrijven, soort misdrijf, plaats | Permaand, 2012-2026 | 28.5M | SoortMisdrijf 59; Plaatsen 2502; Perioden 193 2012MM01…2026MM11 | GeregistreerdeMisdrijven_1 |
| 47018NED | Misdrijven per wijk en buurt per jaar | Perjaar, 2012-2025 | 15.4M | SoortMisdrijf 59; WijkenEnBuurten (GeoDetail); Perioden 14 2012JJ00…2025JJ00 | GeregistreerdeMisdrijven_1, Gemeentenaam_2, SoortRegio_3 |
| 47021NED | Geregistreerde overlast | Permaand, 2012-2026 | 0.7M | Overlast 9; RegioS 375; Perioden 193 2012MM01…2026MM11 | GeregistreerdeOverlast_1 |
| 47022NED | Misdrijven per wijk en buurt per maand | Permaand, 2012-2026 | 195.4M | SoortMisdrijf 59; WijkenEnBuurten (GeoDetail); Perioden 178 2012MM01…2026MM10 | GeregistreerdeMisdrijven_1 |
| 47024NED | Geregistreerde overlast per buurt | Permaand, 2012-2026 | 32.3M | Overlast 9; WijkenEnBuurten (GeoDetail); Perioden 193 2012MM01…2026MM11 | GeregistreerdeOverlast_1, Gemeentenaam_2, SoortRegio_3 |
| 47025NED | Misdrijven en aangiften per regio | Perkwartaal, 2012-2026 | 0.1M | SoortMisdrijf 59; RegioS 12; Perioden 188 2012MM01…2026MM06 | GeregistreerdeMisdrijven_1, Aangiften_2, Internetaangiften_3, Ophelderingen_4, Ophelderingen_5 (%) |

**Which table**: gemeente/provincie/eenheid/landsdeel → 47013 (crime), 47021 (overlast), 47008 (reactietijd);
woonplaats → 47015; wijk/buurt → 47022 (months) / 47018 (years) and 47024 (overlast); ophelderingen →
47025 (eenheden + NL only). 47022 lags one month behind the others. 47002–47005 are frozen since 2018.

## Geo codes

| Prefix | Level | Example | Where |
|---|---|---|---|
| `NL01` / `NL00` | Nederland | | RegioS / WijkenEnBuurten |
| `LD01–04`, `LDG4` | landsdeel (+ West excl. G4) | `LD03` | RegioS |
| `PV20–31` | provincie | `PV26` Utrecht (PV) | RegioS |
| `GM` + 4 | gemeente (CBS code) | `GM0363` Amsterdam | RegioS, WijkenEnBuurten |
| `RE01–10` | politie-eenheid | `RE05` Amsterdam (RE) | RegioS |
| `WP` + 4 | woonplaats | `WP1182` Zwolle | Plaatsen (47015) |
| `WK` + gm + 2 | wijk | `WK0363AB` Jordaan, `WK034408` | WijkenEnBuurten |
| `BU` + gm + 4 | buurt | `BU0363AD01` Stationsplein e.o. | WijkenEnBuurten |

`..99` = niet in te delen, `GM0998` = Buitenland, `WP9999` = onbekende woonplaats. Wijk/buurt codes embed
the gemeente: `BU0599…` → `GM0599` (prefix filter `startswith(WijkenEnBuurten,'BU0599')`).

Eenheden: RE01 Noord-Nederland, RE02 Oost-Nederland, RE03 Midden-Nederland, RE04 Noord-Holland,
RE05 Amsterdam, RE06 Den Haag, RE07 Rotterdam, RE08 Zeeland-West-Brabant, RE09 Oost-Brabant, RE10 Limburg.

## SoortMisdrijf (59, same in all crime tables)

`0.0.0` total. Code = politie maatschappelijke klasse; prefix groups related types:

| Prefix | Types |
|---|---|
| 1.1 | woning (1.1.1), box/garage/schuur (1.1.2) |
| 1.2 | uit/vanaf motorvoertuigen, van motorvoertuigen, **brom/snor/fietsen (1.2.3)**, zakkenrollerij, ov. voertuigen |
| 1.3–1.6 | ongevallen weg; **geweld 1.4**: zeden, moord/doodslag, openlijk geweld, bedreiging, mishandeling, straatroof, overval; diefstal water; brand/ontploffing, overige vermogensdelicten, mensenhandel |
| 2.x | drugs/drankoverlast, vernieling, burengerucht, huisvredebreuk, **inbraak bedrijven (2.5.1)**, **winkeldiefstal (2.5.2)**, milieu (2.6.x incl. vuurwerk 2.6.9), bijzondere wetten, leefbaarheid |
| 3.x | drugshandel, mensensmokkel, wapenhandel, kinderporno/-prostitutie, onder invloed (lucht/water/weg), aantasting openbare orde, discriminatie, vreemdelingenzorg, maatsch. integriteit, **cybercrime (3.7.4)**, fraude horizontaal/verticaal/overig (3.9.x) |

Full list: `politie_crime_types` (query `"1.4"` for one group).

## Overlast (9, tables 47021/47024)

`0.0.0` total, `E33` verward persoon, `E35` jeugd, `E38` alcohol/drugs, `E41` zwervers, `F010` openbare
dronkenschap, `M061` geluidshinder horeca, `M062` geluidshinder evenement, `M22` geluidshinder overig.
These are registered *meldingen* (incidents), not misdrijven.

## Reactietijd (47008)

Prio 1 = life-threatening, norm: on site within 15 minutes. Topics: `Totaal_2` meldingen, buckets 0–15,
15–30, 30–45, 45–60, 60–120, >120 min, foutief/onbekend, and `Reactietijd0Tot15MinutenRelatief_1` (%).
Recompute the % from buckets when summing months or ranking several periods (the tools do: 100·Σ0–15/Σtotaal,
`basis` = Σtotaal); ignore gemeenten with very few meldingen (`politie_ranking` drops those below minBase, default 20).
