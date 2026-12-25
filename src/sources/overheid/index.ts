/**
 * data.overheid.nl + curated government APIs: which source/API answers a data need (routing over a curated
 * registry plus the CKAN catalog of ~21 000 datasets), and querying a dataset through its own API (Socrata,
 * ArcGIS, OGC API Features, WFS, CSV).
 */
import { Schema } from "effect";
import { intDefault, optBool, optInt, optNumList, optOneOf, optStr, optStrList, str } from "../../core/schema.ts";
import { defineTool, type Source } from "../../core/tool.ts";
import { catalogOverview, ckanAction, datasetDetails, getUrl, listSources, queryDataset, routeQuestion, searchDatasets } from "./handlers.ts";
import { MAX_LIMIT, QUERY_TYPES } from "./query.ts";

const catalogFilters = {
  org: optStr("Catalog organisation (harvester) slug, e.g. 'opendata-rdw-nl'."),
  theme: optStr("OWMS theme words, e.g. 'verkeer'."),
  formats: optStrList("File types, any of, e.g. ['CSV'], ['WFS']."),
  author: optStr("Publisher (bronhouder) words, e.g. 'kiesraad'."),
  apiOnly: optBool("Only datasets with an API."),
  highValue: optBool("Only EU high-value datasets."),
  baseRegistry: optBool("Only basisregistraties (BAG, BRK, …)."),
  openOnly: optBool("Only public datasets."),
  since: optStr("Catalog record changed on or after this date.", { pattern: /^\d{4}-\d{2}-\d{2}$/, message: "use YYYY-MM-DD" }),
};

const routeTool = defineTool({
  name: "overheid_route",
  title: "Which Dutch government source answers this data need",
  description:
    "START HERE for 'is there data on…/which API has…' about Dutch government data: matches ~25 curated sources and " +
    "data.overheid.nl. Returns bronnen (sibling `tools`: use those), catalogus (datasets, `toegang`), " +
    "pdok (query these), niet_open (closed: say so), advies. `catalogus.let`: that place had no data; don't offer another place's.",
  parameters: Schema.Struct({
    question: str("The data need in plain words.", { min: 2 }),
    top: intDefault("Catalog datasets to return.", 8, { min: 1, max: 50 }),
    ...catalogFilters,
  }),
  readOnly: true,
  positional: ["question"],
  handler(input) {
    return routeQuestion(input);
  },
});

const searchTool = defineTool({
  name: "overheid_search_datasets",
  title: "Search the data.overheid.nl catalog",
  description:
    "Search the data.overheid.nl catalog (~21 000 datasets) by words and filters (theme, org, format, recency); a " +
    "plain-language need goes to overheid_route. Words are ANDed; `zoekwijze` says how a miss was relaxed. Returns " +
    "total, facets, pdok, datasets (naam, toegang, niet_open).",
  parameters: Schema.Struct({
    query: optStr("Search words, e.g. 'fietsenstallingen'."),
    recent: optBool("Newest catalog changes first."),
    top: intDefault("Datasets to return.", 15, { min: 1, max: 100 }),
    ...catalogFilters,
  }),
  readOnly: true,
  positional: ["query"],
  handler(input) {
    return searchDatasets(input);
  },
});

const datasetTool = defineTool({
  name: "overheid_dataset",
  title: "One data.overheid.nl dataset in full",
  description:
    "One dataset's full catalog record: license, access rights, bronhouder, `toegang`, every resource URL. Use before " +
    "recommending a dataset, or to pick a `resource` for overheid_query.",
  parameters: Schema.Struct({
    id: str("Dataset `naam` from a search, CKAN id or data.overheid.nl URL.", { min: 1 }),
  }),
  readOnly: true,
  positional: ["id"],
  handler(input) {
    return datasetDetails(input);
  },
});

const sourcesTool = defineTool({
  name: "overheid_sources",
  title: "Curated list of Dutch government data sources",
  description:
    "The curated registry of Dutch government data APIs. No query: all sources with API type, key need, sibling tools. " +
    "An id or topic: api.basis, docs, example, caveats (`let`). `geverifieerd: docs` = not checked live: say so.",
  parameters: Schema.Struct({
    query: optStr("Registry id or topic words, e.g. 'knmi', 'weer'."),
  }),
  readOnly: true,
  positional: ["query"],
  handler(input) {
    return listSources(input);
  },
});

