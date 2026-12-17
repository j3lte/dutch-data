# Key tables (verified 2026-12-15)

Find others with `cbs_search_tables`; always call `cbs_table_info` before querying — dimensions, totals and measures
differ per table.
Total codes recur: `T001038` both sexes (`3000` men, `4000` women), `10000` all ages, `T001019` all marital
states, `T001040` herkomst total, `T001059` nationaliteit total, `T001175`/`T001638` geboorteland total.

## Population

| Table | Dims (codes) | Measures | Notes |
|---|---|---|---|
| `03759ned` Bevolking op 1 januari en gemiddeld; geslacht, leeftijd, regio (1988–) | Geslacht 3, Leeftijd 108 (single years 0–104, `22300` 105+), BurgerlijkeStaat 5, RegioS 892 (NL/LD/PV/CR/GM incl. historical), Perioden | `M000352` Bevolking op 1 januari, `M000365` Gemiddelde bevolking | age bands = sum single years (`cbs_population` ageBands); groups `GMPVxx` = gemeenten per provincie |
| `85384NED` Bevolking; geslacht, leeftijd, herkomstland, geboorteland (ouders) (2022–) | Herkomstland 266, Geboorteland 3, GeboortelandOuders 4, Leeftijd 128, BurgerlijkeStaat, Geslacht | `M000351` | NL only (no regions) |
| `85458NED` Bevolking; herkomstland, geboorteland, leeftijd, regio (2022–) | Herkomstland 65, Geboorteland 3, Leeftijd 22 (5-year), Geslacht, RegioS 404 | `M000352` | used by `cbs_origin` |
| `85644NED` Bevolking; geslacht, leeftijd, nationaliteit, regio (2014–) | Nationaliteit 65, Leeftijd 21, RegioS 483 | `M000352` | nationality ≠ herkomst |
| `83502NED` Bevolking; geslacht, leeftijd, PC4 (1998–) | Postcode 4 078 (`PC3511`), Leeftijd 21, Geslacht, Perioden (plain dimension) | `M000351` | filters `{"Postcode": "PC3511"}` |
| `85721NED` Bevolking op de eerste van de maand; geslacht, leeftijd, herkomstland | monthly | | |
| `7461bev` Bevolking; geslacht, leeftijd, burgerlijke staat (NL, long series) | | | |
| `70072ned` Regionale kerncijfers Nederland (1995–) | RegioS 785, Perioden | 289 measures (population, labour, income, housing, …) | one call for many indicators per gemeente/year |

## Population change and migration

| Table | Dims | Measures | Notes |
|---|---|---|---|
| `37259ned` Bevolkingsontwikkeling; levend geborenen, overledenen, migratie per regio (1942–) | Geslacht, RegioS 1 297, Perioden | 20: `M000352` bev. 1 jan, `D000128_2` geboren, `M000134_2` overleden, `M000167` immigratie, `M000168` emigratie (incl. adm. correcties), `M003485_1/_2` uit/naar andere gemeente, `M004453` vestigingsoverschot, `M000101_2/_3` groei (abs/‰), relatives in ‰ | used by `cbs_migration` |
| `37230ned` Bevolkingsontwikkeling; regio per maand (2002–) | RegioS 613, Perioden (months) | 15 | latest month |
| `85468NED` Immigratie en emigratie; geslacht, leeftijd, geboorteland, regio (2010–) | Geboorteland 86 (continents + countries), Leeftijd 12, RegioS 520 | `M000167`, `M000168`, `M000244` saldo, adm. opnemingen/afvoeringen | `cbs_migration_by_country` |
| `85451NED` Immi- en emigratie; geslacht, leeftijd, nationaliteit, regio (2010–) | Nationaliteit 67 | same 6 | `cbs_migration_by_country` by `"nationaliteit"` |
| `85484NED` Immi- en emigratie; per maand, geslacht, herkomstland, geboorteland | Herkomstland 269, months | same 6 | |
| `85671NED` Migratie; land vertrek/bestemming, geboorteland, geslacht | | | |
| `84809NED` / `84808NED` Immigranten (niet-)EU/EFTA; migratiemotief | | | arbeid/asiel/gezin/studie |

## Wijken en buurten (one table per year)

| Table | Year | Notes |
|---|---|---|
| `86358NED` | 2026 | 122 measures defined, many still empty (population, households, area only); 65+ split into `53950` 65–80 + 80+ |
| `86165NED` | 2025 | housing, WOZ, uitkeringen filled |
| `85984NED` | 2024 | income (`M000224` gem. inkomen per inwoner, `M000222` gem. gestandaardiseerd inkomen) |
| `85618NED` … `84286NED` | 2023 … 2018 | |

