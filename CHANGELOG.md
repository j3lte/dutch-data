# @j3lte/dutch-data

## 0.17.1

### Patch Changes

- [#249](https://github.com/j3lte/dutch-data/pull/249) [`488c3ee`](https://github.com/j3lte/dutch-data/commit/488c3ee784dca5f5c04777eab8a5887368ceab50) - Damaged answers are errors in more places, where they were read as "none" or as the whole list: the documents of the Omgevingswet at a place (`dso_documents`, `dso_rules`, `dso_zoning`), wijkagenten, the speakers in `tk_video`, the files in `woo_document`, the BAG object in `pdok_address`, the fields of an ArcGIS layer and `lucht_forecast`. `politie_neighbourhood_profile` says so when it could not get the wijkagenten.

## 0.17.0

### Minor Changes

- [#246](https://github.com/j3lte/dutch-data/pull/246) [`9b4784c`](https://github.com/j3lte/dutch-data/commit/9b4784ca80962a3ae2db8c38cf85cd01ee638c68) - `cbs_query` can give a selection of a CBS table as a CSV file: on a self-hosted server with download links, `asFile` answers with the first rows and a temporary link for the user (at most 500,000 values and 12 MB).
  A question that is too large says how to get the rows as a file, and the README shows how to make a CSV with the CLI.

### Patch Changes

- [#248](https://github.com/j3lte/dutch-data/pull/248) [`2300139`](https://github.com/j3lte/dutch-data/commit/2300139c978e021e40676ff84a36d28c449af05f) - A damaged answer is an error now, and no longer "none" or 0: when a source leaves out its rows or its count, the tool says so and nothing of it is stored. An empty result that the source did send stays a normal answer.
  When a connection breaks halfway through an answer, most tools try the request again.
  `tk_raw` returns the entity when a path leads to one (`FractieZetelPersoon/<guid>/Persoon`); it was a refused query, or an empty list with a `top` of 250 or more.

- [#248](https://github.com/j3lte/dutch-data/pull/248) [`2300139`](https://github.com/j3lte/dutch-data/commit/2300139c978e021e40676ff84a36d28c449af05f) - "Bergen (NH)" and "Bergen (L)" now name one gemeente, also where a source writes "(NH.)" or "(LI)". In the Politie tools "Bergen (NH)" is the gemeente; add level `woonplaats` for the town.
  A province in brackets is taken at its word: "Rijswijk (NB)" no longer becomes Rijswijk in Zuid-Holland.
  `bodem_cpt` names the nearest conductivity readings when the depth you ask has none.

## 0.16.0

### Minor Changes

- [#243](https://github.com/j3lte/dutch-data/pull/243) [`a783480`](https://github.com/j3lte/dutch-data/commit/a7834803c5e851a22b974d83c56afe900d41b547) - `bodem_cpt` also gives the cone resistance, local friction and friction ratio of a CPT per depth step (`sondeerwaarden`), next to the electrical conductivity. `ookGemeten` no longer lists these three.
  `bodem_cpt` and `bodem_nearby` give the DINOloket page where a person can view a CPT (`pagina`).
  When a conductivity table has readings of exactly 0, every row now has `nulwaarden`.

### Patch Changes

- [#245](https://github.com/j3lte/dutch-data/pull/245) [`99f9448`](https://github.com/j3lte/dutch-data/commit/99f9448f33811a58eddbc3ae48d04b9a28920fdf) - Find veiligheidsregio's, GGD regions, politie-eenheden and arbeidsmarktregio's again. Early in the year CBS lists a
  partly filled "Gebieden in Nederland" for that year; the newest complete table is now used unless you ask for a year.

- [#241](https://github.com/j3lte/dutch-data/pull/241) [`2324201`](https://github.com/j3lte/dutch-data/commit/2324201d54814b3bca79e1f4e14ba9b9735387bf) - When a period is too long for `knmi_daily` or `knmi_hourly`, the error now gives a link to KNMI's own CSV of it for named stations, so the data can still be downloaded as a file.

- [#244](https://github.com/j3lte/dutch-data/pull/244) [`34859ca`](https://github.com/j3lte/dutch-data/commit/34859ca325a8af6d8a454472c9090e68340e9da1) - Questions that ask very many values of a CBS or police table now get a clear answer that says how to ask for less, with numbers that fit. There is a limit on the number of values in one answer (200,000, rows x measures); ordinary questions still work, and the mean age per gemeente works for up to 33 years in one call.

## 0.15.0

### Minor Changes

- [#234](https://github.com/j3lte/dutch-data/pull/234) [`e0fd9a3`](https://github.com/j3lte/dutch-data/commit/e0fd9a3e59f5fe52d56d5f821494d63bcd3ea692) - Electrical conductivity of the ground (elektrische geleidbaarheid), as measured in CPTs: `bodem_nearby` finds the CPTs that have it (`geleidbaarheid=true`, up to 50 km) and names the nearest one when the circle is empty, and the new tool `bodem_cpt` gives it per depth step in S/m, with levels in m NAP.

- [#236](https://github.com/j3lte/dutch-data/pull/236) [`62e8b9a`](https://github.com/j3lte/dutch-data/commit/62e8b9aa5a822c74d264417ff579c873eb796cf3) - New tool `bodem_resistivity`: the electrical resistance of the ground along groundwater wells, which can show where the groundwater turns salt, from the BRO's formation resistance dossiers (FRD).
  
  - Find the dossiers near a place, or read one: the latest value per depth and its course over time.
  - `bodem_nearby` with `soort=put` names the dossiers in its circle.
  - Not hydraulic conductivity. Few wells have a dossier.

- [#237](https://github.com/j3lte/dutch-data/pull/237) [`481e71a`](https://github.com/j3lte/dutch-data/commit/481e71ac40ca5dc6935a322a07da2709e84945e7) - New source `kadaster` with the tool `kadaster_history`: what an address, home, building or street was before, from the BAG API of the Kadaster (free key `KADASTER_BAG_API_KEY`). It gives the dates on which area, use, status or name changed, the state on a date, a split or merged home, and what stands on the place of a demolished building. Also: the server instructions stay under their limit with only one of the keys set.

- [#235](https://github.com/j3lte/dutch-data/pull/235) [`8f63007`](https://github.com/j3lte/dutch-data/commit/8f630076e4264b1f26984b5f8813764a3fa24f8b) - New tool `bodem_regis`: how well water flows through the layers under an address or point, from TNO's model REGIS II. Per layer the depth, horizontal and vertical hydraulic conductivity, kD and resistance, and why a value is missing. It names TNO's terms in every answer.

### Patch Changes

- [#232](https://github.com/j3lte/dutch-data/pull/232) [`467ad33`](https://github.com/j3lte/dutch-data/commit/467ad33d5a5c89ac187e9831d7dac088844f4ea7) - `overheid_get` now also reads text and CSV from servers that refused it with HTTP 406 because they have no JSON at that address.

- [#231](https://github.com/j3lte/dutch-data/pull/231) [`db88abb`](https://github.com/j3lte/dutch-data/commit/db88abb65cdca3aea6b7eb86a77b6954bd553942) - `wetten_search` starts renewing its local index at the first use on 1 January and 1 July, when many new laws take effect. Before, that could start up to a day later.

## 0.14.0

### Minor Changes

- [#223](https://github.com/j3lte/dutch-data/pull/223) [`6bedab7`](https://github.com/j3lte/dutch-data/commit/6bedab72ef086fb0d86fc01b54d756e92f75fe6e) - New tool `bodem_pointcloud`: the official download links of the AHN laser points (LAZ) for an address or point, per AHN version (AHN2 to AHN6), with size, flight years and licence. It gives links only and never downloads a file. `overheid_route` sends questions about the AHN point cloud there.

- [#221](https://github.com/j3lte/dutch-data/pull/221) [`093346f`](https://github.com/j3lte/dutch-data/commit/093346fe92adc5b66062e1a7df1e05daaf34f3dc) - `bodem_place` now also tells how high a building or tree is at a point: the new block `oppervlak` gives the surface in m NAP and the height above ground (AHN surface model, one cell of 0.5 m). `overheid_route` sends such questions there.

## 0.13.3

### Patch Changes

- [#216](https://github.com/j3lte/dutch-data/pull/216) [`030b2ce`](https://github.com/j3lte/dutch-data/commit/030b2ce749768f59bd238d99cafe98074aa31627) - Refuse data that is nested too deeply, and results that grow too large, with a clear message. Error messages no longer hold broken characters where a text was cut in the middle of an emoji.

## 0.13.2

### Patch Changes

- [#214](https://github.com/j3lte/dutch-data/pull/214) [`9e62eb5`](https://github.com/j3lte/dutch-data/commit/9e62eb5d8231bc7571760473521ae3638c571c0d) - `dso_text` finds an article or lid named with its number and heading, such as "art. 4.2 Bouwregels" or "Artikel 4 Centrum lid 2". "art.4" without a space works too.

- [#212](https://github.com/j3lte/dutch-data/pull/212) [`adbf92f`](https://github.com/j3lte/dutch-data/commit/adbf92f361ff4f3654642d5fde66d089b8ed2437) - `bodem_nearby` now says that the dates of a groundwater well series (`eersteMeting`, `laatsteMeting`), and so `loopt` and `reeksVanaf`, also count control measurements and rejected or undecided values. The levels in `bodem_groundwater` can therefore start later, end earlier or be absent ([#209](https://github.com/j3lte/dutch-data/issues/209)).

- [#215](https://github.com/j3lte/dutch-data/pull/215) [`2b07fca`](https://github.com/j3lte/dutch-data/commit/2b07fca7994183c9acb9fea96a4974f5b2bd19f8) - A field with the rare name `__proto__` in data from a source is no longer left out of a result. In TOON, the object around it could also show as null. `overheid_query` treats a row that lacks a field named `constructor` or `__proto__` as empty there when it filters, sorts or adds up.

- [#211](https://github.com/j3lte/dutch-data/pull/211) [`2d351da`](https://github.com/j3lte/dutch-data/commit/2d351da26b1bde4a38863ff02859e5f00778c81a) - A result with half an emoji in it, for example where a long text was cut off, no longer fails with `Internal error while running the tool.` The broken character is shown as `�`.

## 0.13.1

### Patch Changes

- [#205](https://github.com/j3lte/dutch-data/pull/205) [`995c9ef`](https://github.com/j3lte/dutch-data/commit/995c9ef66cc5cccd8119a48edc654e56a0ee86ac) - A map server (WFS or WMS) that refuses a request with an error status now shows its own explanation instead of the start of the raw XML ([#202](https://github.com/j3lte/dutch-data/issues/202)). `overheid_query` refuses a filter without a column name as input, and accepts an order with a line break in it.

- [#203](https://github.com/j3lte/dutch-data/pull/203) [`543ece1`](https://github.com/j3lte/dutch-data/commit/543ece134c4f8083ab45ffbb8b42b196df38c397) - `dso_text`:
  
  - says when the rules of an old plan could not be read, or only in part, with the plan's link, not that an article does not exist
  - finds references such as "artikel 4.2 onder a", or "artikel 4 lid 2" in old plans
  - names leden by their article, and says it does not read the toelichting

- [#199](https://github.com/j3lte/dutch-data/pull/199) [`9402e98`](https://github.com/j3lte/dutch-data/commit/9402e9872fc3dd221d10f992516847f3a7e83f32) - - `bodem_nearby` with `soort=put` gives `lat` and `lon` for every well ([#197](https://github.com/j3lte/dutch-data/issues/197)).
  - Well series without measurement dates are now listed last, named in a note, and counted in `zonderMeetdatum` instead of `nietMeerLopend` ([#198](https://github.com/j3lte/dutch-data/issues/198)); `bodem_groundwater` says it too when such a series is empty.

- [#207](https://github.com/j3lte/dutch-data/pull/207) [`a98ebba`](https://github.com/j3lte/dutch-data/commit/a98ebba8b6f77932b52d603dadb9e4b5a3c77769) - - Laws, stenograms, rulings and other long documents are read in one pass; their text stays the same.
  - `overheid_query` refuses a CSV file with more columns than a spreadsheet holds (16 384), and says so when it stopped at rows with far fewer fields than the header.

- [#206](https://github.com/j3lte/dutch-data/pull/206) [`dcd8f2e`](https://github.com/j3lte/dutch-data/commit/dcd8f2ea17d3059f9c0d7de54a9adeb012d29fe2) - Rows that together would make a very large table of mostly empty cells are shown as the source sent them. Until now every row got every field. Ordinary tables do not change.

- [#200](https://github.com/j3lte/dutch-data/pull/200) [`8daaa5d`](https://github.com/j3lte/dutch-data/commit/8daaa5d3f51123e9eb117153bd309c7081970287) - `overheid_query` reads more map services:
  
  - rows from ArcGIS WFS servers no longer fail, and a WFS refusal sent with HTTP 200 shows the server's message
  - `point` no longer asks which map to read when a preview link with `maxFeatures` is the same service

## 0.13.0

### Minor Changes

- [#190](https://github.com/j3lte/dutch-data/pull/190) [`1133c3d`](https://github.com/j3lte/dutch-data/commit/1133c3da84a9ebd319a091799291e8eefc7ce259) - New tool `bodem_geotop` (experimental): the layers of clay, peat and sand under an address or point from TNO's 3D model
  GeoTOP, with depths, geological units and chances. A model, not a measurement. The national register lists it as
  CC0; the file refers to dinoloket.nl (personal, non-commercial use, otherwise permission of TNO). Docs name both.

- [#188](https://github.com/j3lte/dutch-data/pull/188) [`5e1321c`](https://github.com/j3lte/dutch-data/commit/5e1321c4ce5d43602e5476f67be5ababd750f426) - New source BRO (ondergrond): soil map, groundwater depth and ground height at a point (`bodem_place`), drillings with
  layers, CPTs and measured groundwater levels nearby, and a `bodem` skill. No key needed. The server now also
  tells the model to go straight to a source's own tool, not to the overview (`dutch_data_sources`) first.

- [#187](https://github.com/j3lte/dutch-data/pull/187) [`cb88641`](https://github.com/j3lte/dutch-data/commit/cb88641bc2cd619d11a75e71f508ffa549dc1f23) - `overheid_query` has `point`: the value of a map layer (WMS) at one address, `lat,lon` or RD point, such as heat,
  noise or flood depth. Datasets that are only a map now point to it, in errors and in
  `overheid_route`, which gives a ready call for heat and noise ([#179](https://github.com/j3lte/dutch-data/issues/179)).

### Patch Changes

- [#182](https://github.com/j3lte/dutch-data/pull/182) [`8b91c3c`](https://github.com/j3lte/dutch-data/commit/8b91c3c030a8c98dfad980c46733b0d2dd865f1f) - - `overheid_route` understands English questions on the main topic of every source.
  - CLI: `--flag true|false` is now an error instead of becoming search text; `--help` shows `--flag / --no-flag`.
  - `rechtspraak_ruling`/`_search`: `vindplaatsen` no longer names annotators.
  - `knmi_rain`: the rain gauges run up to about a month behind.

- [#193](https://github.com/j3lte/dutch-data/pull/193) [`a752cc2`](https://github.com/j3lte/dutch-data/commit/a752cc2501a5a6ba0ccade799bb6e257fdd0c755) - `rce_count` with `per=functie` no longer fails with "the register answered … twice" for some filters, such as an architect.

- [#186](https://github.com/j3lte/dutch-data/pull/186) [`4e5e079`](https://github.com/j3lte/dutch-data/commit/4e5e07964140bc38200f2ec84e413fbb1ca309cf) - KNMI tools no longer report "no data" when KNMI answers without rows during a fault: they return an error or a note naming the station or gauge, leave the affected periods out of summaries and ask again after 5 minutes.

- [#187](https://github.com/j3lte/dutch-data/pull/187) [`cb88641`](https://github.com/j3lte/dutch-data/commit/cb88641bc2cd619d11a75e71f508ffa549dc1f23) - `overheid_query` reads the CSV of a dataset also when its record lists another file, such as a ZIP, first.

- [#180](https://github.com/j3lte/dutch-data/pull/180) [`8ce043e`](https://github.com/j3lte/dutch-data/commit/8ce043e8995e2316e0e6e15f88c2c42092661fc4) - `overheid_route` and `overheid_search_datasets` now offer the nationwide PDOK OGC APIs (`pdok`). Catalog links to
  retired services (geodata.nationaalgeoregister.nl, drone no-fly zones) are no longer offered: `overheid_dataset` and
  `overheid_query` use the PDOK API with the same title, or say the service is gone ([#177](https://github.com/j3lte/dutch-data/issues/177)).

- [#189](https://github.com/j3lte/dutch-data/pull/189) [`f92d201`](https://github.com/j3lte/dutch-data/commit/f92d201f233ba62eb06a3ceae60c127b0788dbd9) - - `overheid_route` finds the right source for open data of a named body, money from the state and noise nuisance (trains, planes, neighbours), and searches a map by its topic, without the address.
  - `overheid_query` with `point` warns about a newer version of the map in more cases, and names the rows of a dataset whose map fails.

- [#185](https://github.com/j3lte/dutch-data/pull/185) [`de2c188`](https://github.com/j3lte/dutch-data/commit/de2c1886c6ab5e67ea4b1ae081355eeab1bcbe41) - - `overheid_route` counts each word of your question once per source, so a source no longer wins by listing more spellings.

## 0.12.0

### Minor Changes

- [#171](https://github.com/j3lte/dutch-data/pull/171) [`e687cff`](https://github.com/j3lte/dutch-data/commit/e687cffb84cd31026a751036366aa4b79f935cba) - New source Omgevingswet: omgevingsplan, verordeningen, drafts and old bestemmingsplannen at an address, with
  `dso_documents`, `dso_rules`, `dso_zoning`, `dso_text` and an `omgevingswet` skill. It needs a free key per API.

- [#172](https://github.com/j3lte/dutch-data/pull/172) [`6ae703a`](https://github.com/j3lte/dutch-data/commit/6ae703a467d82e3c7bb660cd4e5676396ff76a89) - Documentation: every source has its own page in `docs/sources/`, with example questions, sample answers, known limits, and each tool's parameters and CLI flags. The README now has one table of sources. The npm package includes `docs/`. `--help` shows an optional argument as `[<name>]`.

- [#167](https://github.com/j3lte/dutch-data/pull/167) [`c234171`](https://github.com/j3lte/dutch-data/commit/c234171c8cf9b2a52356e2a7a08597922b0f0ddd) - API keys: a tool that needs a key stays hidden without it, and `dutch_data_sources` says what it unlocks and where to request it. Set keys in the environment, the plugin's settings, an `--env-file`, or name keys a proxy adds in `KEYS_FROM_PROXY`. The README has a new section, "API keys". For a too large reply, `overheid_get` on a server now gives the URL to open, not only a CLI command.

- [#169](https://github.com/j3lte/dutch-data/pull/169) [`913c3e2`](https://github.com/j3lte/dutch-data/commit/913c3e2fd327a476a6994be8cd8763d132f22cec) - Self-hosted server: with the new `PUBLIC_URL`, a tool can answer with a temporary download link for a document that is too large for an answer. The server fetches it with its own API key. A link works for 15 minutes and 5 downloads, without your bearer token. Off by default; no tool makes links yet. Also new: on `SIGTERM` the server ends within 5 seconds, even when a client stopped reading.

## 0.11.2

### Patch Changes

- [#164](https://github.com/j3lte/dutch-data/pull/164) [`655e49c`](https://github.com/j3lte/dutch-data/commit/655e49c04006ea2e7d2ed48f415b2ac6fb47c639) - `overheid_query` uses the WFS layer that a dataset record names, so most RIVM, Rijkswaterstaat and provincial maps work
  without `layer`; when a record names several, only those are listed. A `layer` that fits several layers is an error, no
  longer the first match. Noise action plans on haleconnect.com can be read, and so can the first 1,000 rows of RIVM maps
  that gave HTTP 400. The `rivm` skill points to RIVM's environment maps.

## 0.11.1

### Patch Changes

- [#160](https://github.com/j3lte/dutch-data/pull/160) [`c283721`](https://github.com/j3lte/dutch-data/commit/c2837211199ab8b84ffca43981819d1b49ceb5d4) - `wetten_search`: the link of an `in_tekst` hit now opens the version named in `versie`, not a later correction of the same date. For a corrected version (`_1` and up) stored by an earlier release, the link still opens the newest correction, and the result says so.

## 0.11.0

### Minor Changes

- [#153](https://github.com/j3lte/dutch-data/pull/153) [`706999e`](https://github.com/j3lte/dutch-data/commit/706999ef6fca1d021bed8588c229565fcc99dfae) - A citation keeps pointing to the version that was read. `wetten_text` returns `versie` and `opgehaald_op` (when that version was last checked at the source), and links from `wetten_text` and `wetten_search` now name that version, so a later amendment or correction does not change what they open. A pasted link with `&z=` reads back that same version.

- [#156](https://github.com/j3lte/dutch-data/pull/156) [`2a95299`](https://github.com/j3lte/dutch-data/commit/2a952996365aa0d70cc64c8fbd366d50681499d1) - `rdw_parking` says where areas are: lat/lon for paid and permit zones, garages and P+R (`locatie`).
  `vorm: true` adds zone shapes (WKT), `zoek` narrows to an id or name. For a gemeente without paid zones it says so, and
  which other usage codes the gemeente registers.

- [#157](https://github.com/j3lte/dutch-data/pull/157) [`a07f3d3`](https://github.com/j3lte/dutch-data/commit/a07f3d3bde3818ab41f44d90e977c28c970f45b3) - New tool `rdw_parking_now`: free spaces and occupancy right now in the parking garages, P+R and lots of a gemeente, from RDW (experimental).
  
  - Totals per kind and per facility, each with the time it was measured
  - Says which garages and P+R publish no live data

### Patch Changes

- [#155](https://github.com/j3lte/dutch-data/pull/155) [`5aa7b1b`](https://github.com/j3lte/dutch-data/commit/5aa7b1bdde16752ae75f584216176eab5b6f1238) - `rdw_parking` now lists garages that gemeenten register as general parking or under a municipal company, and P+R areas
  registered that way, merges double registrations (`ookAls`) and lists unclear areas apart. Gemeenten with a short id
  (Almere, 34) no longer get operators' garages of others (344, Utrecht). In `rdw_fleet_count`, `_` and `%` in a model
  name are plain characters.

## 0.10.1

### Patch Changes

- [#147](https://github.com/j3lte/dutch-data/pull/147) [`14d0a50`](https://github.com/j3lte/dutch-data/commit/14d0a50aa1b603ef0dd370783b11b33141800e13) - Results say more often what a source cannot show: `rechtspraak_search` counts the rulings without a summary that its text filter can miss, and empty `woo_search` and `raad_search` answers say that the source is not complete. `politie_ranking` and `politie_trend` now say that registered crime is not actual crime.

## 0.10.0

### Minor Changes

- [#141](https://github.com/j3lte/dutch-data/pull/141) [`45f112d`](https://github.com/j3lte/dutch-data/commit/45f112daf9ab0a229f50b948bd93e9777304d24e) - `kiesraad_municipalities` counts the gemeenten per biggest list, and `grootste` keeps those where one party is the
  biggest. Parameters that take a comma list now accept a JSON list too.

- [#144](https://github.com/j3lte/dutch-data/pull/144) [`162e677`](https://github.com/j3lte/dutch-data/commit/162e67773f1c7dfae34609366e3a153b2a3d64f8) - EV charging points from NDW: `ndw_charging`.
  
  - Free connectors and power per location, in a gemeente, wijk or buurt, near an address or in a bbox
  - Filters: `minKw` (fast chargers) and `alleenVrij`

### Patch Changes

- [#141](https://github.com/j3lte/dutch-data/pull/141) [`45f112d`](https://github.com/j3lte/dutch-data/commit/45f112daf9ab0a229f50b948bd93e9777304d24e) - Laws, court rulings and council papers.
  
  - `wetten_text` and `wetten_search` read annexes (bijlagen), long articles and tables whole; searching stored laws is much faster
  - `rechtspraak_*`: courts abolished in 2013 count for the years they existed
  - `raad_document` with `zoek` finds words spread over neighbouring parts of a meeting

- [#141](https://github.com/j3lte/dutch-data/pull/141) [`45f112d`](https://github.com/j3lte/dutch-data/commit/45f112daf9ab0a229f50b948bd93e9777304d24e) - Medicines, tenders and official announcements.
  
  - `cbg_search` and `cbg_medicine`: combinations such as 5/10 mg are found however they are written; more hidden alcohol is seen
  - `tenderned_tender` shows the current state of a procedure (`actueel`): a moved closing date, an award or a termination
  - `bekendmakingen_search`: "gemeente Den Haag" works, and `bij` names the place used

- [#141](https://github.com/j3lte/dutch-data/pull/141) [`45f112d`](https://github.com/j3lte/dutch-data/commit/45f112daf9ab0a229f50b948bd93e9777304d24e) - data.overheid.nl: `overheid_query` counts and sums right on more servers.
  
  - `gebied` with `count` counts what lies inside the boundary, not the rectangle around it
  - Repeated pages are not counted twice; a partial count says so
  - CSV files: Dutch number notation, dates and character sets are read correctly; an unknown field is refused

- [#141](https://github.com/j3lte/dutch-data/pull/141) [`45f112d`](https://github.com/j3lte/dutch-data/commit/45f112daf9ab0a229f50b948bd93e9777304d24e) - Tweede Kamer: better motie texts and votes.
  
  - `tk_motions`: the whole request of a motie, one row per motie, filtered pages filled up
  - Votes show declared mistakes (vergissingen); two votes on one day stand in the right order
  - Notes say when a fractie started, ended or had one member

- [#141](https://github.com/j3lte/dutch-data/pull/141) [`45f112d`](https://github.com/j3lte/dutch-data/commit/45f112daf9ab0a229f50b948bd93e9777304d24e) - More accurate CBS, police and RIVM figures.
  
  - `within` takes the gemeenten of the period asked; a merged gemeente from another provincie is no longer added
  - `politie_*`: rates per 1,000 inwoners over the same borders; rankings compare equal months
  - `cbs_*` say which newer months exist and which search hits were left out

- [#141](https://github.com/j3lte/dutch-data/pull/141) [`45f112d`](https://github.com/j3lte/dutch-data/commit/45f112daf9ab0a229f50b948bd93e9777304d24e) - Traffic, water and places.
  
  - `ndw_traffic_now`: long-running roadworks no longer count as traffic jams
  - Places such as "The Hague", "Amersfoort, Utrecht" and "Ljouwert" are found; `benadering: true` marks a place that may be another one
  - `rws_water_series`: mean wind, wave and current directions are right

- [#141](https://github.com/j3lte/dutch-data/pull/141) [`45f112d`](https://github.com/j3lte/dutch-data/commit/45f112daf9ab0a229f50b948bd93e9777304d24e) - KNMI, Kiesraad and Woo.
  
  - `knmi_summary` takes the nearest station with 90% of the period and says which months are missing
  - Kiesraad: 14 elections added, among them 18 November 2026; blank lists are not one party
  - `woo_search` finds documents of before July 2024 that the site dates a day early

## 0.9.0

### Minor Changes

- [#140](https://github.com/j3lte/dutch-data/pull/140) [`006cec7`](https://github.com/j3lte/dutch-data/commit/006cec7e6db15c6c02377c97ebc40a3d174470eb) - New source `cbg`: medicines registered in the Netherlands (CBG). Search by substance, holder, prescription status
  or excipient, and read one medicine with its leaflet link (`cbg_search`, `cbg_medicine`). `zonder` gives where a
  fixed set of ingredients is not listed; unclear names count neither way. No medical advice. New skill
  `geneesmiddelen`.

- [#135](https://github.com/j3lte/dutch-data/pull/135) [`886a5d0`](https://github.com/j3lte/dutch-data/commit/886a5d0745edfa96f7c1cb684febcca239f226ac) - New source `kiesraad`: Dutch election and referendum results since 1918.
  
  - `kiesraad_results`, `kiesraad_trend`, `kiesraad_municipalities`: votes, seats and candidates per gemeente, provincie or waterschap
  - `kiesraad_polling_stations`: votes per polling station; `kiesraad_elections`: which elections exist
  - A DOCX with a wrong CRC or size is now refused (`tk_text`)

- [#137](https://github.com/j3lte/dutch-data/pull/137) [`55d4c99`](https://github.com/j3lte/dutch-data/commit/55d4c995fe2aeb6683f4bfb9c3575d7a5866c6b9) - New source `rce`: the Dutch national monuments register (Rijksdienst voor het Cultureel Erfgoed). Check an address
  or number, search by place, function, architect or point, and count. New skill `rijksmonumenten`.
  `dutch_data_sources` now says it is not needed before a source tool.

- [#138](https://github.com/j3lte/dutch-data/pull/138) [`26f7cb4`](https://github.com/j3lte/dutch-data/commit/26f7cb49b828febb46dde0b8277ac17393e10e95) - New source `roo`: the Register van Overheidsorganisaties. Look up a government body (address, KvK, OIN, whether it
  still exists), list bodies by type, find one by its abbreviation, and follow mergers and renames. No people. New skill `overheidsorganisaties`.

### Patch Changes

- [#139](https://github.com/j3lte/dutch-data/pull/139) [`d0ff055`](https://github.com/j3lte/dutch-data/commit/d0ff05507d8a1e69c6d25ef02506585b4374035a) - Disclaimer: the data is passed on as the source publishes it but is not guaranteed. Skills, server instructions,
  `dutch_data_sources`, `--help` and the README now say to cite the source and check it.

## 0.8.0

### Minor Changes

- [#128](https://github.com/j3lte/dutch-data/pull/128) [`a7cda7a`](https://github.com/j3lte/dutch-data/commit/a7cda7ae5bcf817020a04856bc7cb0b3037a4b7a) - New source `duo` (DUO Onderwijsdata): find schools, read one school's pupils, advice and exam results, compare exam
  pass rates, count mbo, hbo and university students, and query every DUO education table (`duo_*` tools, skill `duo`).

- [#129](https://github.com/j3lte/dutch-data/pull/129) [`aa5cbe6`](https://github.com/j3lte/dutch-data/commit/aa5cbe684fba121cf2bc8fad03af892dbb4b06d2) - New source `rivm` (RIVM on StatLine, CC BY 4.0): `rivm_health` (health and lifestyle per gemeente, wijk and buurt),
  `rivm_vaccination`, `rivm_mortality` (causes of death, life expectancy) and `rivm_care_costs`.

- [#127](https://github.com/j3lte/dutch-data/pull/127) [`42e775e`](https://github.com/j3lte/dutch-data/commit/42e775e32b4b848c80d327e825f729142cd85fde) - New source `woo` (open.overheid.nl, CC0): `woo_search` finds published government documents by words, publisher,
  category, type, theme and date, or counts them per value; `woo_document` reads one with its PDF text.

### Patch Changes

- [#127](https://github.com/j3lte/dutch-data/pull/127) [`42e775e`](https://github.com/j3lte/dutch-data/commit/42e775e32b4b848c80d327e825f729142cd85fde) - Passage search (`raad_document` with `zoek`) now finds words that a PDF writes with ligatures (ﬁ, ﬂ, ﬀ).

- [#125](https://github.com/j3lte/dutch-data/pull/125) [`01cd921`](https://github.com/j3lte/dutch-data/commit/01cd9216faff988e72d97038502af9a44d2734ee) - `overheid_route` and `overheid_sources` now name the `wetten_*`, `rws_*` and `ndw_*` tools for laws, water levels, road accidents and traffic, instead of pointing to the raw APIs.

## 0.7.0

### Minor Changes

- [#121](https://github.com/j3lte/dutch-data/pull/121) [`add19d6`](https://github.com/j3lte/dutch-data/commit/add19d6a2f97464bce89715d346cee8d2a780c5b) - New source Algoritmeregister (algoritmes.overheid.nl, BZK): `algoritmes_search` finds the algorithms and AI systems that government bodies registered (by organisation, type, ministry, policy area, impact assessment such as IAMA or DPIA, supplier; counts per value with `groepeerOp`) and `algoritmes_detail` reads one record by LARS code with purpose, legal basis, risks and human oversight. `overheid_route` points algorithm questions to these tools.

- [#117](https://github.com/j3lte/dutch-data/pull/117) [`abc0350`](https://github.com/j3lte/dutch-data/commit/abc03508352625957a6bd59259582e4089631add) - New source Officiële bekendmakingen (KOOP): `bekendmakingen_search` finds publications in the Gemeenteblad, Provinciaal blad, Waterschapsblad, Blad gemeenschappelijke regeling, Staatscourant, Staatsblad and Tractatenblad (permits via `soort`, near an address with `bij`, counts per value with `groepeerOp`) and `bekendmakingen_text` reads one. Notices about private persons are excluded; `overheid_get` to repository.overheid.nl shares the source's throttle.

- [#120](https://github.com/j3lte/dutch-data/pull/120) [`bfd7ad8`](https://github.com/j3lte/dutch-data/commit/bfd7ad8e5d25754f76a8996c697206cf5ba0488b) - `knmi_rain`: rain at a place from KNMI's ~310 rain gauges (neerslagstations), per day, month, year, season, calendar month or period, with the wettest day and wet-day counts. `knmi_stations` lists the gauges with `netwerk: neerslag`.

- [#114](https://github.com/j3lte/dutch-data/pull/114) [`c68d1e9`](https://github.com/j3lte/dutch-data/commit/c68d1e90282e0614c4130289d7218ee59956d434) - New source KNMI: weather history per station (temperature, rain, sun, wind) through `knmi_stations`, `knmi_daily`, `knmi_hourly` and `knmi_summary`. Daily data since 1901, hourly data, and per month, year or season summaries (ijsdagen, tropical days, rain sums). Uses KNMI's keyless script endpoint, which KNMI has announced it will retire.

- [#113](https://github.com/j3lte/dutch-data/pull/113) [`1d25388`](https://github.com/j3lte/dutch-data/commit/1d25388cfb4a95ce70a74ee3d950c6fa16600543) - New source Luchtmeetnet (air quality): `lucht_stations`, `lucht_now` (latest NO2, PM10, PM2.5, O3 and LKI), `lucht_series` (hourly or daily values of a station, up to 31 days) and `lucht_forecast` (modelled air quality at an address). Data is unvalidated; `overheid_get` to Luchtmeetnet shares the source's rate limit.

- [#112](https://github.com/j3lte/dutch-data/pull/112) [`7432c2a`](https://github.com/j3lte/dutch-data/commit/7432c2a2b0df3288bd13f48bc09b578d46be4766) - New source PDOK: `pdok_address`, `pdok_parcel`, `pdok_locate` and `pdok_features`. Address parameters in every source also take RD x,y, lon,lat, a place without comma and house letters and toevoegingen. politie, ndw and rws fall back to the number for a letter that does not exist; pdok refuses and lists the real addresses.

- [#119](https://github.com/j3lte/dutch-data/pull/119) [`18bf07f`](https://github.com/j3lte/dutch-data/commit/18bf07f675a6ea6824522f0207cb50d646446583) - New source Raadsinformatie (OpenBesluitvorming), council documents of gemeenten, provincies and waterschappen:
  - `raad_search`: agendas, raadsvoorstellen, moties, minutes and what was said in recorded meetings.
  - `raad_document`: one document's text, a motion's outcome and votes per fractie, or a meeting's agenda.
  - `raad_sources`: which councils take part, since when and how current.

- [#109](https://github.com/j3lte/dutch-data/pull/109) [`aeffbb4`](https://github.com/j3lte/dutch-data/commit/aeffbb49f426e80a9a7d0dddf6ac4500f31d71c9) - New source `rdw` (RDW vehicle register and parking), no key needed:
  - `rdw_vehicle`: vehicle details by kenteken (make, fuel, emissions, APK expiry).
  - `rdw_apk`: APK history, defects and recalls of one plate.
  - `rdw_fleet_count`: grouped counts of registered vehicles, never plates.
  - `rdw_parking`: parking garages and areas per gemeente.
  Optional `RDW_APP_TOKEN` raises the request limit of these tools.

- [#122](https://github.com/j3lte/dutch-data/pull/122) [`ec68789`](https://github.com/j3lte/dutch-data/commit/ec68789a3cb75eeb5c56884294bd5be4335fc571) - New source Rijksfinanciën (rijksfinancien.nl, CC0): `rijksfin_budget` gives the rijksbegroting per hoofdstuk, artikel and deeper (ontwerpbegroting next to jaarverslag, x € 1 000, 2015 to next year) and `rijksfin_instruments` shows who received how much in subsidies, bijdragen, leningen and garanties per ontvanger, regeling, hoofdstuk or artikel (realisatie, 2017 on). It does not show ontvangers whose name looks like a person's. Suppletoire begrotingen stay with `tk_*`.

- [#116](https://github.com/j3lte/dutch-data/pull/116) [`abe5d1b`](https://github.com/j3lte/dutch-data/commit/abe5d1b4be71938c7715feeebd3f734c49417d5d) - New source TenderNed: public tenders (aanbestedingen) through `tenderned_search`, `tenderned_tender`, `tenderned_count` and `tenderned_buyers`. Search by buyer, CPV code, procedure, type, province and period, list tenders still open, read a notice with documents, winners and amounts (eForms), and count per year, procedure or CPV. Uses TenderNed's keyless, undocumented JSON API: experimental.

### Patch Changes

- [#111](https://github.com/j3lte/dutch-data/pull/111) [`f4da775`](https://github.com/j3lte/dutch-data/commit/f4da77507def0e55354d925a559d15e36d3db0bf) - `overheid_query` points vehicles, kentekens, APK, recalls, fleet counts and parking to the `rdw_*` tools first, and a query on an RDW dataset those tools read carries a note naming them. Upper-case RDW ids and URLs now resolve too.

- [#124](https://github.com/j3lte/dutch-data/pull/124) [`f0c28b4`](https://github.com/j3lte/dutch-data/commit/f0c28b43da0bb66f1e89a0cb0b782d26cd3ef5b7) - Fewer slow requests: CBS figures for all gemeenten are cached, title searches in `tk_search` and `tk_motions` are kept for 5 minutes, and a higher `limit` on a grouped `overheid_query` over a CSV, WFS or OGC source reuses the cached answer.

- [#124](https://github.com/j3lte/dutch-data/pull/124) [`f0c28b4`](https://github.com/j3lte/dutch-data/commit/f0c28b43da0bb66f1e89a0cb0b782d26cd3ef5b7) - Lighter server: `dutch_data_sources` no longer reads the whole cache, parallel reads of one law share a download, expired values leave memory, and a list with thousands of wrong items gives a short error. The Fly.io example now uses 512 MB and a 2 GB volume.

- [#123](https://github.com/j3lte/dutch-data/pull/123) [`64f51c2`](https://github.com/j3lte/dutch-data/commit/64f51c234989fbf995d019c3e245f2037505d584) - Only the `dutch-data` command itself starts the background build of the wetten index. A script that imported the source could start copies of itself without end.

## 0.6.0

### Minor Changes

- [#94](https://github.com/j3lte/dutch-data/pull/94) [`2d3fe99`](https://github.com/j3lte/dutch-data/commit/2d3fe99e93b369dbc4b53bf2a5071ceea8e45627) - New tool `dutch_data_map`: a download URL for the boundary map (GeoJSON or TopoJSON, WGS84 or RD) of 36 region types (gemeenten, provincies, wijken, buurten, COROP, veiligheidsregio's and more) in any year since 1995. It links to files made by the cartomap project from CBS's gebiedsindelingen, and never returns the files. On the command line: `dutch-data map list`, `map get <regio>`, and `--download <file>` to save the file.

- [#93](https://github.com/j3lte/dutch-data/pull/93) [`d767563`](https://github.com/j3lte/dutch-data/commit/d767563ed234943dcd0b9b58c95820396289de4b) - Cache size configurable with `CACHE_MAX_MB`; CBS and Politie figures stay cached 30 days (until the table changes); rulings and Kamer publications fall back longer during outages; raw GET tools cache briefly.

- [#92](https://github.com/j3lte/dutch-data/pull/92) [`6061e20`](https://github.com/j3lte/dutch-data/commit/6061e2037d536c9cef78625ce7060ed905469f54) - The MCP server works better for clients without skills:
  - Guessed parameter names are accepted (`id` for `table`, `road` for `wegnummer`) and unknown ones refused with a hint.
  - Server instructions say what each source covers; `overheid_query` and `politie_crimes` describe their output columns, with an RDW example.
  - `politie` accepts compound categories (`woninginbraak`); `rws_water_series` takes one day as `van` = `tot`.

- [#79](https://github.com/j3lte/dutch-data/pull/79) [`d47d936`](https://github.com/j3lte/dutch-data/commit/d47d936355f4208e4cf5a2565e6a3ab2a78f2bff) - Tweede Kamer tools now read the Kamer's OData v5 API; the old v4 address is being switched off. Answers keep their fields, except:
  - `tk_raw`, `tk_count` and `tk_group_by` take v5 field names; an old name gets an error naming the new one.
  - `tk_case` no longer has the zaak `Status` (gone in v5).
  - `tk_committees` `soort` shows the Kamer's new kinds ("Vaste commissies", …).

### Patch Changes

- [#83](https://github.com/j3lte/dutch-data/pull/83) [`f3b1ea2`](https://github.com/j3lte/dutch-data/commit/f3b1ea29e7a8e04267eea0a7aedb9ed1eb93e9b5) - Wrong values get a hint at the one probably meant: a wrong enum value gets `Did you mean "gemeente"?` on every transport. Fractie variants (`GL-PvdA`, `Partij voor de Dieren`, `cu`) resolve in the tk vote, motion and member tools, and place variants (`Den Haag`, `s Hertogenbosch`, `Fryslan`, `Ljouwert`) find their place in `politie_find_region`, `cbs_region` and `gebied`.

- [#76](https://github.com/j3lte/dutch-data/pull/76) [`354ebb7`](https://github.com/j3lte/dutch-data/commit/354ebb7eee4e558bc517ecac65459218ebb8b12e) - The plugin's `sources` option, the README and `.env.example` now list all eight sources (wetten, rws and ndw were missing), and the skills explain tool names correctly.

- [#95](https://github.com/j3lte/dutch-data/pull/95) [`32b104c`](https://github.com/j3lte/dutch-data/commit/32b104cb896ba178731499144c13e2481133d36a) - The skills are about 8% shorter: they no longer repeat what the tools already say, each shared caveat sits in one skill, and two stale pointers are fixed (law text goes to `wetten`, BRON accidents to `rws`).

- [#99](https://github.com/j3lte/dutch-data/pull/99) [`54c47f6`](https://github.com/j3lte/dutch-data/commit/54c47f68130162d0f30fc354d529aca31b6e198f) - The overheid-data skill names the rws and ndw skills as siblings, next to cbs-data, politie-data, tweede-kamer, rechtspraak and wetten.

- [#81](https://github.com/j3lte/dutch-data/pull/81) [`af32b8b`](https://github.com/j3lte/dutch-data/commit/af32b8bf794ed9d013ece91e13043810604ba122) - Results say more about where they come from: rws and ndw results (and the ndw CLI commands) have a `url` to the dataset or documentation page, cbs query results have `gewijzigd` (when CBS last changed the table), and `dutch_data_sources` gives each source's licence.

- [#78](https://github.com/j3lte/dutch-data/pull/78) [`4395600`](https://github.com/j3lte/dutch-data/commit/43956002ecc4a5b2497579dd6b7e6d986d4ac3b1) - A cut `cbs_raw` or `politie_raw` result now says how to go on (`$skip` or a narrower `$filter`), and `cbs_raw` gives `totaal` on filtered v4 queries from the same request. `overheid_query` notes on the 250 KB cut name the total when known, and its GeoJSON form has `getoond`.

- [#86](https://github.com/j3lte/dutch-data/pull/86) [`b3ef7ea`](https://github.com/j3lte/dutch-data/commit/b3ef7ea02922257c6e65d498e01f5c608eb58014) - Better first-tool routing: `dutch_data_sources` and `cbs_search_tables` now point questions about RDW, KNMI or Kiesraad data to `overheid_route`.

## 0.5.1

### Patch Changes

- [#54](https://github.com/j3lte/dutch-data/pull/54) [`fbc85f1`](https://github.com/j3lte/dutch-data/commit/fbc85f156f021167c2abc1cab7623f9f708cbe88) - The response cache is several times smaller: bodies of 4 KB and up are stored compressed (zstd, or gzip on a runtime without it) and text values without JSON quoting.
  - A value failing a route's `valid` is no longer stored, and eviction drops the rows of least remaining value first.
  - The cache format changes: the first start wipes the old cache files once. Two versions on one `CACHE_DIR` wipe each other's files, so use separate directories.

- [#57](https://github.com/j3lte/dutch-data/pull/57) [`3f72ba0`](https://github.com/j3lte/dutch-data/commit/3f72ba0ef65b40086c40c5c7590c7bd1d130e2f0) - CBS tools are faster, make fewer requests and no longer fail on long code lists.
  - Long code lists no longer fail with HTTP 414; selecting many codes is fast.
  - Metadata from a failed part is never cached.
  - `cbs_query` observation pages are cached for 6 h.
  - The aggregate request count is now honest.
  - A table republished the same day is picked up at once.

- [#65](https://github.com/j3lte/dutch-data/pull/65) [`23d746d`](https://github.com/j3lte/dutch-data/commit/23d746da68faef38f3b9e8788edb76f48be70d23) - `cbs_region` with `year` and `cbs_query` with `aggregateTo` now work back to 1996 (was 2013). `aggregateTo` skips years without the asked region type with a note (refused only when no year has it), and compareTo/trend keep regions that exist in only one period, named in a note.

- [#60](https://github.com/j3lte/dutch-data/pull/60) [`e3c1b08`](https://github.com/j3lte/dutch-data/commit/e3c1b088b88c6416174834b3c5422c5fe4b6203f) - `overheid_query` is more robust and lighter.
  - CSV: a stray quote in a cell no longer swallows rows, and CR-only line ends read right.
  - An unterminated quoted field stops at 4 MB with the rows so far and a note.
  - Count and order use far less memory.
  - Query results are cached briefly (15 min rows, 60 min count/group); catalog search shares one cache entry up to 25 results.
  - WFS scans fetch fewer fields and later pages in parallel; OGC loads its service metadata in parallel.

- [#62](https://github.com/j3lte/dutch-data/pull/62) [`ebb50fe`](https://github.com/j3lte/dutch-data/commit/ebb50fe5b633d3d91543ff260abc81fad269c6f9) - Politie tools make fewer requests and cache more.
  - Listed buurt/wijk codes are looked up in batches (50 codes: 2 requests, not 50); very long region lists are split.
  - Summed cells are cached, so big ranking/geojson queries are cached; cached data follows each table's publication.
  - A nationwide buurt query over several months above 100 000 estimated rows is refused with a hint (use `within`).
  - Queries over 10 000 rows go straight to the bulk feed. `politie_raw` is not cached.

- [#63](https://github.com/j3lte/dutch-data/pull/63) [`1aa5309`](https://github.com/j3lte/dutch-data/commit/1aa5309b4cd46c3e02519f5c3fdfeb2154cd696e) - Faster, more accurate rechtspraak and wetten lookups.
  - Rechtspraak: searches reuse cached pages across limits and offsets; cached rulings take half the space; counts for past years are cached 24 h.
  - Wetten: an artikel's "nog niet in werking" status follows the date, not the first read; `wetten_text` for one artikel reads only that artikel; searching inside one law is faster; the daily index catch-up skips unchanged records.

- [#61](https://github.com/j3lte/dutch-data/pull/61) [`69b999a`](https://github.com/j3lte/dutch-data/commit/69b999a2758ec4984b0c07ffa234c526b0caa1df) - rws and ndw use less memory and cache space, and fail less often.
  - Water series are cached compactly: past periods 30 days, periods ending now and forecasts 10 minutes.
  - Large NDW feeds are split in 4 MB items; `ndw_raw` caches 60 s.
  - ArcGIS error bodies count as failures; FIS and VILD pages load two at a time.
  - `rws_water_series` tells look-alike series apart by parameter, unit or device.

- [#59](https://github.com/j3lte/dutch-data/pull/59) [`d10df5c`](https://github.com/j3lte/dutch-data/commit/d10df5cfd0cba9d96249889866ab55622221ffa7) - Tweede Kamer: faster, and transcripts find more.
  - Vote ranges reuse settled months across days, question ranges within a day; a stenogram is downloaded once; PDF text is cached.
  - Commissie debates and plenary items (Vragenuur, Stemmingen) find their verslag in `tk_transcript` and `tk_speaking_stats`, which count words the same.
  - `tk_dossier` keeps every wetsvoorstel and counts the newest 2 000 moties and amendementen, with a note.
  - Old verslag cache entries are refetched once.

## 0.5.0

### Minor Changes

- [#45](https://github.com/j3lte/dutch-data/pull/45) [`ce2d96e`](https://github.com/j3lte/dutch-data/commit/ce2d96e666c89e3448e06dda1e8dd33a35629d28) - `cbs_query` sums gemeente rows into larger regions: `aggregateTo` gives one row per veiligheidsregio, GGD-regio, arbeidsmarktregio, COROP or provincie, each year by its own indeling, with `aantalGemeenten`. Counts only; a region with a gemeente without a value is null and named. Works with `top`, `perInhabitant` and `compareTo` (part of [#32](https://github.com/j3lte/dutch-data/issues/32)).

- [#34](https://github.com/j3lte/dutch-data/pull/34) [`bd73e98`](https://github.com/j3lte/dutch-data/commit/bd73e983237dc4f46cf92e89cd3bb0492e8ef22b) - `cbs_population` computes the average and median age per region from the single years (`gemiddeldeLeeftijd`): one row per region, so every gemeente fits in one call, and `top`/`ascending` rank on the mean.

- [#37](https://github.com/j3lte/dutch-data/pull/37) [`e743737`](https://github.com/j3lte/dutch-data/commit/e743737618ca19e84ac82f587f70bae84083c07d) - `cbs_query` and `cbs_population` rank regions on the change between two periods: `compareTo` (one period) gives one row per region with `waarde`, `vorige_waarde`, `verschil` and `verschil_pct`, sorted by `sortBy` (`verschil` or `verschil_pct`), so all gemeenten fit in one call.
  - Age bands and age pyramids before 2015 count the 95+ class instead of leaving it out.

- [#38](https://github.com/j3lte/dutch-data/pull/38) [`513c85a`](https://github.com/j3lte/dutch-data/commit/513c85a1d18840a56a6d20cd88da38ff886ec560) - `cbs_query` divides a count by the population: `perInhabitant` adds `inwoners` and `per1000` per row (1 January of the row's year, nearest year as fallback), `top` or `sortBy: "per1000"` ranks on the rate, `minInhabitants` keeps tiny gemeenten out, and with `compareTo` the rates are compared. %, averages and per-something measures are refused.

- [#33](https://github.com/j3lte/dutch-data/pull/33) [`06fff92`](https://github.com/j3lte/dutch-data/commit/06fff9275d0af6d9834840d4fe1e6f98d8c5e35c) - `ndw_traffic_now` now answers "how much jam is there": `totalen` sums queue km and delay over every matching situation, whatever the `limit`.
  - `groepeerOp: weg` or `provincie` gives those sums per road or province instead of the situations.

- [#43](https://github.com/j3lte/dutch-data/pull/43) [`54a77d4`](https://github.com/j3lte/dutch-data/commit/54a77d474b3b6ba6c986914478a0a0341be1d3e7) - `politie_trend` with `perMaand: true` gives seasonality: the mean per calendar month over the last whole years (`years`, default 5), with an index against the mean month and a per-day index for month length (part of [#32](https://github.com/j3lte/dutch-data/issues/32)).

- [#40](https://github.com/j3lte/dutch-data/pull/40) [`f07cadd`](https://github.com/j3lte/dutch-data/commit/f07cadd46765eced23373df00c4df437923930d5) - `rws_accident_count` gives road accidents per 100 000 inhabitants: `perInwoners` adds `inwoners` (CBS, 1 January of the accident year) and `per100k` for a gemeente or provincie filter, or per provincie with `groepeerOp: "provincie"`, sorted by the rate with the national rate on the total. Gemeenten from a later herindeling are rated in today's borders (part of [#32](https://github.com/j3lte/dutch-data/issues/32)).

- [#35](https://github.com/j3lte/dutch-data/pull/35) [`298f19a`](https://github.com/j3lte/dutch-data/commit/298f19a71bd4ae218c692912533d71cb4ea13ee7) - `rws_water_series` can summarise a period of up to a year in one call: `samenvatting` gives min/max with their times, mean, p10/p50/p90 and missing values from the raw measurements, and `boven`/`onder` count hours and days above or below a threshold.

- [#39](https://github.com/j3lte/dutch-data/pull/39) [`afc4669`](https://github.com/j3lte/dutch-data/commit/afc4669c124b2628d8bf349b5c507219b90be91a) - `tk_agreement_matrix` reports participation per fractie (part of [#32](https://github.com/j3lte/dutch-data/issues/32)): `deelname` with `mogelijk`, `nietDeelgenomen` and `nietDeelgenomenPct` (also as table columns), over the stemmingen the fractie existed for; hoofdelijk counts a fractie as present when one member voted.

- [#41](https://github.com/j3lte/dutch-data/pull/41) [`849c070`](https://github.com/j3lte/dutch-data/commit/849c0707a3d438e1751dc6ac31e2e9651cc03d4a) - `tk_questions` gives answer-time statistics of schriftelijke vragen with `groupBy` (`gerichtAan`, `fractie` or `lid`): one row per ministry, fractie or member with `n`, `beantwoord`, `open`, `mediaanDagen` (open questions censored; `mediaanOndergrens` when they can still raise it), `gemDagen`, `pctBinnen21`, `pctMetUitstel` and `langstOpen`, a year of questions in one call.

- [#44](https://github.com/j3lte/dutch-data/pull/44) [`c8a5330`](https://github.com/j3lte/dutch-data/commit/c8a5330b25750ba9c8e661ccaa6ccd9256d290e4) - `tk_speaking_stats` counts the words spoken per fractie or lid in the debates on a subject over a period, from their stenograms (`debatten`, `woorden`, `aandeelPct`), up to 60 debates per call. This completes [#32](https://github.com/j3lte/dutch-data/issues/32).
  - `tk_transcript` now returns every part of a debate that resumes later the same day (after the Regeling van werkzaamheden or a schorsing), not just the first.

### Patch Changes

- [#46](https://github.com/j3lte/dutch-data/pull/46) [`9916dc2`](https://github.com/j3lte/dutch-data/commit/9916dc2498a458028c5789a6ba8d9a2c3f620186) - Smaller tools/list (103.8 → 94.9 KB): read-only tools send only `readOnlyHint` and `destructiveHint: false`, and input schemas drop `additionalProperties: true`, `minLength: 1` and the max-safe-integer maximum. Calls are validated as before.

## 0.4.1

### Patch Changes

- [#24](https://github.com/j3lte/dutch-data/pull/24) [`c0e5d69`](https://github.com/j3lte/dutch-data/commit/c0e5d69e9a99b29a9b449dace6e96f9fef9ff8a6) - Fix `bij` lookups: a street without a house number ("Coolsingel, Rotterdam") now resolves to the street, and a town to its woonplaats instead of the gemeente centroid, which for Rotterdam lies in the port ([#23](https://github.com/j3lte/dutch-data/issues/23)).

## 0.4.0

### Minor Changes

- [#10](https://github.com/j3lte/dutch-data/pull/10) [`4502339`](https://github.com/j3lte/dutch-data/commit/4502339d4d123e38990d8719cc1400907a0116fc) - `cbs_query`: a result with one numeric measure over several periods now carries trend columns per row:
  `vorige_periode`, `vorige_waarde`, `verschil` and `verschil_pct`, against the previous period of the same series
  (same codes on every other dimension). Years, half years, quarters and months are separate sequences; wide results
  (several measures), `top` rankings and a single period stay unchanged.

- [#22](https://github.com/j3lte/dutch-data/pull/22) [`1b65e4b`](https://github.com/j3lte/dutch-data/commit/1b65e4bb670ae3dd097147522849b6b3122e59aa) - ndw: `ndw_matrix_signs` shows what the signs above the lanes say now. Two CLI-only commands read NDW's big feeds as a stream: `dutch-data ndw roadworks-planned` (planned roadworks and events) and `dutch-data ndw travel-times` (travel times and delays per segment).

- [#21](https://github.com/j3lte/dutch-data/pull/21) [`0fc109a`](https://github.com/j3lte/dutch-data/commit/0fc109adf453ba6f798e832651e8711f762c71ab) - New source `ndw` (Nationaal Dataportaal Wegverkeer), keyless, with an `ndw` skill:
  - `ndw_traffic_now`: traffic jams, accidents and roadworks now, by road, provincie or place
  - `ndw_bridge_openings`: bridge openings now and planned, named from FIS
  - `ndw_raw`: raw DATEX II situations

- [#14](https://github.com/j3lte/dutch-data/pull/14) [`7e91de0`](https://github.com/j3lte/dutch-data/commit/7e91de0c1fc3996803c02bed92fd8ec5e8e6ddd7) - `overheid_query` takes `gebied`: a gemeente, woonplaats, wijk, buurt or provincie name limits OGC API, ArcGIS and WFS
  results to that area's exact boundary. Fixed: a WFS `bbox` without a filter matched nothing, and a `bbox` next to a
  `filter` was dropped.

- [#15](https://github.com/j3lte/dutch-data/pull/15) [`cc512d1`](https://github.com/j3lte/dutch-data/commit/cc512d1f076ecbf5cac59098b93ffb41618bda49) - `overheid_get` takes `body`: the URL is then POSTed, for query APIs that take their parameters in the body
  (Rijkswaterstaat's WaterWebservices). The CLI takes `--full` on raw tools to get the whole reply instead of the
  capped one, meant for writing to a file.

- [#17](https://github.com/j3lte/dutch-data/pull/17) [`371d202`](https://github.com/j3lte/dutch-data/commit/371d2023b1a7f122030901154ea8287164e9fa07) - New source `rws` (Rijkswaterstaat) with the `rws` skill:
  
  - `rws_water_now`, `rws_water_series`, `rws_locations`: water levels, discharge, temperature, waves and wind; series,
    forecasts and tide.
  - `rws_accident_count`, `rws_accidents`: registered road accidents (BRON) 2022-2024; the skill covers older years.
  - `rws_raw`: other WaterWebservices (DD-API) services.

- [#20](https://github.com/j3lte/dutch-data/pull/20) [`4b5f040`](https://github.com/j3lte/dutch-data/commit/4b5f0401d9b3f470f096ff50e632cd92976f9188) - Rijkswaterstaat roads and waterways: `rws_road` (road managers, km posts, speed limits), `rws_assets` (bridges, tunnels, viaducts, locks), `rws_waterway_objects` (waterway bridges, locks and berths with operating hours) and the experimental `rws_closures` (Notices to Skippers).

- [#13](https://github.com/j3lte/dutch-data/pull/13) [`0b1ecf7`](https://github.com/j3lte/dutch-data/commit/0b1ecf7dee153d84552d8637e6f00216e33cb800) - New source `wetten` (Basiswettenbestand, wetten.overheid.nl) with the `wetten` skill:
  
  - `wetten_search`: find regelingen by title, afkorting or subject.
  - `wetten_text`: an artikel, a law's inhoud or every artikel with a word, as in force on any date.
  - `wetten_raw`: a CQL query to the BWB SRU.
  
  Search uses a local index that builds itself in the background (`WETTEN_INDEX=off` stops that).

### Patch Changes

- [#9](https://github.com/j3lte/dutch-data/pull/9) [`87ad0d0`](https://github.com/j3lte/dutch-data/commit/87ad0d03278d18ae671f92e4363fc58d20b9f71c) - Claude Code keeps `dutch_data_sources` loaded when it defers MCP tools behind tool search. The server instructions
  now say how to read a result: `isError` is a failure to act on, zero results without an error is a real empty
  answer, and a `fout` field marks the one part that failed.

- [#11](https://github.com/j3lte/dutch-data/pull/11) [`ff7f681`](https://github.com/j3lte/dutch-data/commit/ff7f6810a962ccd1191207a1d60606bb77efac98) - Every tool refuses a string argument over 2 000 characters before it runs, with an error naming the argument and the
  limit. Arguments that take long expressions (the raw tools, `overheid_query` `where`, `tk_count` and `tk_group_by`
  `filter`) allow 3 000 to 8 000.

- [#16](https://github.com/j3lte/dutch-data/pull/16) [`99d5f48`](https://github.com/j3lte/dutch-data/commit/99d5f48007567dfa0dc264d1cfbf405051205194) - Two processes opening a new cache file at the same moment no longer trip over each other. The one that judged the
  file could see the other's half-finished setup and either refuse the file ("not a dutch-data cache file") or reset
  it, deleting the other's live file (which then failed with "disk I/O error"). The stamp, version and tables are now
  read in one consistent snapshot.

- [#19](https://github.com/j3lte/dutch-data/pull/19) [`acd7a29`](https://github.com/j3lte/dutch-data/commit/acd7a29bc58a0ffe9355f8098884f1f5302a898b) - The package and plugin descriptions now name all sources, wetten and Rijkswaterstaat included.

## 0.3.0

### Minor Changes

- [#6](https://github.com/j3lte/dutch-data/pull/6) [`fc09837`](https://github.com/j3lte/dutch-data/commit/fc0983744580ca1b25dbf56773be3a043a750d31) - Steadier answers when a source is down, and output flags for the servers.
  
  - **Stale answers instead of errors.** When an upstream API fails (network error, timeout, 5xx, 429 after retries), or
    too many calls to one source are already queued (the server's own rate limit for that source), a tool answers from the newest cached copy if it is recent enough, with a second text block naming the source, when
    the data was fetched, how old it is and why the live call failed. Limits: 1 hour for live data and anything about
    people (wanted and missing persons), 24 hours for searches and listings, 30 days for statistics, documents, rulings
    and metadata. A 4xx never falls back. The CLI prints these lines on stderr.
  - **Faster failures.** Per source (and per extra host: PDOK, the Politie open data server, Tweede Kamer full-text
    search, Debat Direct, and each host of a URL passed to the data.overheid.nl tools), 5 failed calls within 60 s stop
    calls to it for 30 s, so tools answer stale data or fail at
    once instead of running into timeouts. A tool call ends after 60 s (180 s for tools that query CBS or Politie
    observation tables and the data.overheid.nl CSV/Socrata tools), answering stale data when it has some.
  - **Cancellation stops upstream work.** A cancelled MCP call, an HTTP client that goes away or a closed stdin now
    stops the call's requests, retries, waits and `pdftotext` process.
  - **`--toon` / `--json`** on `dutch-data mcp` and `dutch-data serve` set the result encoding for that process. A
    tool's own format (GeoJSON) wins, then the flag, then `OUTPUT_FORMAT`. Both flags at once is a usage error (exit 2).
  - **Cache wiped once.** The cache format is versioned; the first start after this upgrade empties the old cache files.
    Older versions sharing the same `CACHE_DIR` keep working. `cache query` reads table `entries`.
  - **HTTP sessions for 2025-era clients.** `serve` now gives clients on protocol 2025-11-25 and older a session in
    memory (at most 1 000 per process; at capacity the least recently used idle one is evicted). Behind several
    replicas those clients need sticky sessions on `Mcp-Session-Id`. Without `AUTH_TOKEN`, anyone who reaches the
    server can evict other clients' idle sessions. 2026-07-28 clients stay sessionless.
  - **Invalid parameters** come back as an `isError` result naming the field on protocol 2025-11-25 and later, and as
    JSON-RPC error `-32602` on older protocols. Generic validation messages are worded differently; the custom hints
    (date formats, ECLIs, …) are unchanged.
  - **Safer URL fetching.** The data.overheid.nl tools that fetch a URL you pass now connect only to the addresses
    they checked as public, so a DNS server that changes its answer between the check and the request (DNS rebinding)
    can no longer point them at a private or local address. Through an HTTP(S) proxy (`NODE_USE_ENV_PROXY=1`) the
    proxy resolves the host; see SECURITY.md.
  - **Other changes:** piping CLI output into a reader that stops early (`dutch-data … | head`) ends quietly with exit
    code 0 instead of a stack trace (other stdout write errors: one line on stderr, exit 1); the CLI honours a tool's own JSON format also with `--toon` (`politie_geojson`); an invalid
    JSON body over HTTP gets `200` with JSON-RPC error `-32700` (was `400`); `serve` stops at once on SIGTERM/SIGINT,
    interrupting calls in flight (they get `503`) instead of waiting up to 20 s; on Bun, `serve` closes idle connections
    after 255 s.

## 0.2.0

### Minor Changes

- [#2](https://github.com/j3lte/dutch-data/pull/2) [`0fd2675`](https://github.com/j3lte/dutch-data/commit/0fd2675cd8e5f42cfa5b30f69b5df401497a5513) - New `tk_video` tool: watch and clip links for Tweede Kamer debates on Debat Direct. Give an activiteit number
  (`2026A00692`) and get the Debat Direct page and an HLS URL per debate segment (plays in VLC or Safari, downloads with
  yt-dlp or ffmpeg); `speaker` adds clips of one person's turns, and without an activity it lists a day's filmed
  debates. `tk_transcript` gets `video: true`: every speech gets a link that jumps to it on Debat Direct and an HLS clip
  of exactly that speech. Debat Direct's API is undocumented, so this is experimental. Each video result links the
  Tweede Kamer's licence terms for the footage.

## 0.1.0

### Minor Changes

- Initial release. Dutch public data for LLM agents from CBS StatLine, Politie, Tweede Kamer, Rechtspraak and
  data.overheid.nl, shipped three ways: a Claude Code plugin (skills plus a bundled stdio MCP server), the npm package
  `@j3lte/dutch-data` (CLI and stdio MCP server for other MCP clients) and a self-hostable Streamable HTTP MCP server
  (Docker image `ghcr.io/j3lte/dutch-data`).