const queryTool = defineTool({
  name: "overheid_query",
  title: "Query a dataset through its own API",
  description:
    "Rows from one dataset via its own API: Socrata (RDW), ArcGIS, OGC API (PDOK), WFS or CSV. With `point`: the value of a WMS map layer at that place (height, heat, noise, soil, …); pick the layer with `layer`. Vehicles, kentekens, APK, recalls, fleet counts, parking: rdw_* first. Call `schema: true` " +
    "first when you don't know the field names. Several resources/layers: pass `resource`/`layer` (the error lists them). " +
    "Returns request (cite it), totaal, rijen; Socrata/CSV values are strings. Example, charging points per city: " +
    "dataset 'hilversum-agol-laadpalen-voorkeurslocaties', filter ['charging_points>=1'], group ['city'].",
  parameters: Schema.Struct({
    dataset: str("Catalog name or URL, RDW 4x4 id ('m9d7-ebf2'), or endpoint URL.", { min: 1 }),
    schema: optBool("Fields and types instead of rows."),
    filter: optStrList(
      "ANDed 'veld=waarde' (or != > >= < <=, ~ contains), e.g. 'merk=TESLA'. '~' is slow on big tables: prefer " +
        "exact '=' (RDW: CAPITALS, kenteken without dashes).",
    ),
    where: optStr("Native filter: SoQL (Socrata) or SQL (ArcGIS)."),
    select: optStrList("Columns to return."),
    group: optStrList("Group by columns."),
    agg: optStr("'count' (column `aantal`) or 'sum|avg|min|max:veld' (column `<fn>_<veld>`; alone: one row)."),
    order: optStr("'veld' or 'veld desc'; order a count by `aantal`."),
    limit: intDefault("Rows to return.", 25, { min: 1, max: MAX_LIMIT }),
    offset: optInt("Rows to skip; OGC API: offset + limit ≤ 10 000.", { min: 0 }),
    count: optBool("Only count matches (`totaal`)."),
    bbox: optNumList("[minLon, minLat, maxLon, maxLat], WGS84.", { min: 4, max: 4 }),
    geo: optBool("GeoJSON with geometry; keep limit small."),
    gebied: optStr("Area name ('Utrecht', 'provincie Gelderland', 'Lombok Utrecht'): rows inside it only. OGC API, ArcGIS, WFS."),
    point: optStr("Address, 'lat,lon' or RD 'x,y': the place on the map."),
    layer: optStr("Layer / collection id or name."),
    resource: optStr("Catalog resource: 1-based number or name part."),
    type: optOneOf("Force the access type of a direct URL.", QUERY_TYPES),
  }),
  readOnly: true,
  // Socrata (RDW) answered a 10 856-character URL (414 at 21 656, probed 2026-12): a long SoQL `where` fits
  argLimits: { where: 8000 },
  positional: ["dataset"],
  // CSV downloads (120 s route) and Socrata scans (90 s route) need more than the default 60 s
  deadlineSeconds: 180,
  handler(input) {
    return queryDataset(input);
  },
});

const overviewTool = defineTool({
  name: "overheid_catalog_overview",
  title: "data.overheid.nl catalog in numbers",
  description:
    "The data.overheid.nl catalog in numbers: datasets per organisation (the `org` slugs), format, license, access " +
    "rights, status and frequency. Use to find org slugs or describe the catalog.",
  parameters: Schema.Struct({}),
  readOnly: true,
  handler() {
    return catalogOverview();
  },
});

const getTool = defineTool({
  name: "overheid_get",
  raw: true,
  title: "GET or POST a government API URL",
  description:
    "GET a public URL (JSON or text, POST with `body`: RWS DD-API), for APIs overheid_query can't query " +
    "(SRU; not Woo: woo_*, not air quality: lucht_*, not tenders: tenderned_*, not bekendmakingen: bekendmakingen_*, not council documents: raad_*, not algorithms: algoritmes_*). URL patterns: overheid_sources `api.basis`. No key is sent; binaries and " +
    "JSON over 512 KB refused.",
  parameters: Schema.Struct({
    url: str("Full public http(s) URL.", { min: 8 }),
    body: optStr("Query body; makes it a POST (JSON, else a form)."),
  }),
  readOnly: true,
  // any host: 8 000 is under the common 8 KB request-line limit (nginx, Apache 8 190); RDW took 10 856 (probed 2026-12).
  // A body is a query, not an upload: 16 000 fits a DD-API request with a long location list.
  argLimits: { url: 8000, body: 16000 },
  positional: ["url"],
  handler(input) {
    return getUrl(input);
  },
});

const ckanTool = defineTool({
  name: "overheid_ckan",
  raw: true,
  title: "Raw data.overheid.nl CKAN action",
  description:
    "Any read-only CKAN action on data.overheid.nl (*_show, *_list, *_search, *_autocomplete), returning `result`: for " +
    "Solr q/fq, fl or facets that overheid_search_datasets can't express. OR needs text:(a OR b); pass `fl` (without it " +
    "rows ≤ 20).",
  parameters: Schema.Struct({
    action: str("CKAN action, e.g. 'package_search'.", { min: 3 }),
    params: optStr("Query string, e.g. 'q=luchtkwaliteit&rows=5&fl=name,title'."),
  }),
  readOnly: true,
  // data.overheid.nl CKAN answered a 3 067-character URL and failed (502) at 4 067 (probed 2026-12)
  argLimits: { params: 3000 },
  positional: ["action", "params"],
  handler(input) {
    return ckanAction(input);
  },
});

export const source: Source = {
  id: "overheid",
  name: "data.overheid.nl",
  homepage: "https://data.overheid.nl",
  // Licence, checked 2026-12-20: data.overheid.nl lists a licence per dataset (license_id), shown by overheid_dataset.
  licence: "per dataset: see licentie in overheid_dataset",
  description: "Which government source/API answers a data need; query Socrata/ArcGIS/OGC/WFS/CSV datasets",
  // catalog searches 1 h; datasets, overview and service metadata 24 h; bronhouder words 7 days
  defaultTtlSeconds: 3600,
  cacheMaxMb: 50,
  tools: [routeTool, searchTool, datasetTool, sourcesTool, queryTool, overviewTool, getTool, ckanTool],
};
