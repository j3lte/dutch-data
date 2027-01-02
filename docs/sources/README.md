# Sources

One page per source: what it has, its tools with their parameters, and how to call them from the command line.

The examples write `dutch-data …`. Without installing, run it as `bunx --bun @j3lte/dutch-data …` or `npx -y @j3lte/dutch-data …`.

<!-- index:start -->

| Source | What it has | Tools | API key |
|---|---|---|---|
| [CBS StatLine](cbs.md) (`cbs`) | Statistics Netherlands: any StatLine table, demographics, regions, neighbourhoods. | 13 | no |
| [Politie open data](politie.md) (`politie`) | Registered crime, overlast, response times per region; wanted/missing persons, police news, wijkagenten. | 25 | no |
| [Tweede Kamer open data](tk.md) (`tk`) | Dutch House of Representatives: members, parties, votes, motions, documents, debates, agenda. | 32 | no |
| [Open Data van de Rechtspraak](rechtspraak.md) (`rechtspraak`) | Published Dutch court rulings: search, counts, full text, appeal chains, judges. | 9 | no |
| [Basiswettenbestand (wetten.overheid.nl)](wetten.md) (`wetten`) | Dutch national laws and regulations (BWB): find a law, read its artikelen as in force on a date. | 3 | no |
| [Rijkswaterstaat](rws.md) (`rws`) | Rijkswaterstaat: water levels, discharges and forecasts; road accidents (BRON); roads, assets, waterways and closures. | 10 | no |
| [NDW (Nationaal Dataportaal Wegverkeer)](ndw.md) (`ndw`) | NDW: traffic jams, accidents and roadworks on Dutch roads now; bridge openings; matrix signs; EV charging points. | 5 | no |
| [RDW](rdw.md) (`rdw`) | RDW: vehicles by kenteken, fleet counts, APK history and recalls, parking. | 5 | optional |
| [PDOK (Kadaster: BAG addresses and buildings, kadastrale percelen)](pdok.md) (`pdok`) | PDOK: addresses and buildings (BAG: bouwjaar, oppervlakte), kadastrale percelen, which gemeente/wijk/buurt a point lies in. | 4 | no |
| [Luchtmeetnet](lucht.md) (`lucht`) | Luchtmeetnet: air quality now (NO2, PM10, PM2.5, O3, LKI), hourly series and forecast per station or place. | 4 | no |
| [KNMI (klimatologie: daggegevens, uurgegevens, neerslagstations)](knmi.md) (`knmi`) | KNMI weather history: daily and hourly temperature, rain, sun, wind, pressure and more per weather station, daily rain of ~310 rain gauges, nearest station to a place. | 5 | no |
| [TenderNed (public tenders)](tenderned.md) (`tenderned`) | TenderNed public tenders (aanbestedingen): search and count publications by buyer, CPV, type, procedure and period, one publication with documents and winners, buyer ids. | 4 | no |
| [Officiële bekendmakingen (KOOP)](bekendmakingen.md) (`bekendmakingen`) | Officiële bekendmakingen: permits, besluiten and regelingen in the seven bladen (Gemeenteblad, Provinciaal blad, Waterschapsblad, Staatscourant, Staatsblad, …), by place, organisatie and rubriek. | 2 | no |
| [Raadsinformatie (OpenBesluitvorming)](raad.md) (`raad`) | Council documents of gemeenten, provincies and waterschappen: agendas, raadsvoorstellen, moties, minutes and transcripts, and which councils take part and how current they are. | 3 | no |
| [Algoritmeregister (government algorithms)](algoritmes.md) (`algoritmes`) | Algoritmeregister: algorithms and AI systems registered by Dutch government bodies, by organisation, type, ministry, policy area, impact assessment and supplier; one record with purpose, legal basis, risks and oversight. | 2 | no |
| [Rijksfinanciën (rijksbegroting and subsidies)](rijksfin.md) (`rijksfin`) | Rijksbegroting per hoofdstuk and artikel (ontwerpbegroting vs jaarverslag, x € 1 000) and financiële instrumenten: who received how much (subsidies, bijdragen, leningen) per ontvanger, regeling, hoofdstuk, artikel. | 2 | no |
| [Woo documents (open.overheid.nl)](woo.md) (`woo`) | Documents government bodies published under the Wet open overheid: Woo decisions, reports, advice, covenants and letters, with their text. | 2 | no |
| [DUO Onderwijsdata (education)](duo.md) (`duo`) | Dutch schools with addresses, pupil numbers, school advice and final tests, exam pass rates, mbo/hbo/wo students and graduates, and every DUO open education table. | 5 | no |
| [RIVM StatLine](rivm.md) (`rivm`) | RIVM health figures: health and lifestyle per neighbourhood, vaccination uptake, deaths and life expectancy, care costs. | 4 | no |
| [Kiesraad (election results)](kiesraad.md) (`kiesraad`) | Dutch election and referendum results since 1918 per gemeente, provincie and waterschap, candidate votes, and votes per polling station. | 5 | no |
| [Rijksdienst voor het Cultureel Erfgoed (monuments)](rce.md) (`rce`) | Rijksmonumenten (Dutch national monuments): what is listed at an address or number, search by place, function or architect, and counts. | 3 | no |
| [Register van Overheidsorganisaties](roo.md) (`roo`) | Dutch government organisations: names, codes (KvK, OIN), addresses, contact, Woo index, and mergers or renames. | 3 | no |
| [CBG (registered medicines)](cbg.md) (`cbg`) | Medicines registered in the Netherlands: substances, excipients, holder, prescription status, leaflet and SmPC links. | 2 | no |
| [Omgevingswet (DSO) and Ruimtelijke plannen](dso.md) (`dso`) | Building and planning rules at an address: omgevingsplan, verordeningen, drafts ter inzage and old bestemmingsplannen. | 4 | required |
| [Kadaster (BAG history)](kadaster.md) (`kadaster`) | History of addresses, buildings and streets in the BAG: earlier area, use, status and names, splits, demolitions. | 1 | required |
| [BRO (ondergrond)](bodem.md) (`bodem`) | BRO subsurface: soil map, groundwater depth and the height of the ground, a building or a tree at a point, CPTs (sonderingen) with cone resistance, friction and, where measured, electrical conductivity over depth, drillings with layers, groundwater levels, electrical resistance of the ground along wells, TNO's 3D model GeoTOP, hydraulic conductivity per layer (REGIS II), and download links of the AHN point cloud. | 9 | no |
| [data.overheid.nl](overheid.md) (`overheid`) | Which government source/API answers a data need; query Socrata/ArcGIS/OGC/WFS/CSV datasets. | 8 | no |
| [Boundary maps](map.md) (`dutch_data_map`) | Boundary map of the Netherlands (kaart, grenzen) as GeoJSON or TopoJSON: returns a direct download URL, never the file. | 1 | no |

## Tools

| Tool | What it does |
|---|---|
| [`dutch_data_sources`](#dutch_data_sources) | Status of this server |

A boolean flag takes no value: `--<flag>` switches it on, `--no-<flag>` off.

### `dutch_data_sources`

About this server itself: which sources it has, which are enabled and which miss an API key. Holds no data: never a first step for a question about the Netherlands. For that, find the source's own tool and call it; if no source fits, overheid_route (when listed).

```text
dutch-data sources [flags]
```

| Parameter | CLI flag | Type | Default | Description |
|---|---|---|---|---|
| `details` | `--details` | boolean |  | Add licence, homepage, keys, cache. |

<!-- index:end -->
