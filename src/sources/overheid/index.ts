/**
 * data.overheid.nl + curated government APIs: which source/API answers a data need (routing over a curated
 * registry plus the CKAN catalog of ~21 000 datasets), and querying a dataset through its own API (Socrata,
 * ArcGIS, OGC API Features, WFS, CSV). Handlers load lazily on first use.
 */
import { z } from "zod";
import { defineTool, type Source } from "../types.ts";

const catalogFilters = {
  org: z
    .string()
    .optional()
    .describe("Catalog organisation (harvester) slug, e.g. 'opendata-rdw-nl'."),
  theme: z.string().optional().describe("OWMS theme words, e.g. 'verkeer'."),
  formats: z
    .array(z.string())
    .optional()
    .describe("File types, any of, e.g. ['CSV'], ['WFS']."),
  author: z
    .string()
    .optional()
    .describe("Publisher (bronhouder) words, e.g. 'kiesraad'."),
  apiOnly: z.boolean().optional().describe("Only datasets with an API."),
  highValue: z.boolean().optional().describe("Only EU high-value datasets."),
  baseRegistry: z.boolean().optional().describe("Only basisregistraties (BAG, BRK, …)."),
  openOnly: z.boolean().optional().describe("Only public datasets."),
  since: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD")
    .optional()
    .describe("Catalog record changed on or after this date."),
};

const routeTool = defineTool({
  name: "overheid_route",
  title: "Which Dutch government source answers this data need",
  description:
    "START HERE for 'is there data on…/which API has…' about Dutch government data: matches ~25 curated sources and " +
    "the data.overheid.nl catalog. Returns bronnen (sibling `tools`: use those), catalogus (datasets, `toegang`), " +
    "niet_open (closed: say so), advies. `catalogus.let`: that place had no data; don't offer another place's.",
  inputSchema: z.object({
    question: z.string().min(2).describe("The data need in plain words."),
    top: z.number().int().min(1).max(50).default(8).describe("Catalog datasets to return."),
    ...catalogFilters,
  }),
  readOnly: true,
  positional: ["question"],
  async handler(input) {
    return (await import("./handlers.ts")).routeQuestion(input);
  },
});

const searchTool = defineTool({
  name: "overheid_search_datasets",
  title: "Search the data.overheid.nl catalog",
  description:
    "Search the data.overheid.nl catalog (~21 000 datasets) by words and filters (theme, org, format, recency); a " +
    "plain-language need goes to overheid_route. Words are ANDed; `zoekwijze` says how a miss was relaxed. Returns " +
    "total, facets, datasets (naam, toegang, niet_open).",
  inputSchema: z.object({
    query: z.string().optional().describe("Search words, e.g. 'fietsenstallingen'."),
    recent: z.boolean().optional().describe("Newest catalog changes first."),
    top: z.number().int().min(1).max(100).default(15).describe("Datasets to return."),
    ...catalogFilters,
  }),
  readOnly: true,
  positional: ["query"],
  async handler(input) {
    return (await import("./handlers.ts")).searchDatasets(input);
  },
});

const datasetTool = defineTool({
  name: "overheid_dataset",
  title: "One data.overheid.nl dataset in full",
  description:
    "One dataset's full catalog record: license, access rights, bronhouder, `toegang`, every resource URL. Use before " +
    "recommending a dataset, or to pick a `resource` for overheid_query.",
  inputSchema: z.object({
    id: z
      .string()
      .min(1)
      .describe("Dataset `naam` from a search, CKAN id or data.overheid.nl URL."),
  }),
  readOnly: true,
  positional: ["id"],
  async handler(input) {
    return (await import("./handlers.ts")).datasetDetails(input);
  },
});

const sourcesTool = defineTool({
  name: "overheid_sources",
  title: "Curated list of Dutch government data sources",
  description:
    "The curated registry of Dutch government data APIs. No query: all sources with API type, key need, sibling tools. " +
    "An id or topic: api.basis, docs, example, caveats (`let`). `geverifieerd: docs` = not checked live: say so.",
  inputSchema: z.object({
    query: z.string().optional().describe("Registry id or topic words, e.g. 'knmi', 'weer'."),
  }),
  readOnly: true,
  positional: ["query"],
  async handler(input) {
    return (await import("./handlers.ts")).listSources(input);
  },
});

