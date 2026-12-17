# data.overheid.nl catalog API (CKAN 2.8)

Base `https://data.overheid.nl/data/api/3/action/<action>` · public, no key · JSON `{success, result}`.
`overheid_search_datasets` and `overheid_route` build these calls for you; `overheid_ckan` runs any read-only action
(`*_show`, `*_list`, `*_search`, `*_autocomplete`) with params as a query string (URL-encoded values are decoded:
`%20` or `+` = space) and returns `result`, cached 1 h. Examples: `q=luchtkwaliteit&rows=5&fl=name,title`,
`fq=authority:(*Kiesraad*)&rows=0&facet.field=["organization"]`, action `organization_show` with `id=kiesraad`.
~20 800 datasets (Dec 2026); 26 harvested organisations. Verified live 2026-12-15.

## Efficient search: one call

`package_search` with:
- `q` — Solr, Dutch stemming (laadpaal = laadpalen), **AND** between words. `text:(a OR b)` for OR (plain `a OR b` is ignored).
  Field queries work: `title:"BAG"`.
- `fq` — filters, combine with `AND`. Wildcards on URI fields work (`res_format:*WFS_SRVC`).
- `fl` — **use it**: trims a hit from ~8 KB to ~0.3 KB. Indexed resource fields: `res_format`, `res_url`, `res_name`
  (parallel arrays). Not returned with `fl`: `resources` (use `package_show`).
- `facet.field=["organization","res_format"]` + `facet.limit` — counts in the same call. `rows=0` for facets only.
- `rows` ≤ 1000 (server cap; `overheid_ckan` allows ≤ 20 without `fl`), `start` for paging, `sort=metadata_modified desc`.

Other actions: `package_show?id=<name|uuid>` (full record incl. `resources[]`), `organization_list`, `organization_show`.
`vocabulary_list` is empty; themes/licenses are URIs.

## Fields (DCAT-AP-DONL)

| Field | Values / notes |
|---|---|
| `organization` | harvest source, not the publisher: `nationaalgeoregister-nl` (7 700, all geo publishers), `centraal-bureau-voor-de-statistiek` (6 000 StatLine tables), `cbs-microdata` (1 400, **not open**), `centraal-bureau-voor-de-statistiek-derden` (850: Politie and other third-party StatLine catalogs), `gemeente-*`/`data-*-nl` (municipal portals), `opendata-rdw-nl`, `de-nederlandsche-bank`, `dienst-uitvoering-onderwijs`, `kiesraad`, `prorail`, `stelselcatalogus-nl` |
| `authority` / `publisher` | OWMS URI of the bronhouder, e.g. `…/owms/terms/Rijkswaterstaat`, `…/Utrecht_(gemeente)`. **Not** tokenized and case-sensitive: `fq=authority:(rotterdam)` → 0; use wildcards `fq=authority:(*rotterdam* OR *Rotterdam*)` → 1427 (the `author` filter does this) |
| `theme` | OWMS theme URIs (`…/Criminaliteit`, `…/Verkeer_(thema)`). Tokenized (facets are useless): `fq=theme:(openbare AND orde)` |
| `res_format` | EU file-type URIs `http://publications.europa.eu/resource/authority/file-type/<X>`: JSON, ATOM, WMS_SRVC, WFS_SRVC, WCS_SRVC, CSV, ZIP, GPKG, GML, XLSX, PDF, HTML, RDF_TURTLE … |
| `identifier` | source URI — for CBS tables `https://opendata.cbs.nl/ODataApi/OData/<tabel>` (→ table id), RDW `…/api/views/<4x4>`, NGR `…geonetwork?uuid=` |
| `access_rights` | `…/access-right/PUBLIC` (18 600), `NON_PUBLIC` (1 500), `RESTRICTED` (700) |
| `dataset_status` | `…/status/beschikbaar`, `in_onderzoek`, `niet_beschikbaar`, `gepland` |
| `high_value` / `basis_register` / `national_coverage` | `"true"`/`"false"` (140 HVD, 35 basisregistratie) |
| `license_id` | CC-BY-4.0 (9 000), CC0 (5 700), PDM (4 000), `owms/terms/geslotenlicentie` (1 500) |
| `frequency` | EU frequency URIs (`ANNUAL`, `MONTHLY`, `NEVER`, …) |
| `modified` | source modification date (better than `metadata_modified`, which is the harvest time) |

## Quirks

- CBS StatLine resources point to `opendata.cbs.nl` v3 URLs; the v4 API is `datasets.cbs.nl/odata/v1/CBS/<tabel>` (cbs_* tools).
- Politie tables: `res_url` is the data.politie.nl viewer (`#/Politie/nl/dataset/<tabel>/table`); data is on `dataderden.cbs.nl` (politie_* tools).
- NGR records hold the exact WFS/WMS/OGC API URLs; some old records point to retired `brk/bag.basisregistraties.overheid.nl`.
- Many municipal records only link a portal or PDF (`toegang: webpagina`).
- `site_url` in `status_show` is an internal host; use `data.overheid.nl` URLs.