Dim `WijkenEnBuurten` (GeoDetail, ~18 600 codes): `NL00`, `GM….`, `WK……`, `BU……..` of that year's indeling.
Measure ids are stable across years (`T001036` inwoners, `M001642` WOZ, `M000297` woningvoorraad), but sets differ.
Counts at wijk/buurt level are rounded to 5. Duplicate titles exist in herkomst groups → column keys get the group
prefix (`herkomstland_nederland` vs `geboren_in_nederland_nederland`).

## Other themes (ids and periods from `cbs_search_tables`, 2026-12-15 — call `cbs_table_info` for dims before querying)

Starting points beyond demographics. CBS search is weak for some topics (query `"rechtspraak zaken"` returns hotel
tables), so start from these ids and use `cbs_search_tables` for variants (includeDiscontinued true adds
discontinued tables; deep true also searches descriptions).

| Theme | Table | Periods |
|---|---|---|
| Werkloosheid, arbeidsdeelname (NL, monthly) | `80590ned` Arbeidsdeelname en werkloosheid per maand | 2003-01 – 2026-10 |
| Arbeidsdeelname per gemeente/regio | `86271NED` Arbeidsdeelname; regionale indeling 2025 | 2013–2025 |
| Inkomen huishoudens per regio | `86380NED` Inkomen van huishoudens; huishoudenskenmerken, regio (indeling 2026) | 2011–2025 |
| Inflatie (CPI) | `86141NED` Consumentenprijzen; CPI 2025=100, index en mutaties | 2009-12 – 2026-11 |
| Huizenprijzen | `85773NED` Bestaande koopwoningen; verkoopprijzen (monthly) · `85792NED` per regio (quarterly) | 1995 – 2026 |
| Woningvoorraad | `86079NED` Woningvoorraad; kenmerken woning en bewoning, regio · `85035NED` woningtype, regio | 2015–2025 · 2021–2026 |
| Economie (bbp) | `85879NED` Bbp, productie en bestedingen; kwartalen, waarden · `85880NED` mutaties | 1995 – 2026 KwIII |
| Overheidsfinanciën | `84118NED` Saldo en schuld; overheidssectoren | 1995 – 2026 KwII |
| Faillissementen | `82242NED` kerncijfers (monthly) · `82522NED` per regio | 1981 / 2009 – 2026-11 |
| Bedrijven | `81578NED` Vestigingen van bedrijven; bedrijfstak, regio | 2007–2026 |
| Uitkeringen | `86328NED` Personen met een uitkering; soort uitkering, wijken en buurten 2026 | 2026-06 |
| Gezondheid, leefstijl, doodsoorzaken | `81628NED` kerncijfers · `7052_95` belangrijke doodsoorzaken | 2001–2026 · 1950–2025 |
| Verkeersdoden | `71936ned` wijze van deelname · `71426ned` per provincie | 1996–2025 |
| Onderwijs (diploma's) | `85702NED` Gediplomeerden; onderwijssoort, woonregio | 2011/'12 – 2024/'25 |
| Energieverbruik woningen | `81528NED` woningtype en regio's · `86333NED` wijken en buurten 2025 | 2010–2025 |
| Slachtofferschap (survey, incl. niet-aangegeven) | `85146NED` Veiligheidsmonitor; kerncijfers, regio · `85322NED` traditionele / `85472NED` online criminaliteit | 2021, 2023, 2025 |
| Verdachten | `85655NED` Verdachten; delict, leeftijd, geslacht en woongemeente | 2010–2025 |
| Strafzaken: vervolging en berechting | `85812NED` Vervolging en berechting misdrijven; persoonskenmerken (OM-afdoening, rechter-uitspraak) | 2001–2023 |
| Rechtspraak, all case types | `70229ned` Rechtspraak; kerncijfers — **discontinued 2016** | 1995–2016 |

Registered crime per buurt/gemeente is not CBS's own series: use the `politie-data` skill (Politie catalog on dataderden).

## Region classifications

| Table | Use |
|---|---|
| `86247NED` Gebieden in Nederland 2026 (`86059NED` 2025, …; `86438NED` 2027 is preliminary) | per gemeente: code+naam of provincie, COROP(+sub/plus), landsdeel, GGD, veiligheidsregio, politie-eenheid (`RE`), arbeidsmarktregio, jeugdregio, RES-regio, zorgkantoor, KvK, ressort/arrondissement, landbouwgebied, gemeentegrootte, stedelijkheid, inwonertal. `cbs_region` |

## Other catalogs

`dataderden.cbs.nl` hosts third-party catalogs (e.g. `Politie`: `47013NED` misdrijven per gemeente, `47018NED`
per wijk/buurt …). The tools read them like any other table (`cbs_table_info` table `"47013NED"`, `cbs_query` table `"47013NED"`,
region `"Amsterdam"`).
For police questions prefer the `politie-data` skill.