const queryTool = defineTool({
  name: "overheid_query",
  title: "Query a dataset through its own API",
  description:
    "Rows from one dataset via its own API: Socrata (RDW), ArcGIS, OGC API (PDOK), WFS or CSV. Call `schema: true` " +
    "first: field names differ per source. Several resources/layers: pass `resource`/`layer` (the error lists them). " +
    "Returns request (cite it), totaal, rijen; Socrata/CSV values are strings.",
  inputSchema: z.object({
    dataset: z
      .string()
      .min(1)
      .describe("Catalog name or URL, RDW 4x4 id ('m9d7-ebf2'), or endpoint URL."),
    schema: z.boolean().optional().describe("Fields and types instead of rows."),
    filter: z
      .array(z.string())
      .optional()
      .describe(
        "ANDed 'veld=waarde' (or != > >= < <=, ~ contains), e.g. 'merk=TESLA'. '~' is slow on big tables: prefer " +
          "exact '=' (RDW: CAPITALS, kenteken without dashes).",
      ),
    where: z.string().optional().describe("Native filter: SoQL (Socrata) or SQL (ArcGIS)."),
    select: z.array(z.string()).optional().describe("Columns to return."),
    group: z.array(z.string()).optional().describe("Group by columns."),
    agg: z
      .string()
      .optional()
      .describe("With group/count: 'count' or 'sum|avg|min|max:veld'."),
    order: z.string().optional().describe("'veld' or 'veld desc'."),
    limit: z.number().int().min(1).max(1000).default(25).describe("Rows to return."),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Rows to skip; OGC API: offset + limit ≤ 10 000."),
    count: z
      .boolean()
      .optional()
      .describe("Only count matches (`totaal`)."),
    bbox: z
      .array(z.number())
      .length(4)
      .optional()
      .describe("[minLon, minLat, maxLon, maxLat], WGS84."),
    geo: z.boolean().optional().describe("GeoJSON with geometry; keep limit small."),
    layer: z.string().optional().describe("Layer / collection id or name."),
    resource: z.string().optional().describe("Catalog resource: 1-based number or name part."),
    type: z
      .enum(["socrata", "arcgis", "ogc-api", "wfs", "csv", "download"])
      .optional()
      .describe("Force the access type of a direct URL."),
  }),
  readOnly: true,
  positional: ["dataset"],
  async handler(input) {
    return (await import("./handlers.ts")).queryDataset(input);
  },
});

const overviewTool = defineTool({
  name: "overheid_catalog_overview",
  title: "data.overheid.nl catalog in numbers",
  description:
    "The data.overheid.nl catalog in numbers: datasets per organisation (the `org` slugs), format, license, access " +
    "rights, status and frequency. Use to find org slugs or describe the catalog.",
  inputSchema: z.object({}),
  readOnly: true,
  async handler() {
    return (await import("./handlers.ts")).catalogOverview();
  },
});

const getTool = defineTool({
  name: "overheid_get",
  raw: true,
  title: "GET a government API URL",
  description:
    "GET a public http(s) URL as JSON or text, for APIs overheid_query doesn't speak (Luchtmeetnet, Woo, TenderNed, " +
    "SRU). URL patterns: overheid_sources `api.basis`. No API key is sent; binaries and JSON over 512 KB are refused.",
  inputSchema: z.object({
    url: z
      .string()
      .min(8)
      .describe("Full public http(s) URL."),
  }),
  readOnly: true,
  positional: ["url"],
  async handler(input) {
    return (await import("./handlers.ts")).getUrl(input);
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
  inputSchema: z.object({
    action: z.string().min(3).describe("CKAN action, e.g. 'package_search'."),
    params: z
      .string()
      .optional()
      .describe("Query string, e.g. 'q=luchtkwaliteit&rows=5&fl=name,title'."),
  }),
  readOnly: true,
  positional: ["action", "params"],
  async handler(input) {
    return (await import("./handlers.ts")).ckanAction(input);
  },
});

export const source: Source = {
  id: "overheid",
  name: "data.overheid.nl",
  homepage: "https://data.overheid.nl",
  description: "Which government source/API answers a data need; query Socrata/ArcGIS/OGC/WFS/CSV datasets",
  // catalog searches 1 h; datasets, overview and service metadata 24 h; bronhouder words 7 days
  defaultTtlSeconds: 3600,
  cacheMaxMb: 50,
  tools: [routeTool, searchTool, datasetTool, sourcesTool, queryTool, overviewTool, getTool, ckanTool],
};
