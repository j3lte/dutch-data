/** Tool definitions for the Politie open data (dataderden.cbs.nl tables, api.politie.nl, CBS population, PDOK). */
import { z } from "zod";
import { defineTool } from "../types.ts";
import { breakdown, dataTable, geojson, profile, ranking, trend, yearToDate } from "./analyses.ts";
import { address, area, crimeTypes, findRegion, info, methodology, raw, tables } from "./discovery.ts";
import { bureaus, cases, MISSING_TYPES, nieuws, urgent, WANTED_TYPES, wijkagent, zaak } from "./live.ts";
import { DATASET_NAMES, LEVELS } from "./regions.ts";

// ---------- shared input fields ----------
// Descriptions are sent with every tools/list, so they stay one line each. The full region, period and category
// syntax, and the data caveats, live in skills/politie-data (SKILL.md "Inputs", references/*.md).

/** "Utrecht" is the gemeente; the suffixes pick the provincie / politie-eenheid. Ambiguous names fail with candidates. */
const REGION_EXAMPLES = "'Utrecht', 'Utrecht (PV)', 'Amsterdam (RE)'";

const REGIONS = z.string().trim().optional().describe(`Names/codes, comma list, one level: ${REGION_EXAMPLES}.`);

const LEVEL = z.enum(LEVELS).optional().describe("Level for name lookup.");

const CATEGORY = z
  .string()
  .trim()
  .optional()
  .describe("Fragment ('woning'), code ('1.1.1'), prefix ('1.4'), list or 'alle'.");

const PERIOD = z
  .string()
  .trim()
  .optional()
  .describe("laatste, laatste:N (N months), 2025, 2025-03, 2020..2025 or list.");

const PER_INHABITANT = z.boolean().default(false).describe("Add per-1000-inwoners rates.");

const MAX_ROWS = z
  .number()
  .int()
  .min(1)
  .max(100_000)
  .default(2_500)
  .describe("Refuse above N estimated rows.");

const DATASET = z.enum(DATASET_NAMES).default("misdrijven").describe("Register; opheldering: RE + NL only.");

const TOPIC = z
  .string()
  .trim()
  .optional()
  .describe("Measure, e.g. aangiften, relatief.");

const NEAR = z.string().trim().optional().describe("Address, postcode, plaats or 'lat,lon'.");

const RADIUS = z.number().positive().max(25).optional().describe("Km: 0.5, 2, 5 (default), 10 or 25.");

const LOCATION = z.string().trim().min(1).describe("Address, postcode, plaats, BU code or 'lat,lon'.");

const TABLE = z.string().trim().min(1).describe("Table id, e.g. 47013NED.");

const TOP = "Max results.";

/** api.politie.nl ignores free text on gezocht/vermist, so the tools filter a bounded scan themselves. */
const SEARCH = "Client-side text filter over 200 items.";

// ---------- discovery ----------

const tablesTool = defineTool({
  name: "politie_tables",
  title: "List Politie open data tables",
  description:
    "The 12 Politie tables with period, last change and rows. Data tools pick tables themselves.",
  inputSchema: z.object({}),
  readOnly: true,
  handler: () => tables(),
});

const infoTool = defineTool({
  name: "politie_table_info",
  title: "Politie table dimensions and topics",
  description: "Dimensions, topics, latest period and next update of one table. Use before politie_raw.",
  inputSchema: z.object({ table: TABLE }),
  readOnly: true,
  positional: ["table"],
  handler: (input) => info(input.table),
});

const methodologyTool = defineTool({
  name: "politie_methodology",
  title: "Politie table methodology text",
  description: "A table's toelichting: definitions, series breaks, release rhythm.",
  inputSchema: z.object({
    table: TABLE,
    section: z.number().int().min(1).max(5).optional().describe("Only section N (1 toelichting, 2 definities, …)."),
  }),
  readOnly: true,
  positional: ["table"],
  handler: (input) => methodology(input.table, input.section),
});

const findRegionTool = defineTool({
  name: "politie_find_region",
  title: "Find Politie region codes",
  description: "Region codes by name, any level. For ambiguous names and wijk/buurt codes.",
  inputSchema: z.object({
    query: z.string().trim().min(1).describe("Name or part, e.g. 'jordaan'."),
    level: z.enum(LEVELS).optional().describe("Only this level."),
    gemeente: z.string().trim().optional().describe("Wijk/buurt search within this gemeente."),
    top: z.number().int().min(1).max(200).default(50).describe(TOP),
  }),
  readOnly: true,
  positional: ["query"],
  handler: (input) => findRegion(input.query, input.level, input.gemeente, input.top),
});

const crimeTypesTool = defineTool({
  name: "politie_crime_types",
  title: "Crime and overlast categories",
  description:
    "Category codes: 59 crime types (0.0.0 total, 1.4 geweld) or 9 overlast types (E33 verward).",
  inputSchema: z.object({
    query: z.string().trim().optional().describe("Name fragment, code or prefix ('inbraak', '1.4')."),
    dataset: DATASET,
  }),
  readOnly: true,
  positional: ["query"],
  handler: (input) => crimeTypes(input.query, input.dataset),
});

const ONE_REGION = `One name/code: ${REGION_EXAMPLES}.`;

const areaTool = defineTool({
  name: "politie_area",
  title: "Region hierarchy and inhabitants",
  description:
    "A region's parents (provincie, eenheid, veiligheidsregio), member gemeenten and inwoners.",
  inputSchema: z.object({
    region: z.string().trim().min(1).describe(ONE_REGION),
    level: LEVEL,
  }),
  readOnly: true,
  positional: ["region"],
  handler: (input) => area(input.region, input.level),
});

const addressTool = defineTool({
  name: "politie_address",
  title: "Address to CBS codes",
  description:
    "Geocode a place via PDOK: coordinates, gemeente/wijk/buurt codes, eenheid. `benadering: true` = fuzzy.",
  inputSchema: z.object({ location: LOCATION }),
  readOnly: true,
  positional: ["location"],
  handler: (input) => address(input.location),
});

// ---------- data ----------

const dataFields = { regions: REGIONS, level: LEVEL, period: PERIOD, perInhabitant: PER_INHABITANT, maxRows: MAX_ROWS };

const crimesTool = defineTool({
  name: "politie_crimes",
  title: "Registered crime per region",
  description:
    "Registered crimes, aangiften, internetaangiften per region × type × period. Registered ≠ actual crime; null = unknown, not 0.",
  inputSchema: z.object({ ...dataFields, category: CATEGORY }),
  readOnly: true,
  positional: ["regions"],
  handler: (input) =>
    dataTable("misdrijven", { regions: input.regions, level: input.level, category: input.category, period: input.period, perInhabitant: input.perInhabitant, maxRows: input.maxRows }),
});

const nuisanceTool = defineTool({
  name: "politie_nuisance",
  title: "Registered overlast per region",
  description: "Registered overlast meldingen (not crimes) per region × type × period, e.g. verward persoon (E33).",
  inputSchema: z.object({ ...dataFields, category: CATEGORY }),
  readOnly: true,
  positional: ["regions"],
  handler: (input) =>
    dataTable("overlast", { regions: input.regions, level: input.level, category: input.category, period: input.period, perInhabitant: input.perInhabitant, maxRows: input.maxRows }),
});

const clearanceTool = defineTool({
  name: "politie_clearance",
  title: "Clearance rates (ophelderingen)",
  description: "Ophelderingen and % per politie-eenheid and NL only, quarterly. Hidden since Oct 2024: null, not 0.",
  inputSchema: z.object({
    regions: z.string().trim().optional().describe("Eenheden, comma list: 'Amsterdam (RE)', RE05, NL01."),
    category: CATEGORY,
    period: PERIOD,
    maxRows: MAX_ROWS,
  }),
  readOnly: true,
  positional: ["regions"],
  handler: (input) => dataTable("opheldering", { regions: input.regions, category: input.category, period: input.period, maxRows: input.maxRows }),
});

const responseTool = defineTool({
  name: "politie_response_times",
  title: "Prio 1 response times",
  description: "Prio 1 response times per gemeente: meldingen, time buckets, % on site within 15 min.",
  inputSchema: z.object({ regions: REGIONS, level: LEVEL, period: PERIOD, maxRows: MAX_ROWS }),
  readOnly: true,
  positional: ["regions"],
  handler: (input) => dataTable("reactietijd", { regions: input.regions, level: input.level, period: input.period, maxRows: input.maxRows }),
});

// ---------- analyses ----------

const seriesFields = { regions: REGIONS, level: LEVEL, category: CATEGORY, perInhabitant: PER_INHABITANT, dataset: DATASET, topic: TOPIC, maxRows: MAX_ROWS };

const trendTool = defineTool({
  name: "politie_trend",
  title: "Yearly trend with % change",
  description:
    "Yearly series with % change (default 10 years). The partial current year gets no %: use politie_year_to_date.",
  inputSchema: z.object({
    ...seriesFields,
    from: z.string().regex(/^\d{4}$/).optional().describe("First year (default latest-9)."),
    to: z.string().regex(/^\d{4}$/).optional().describe("Last year (default latest)."),
  }),
  readOnly: true,
  positional: ["regions"],
  handler: (input) => trend(input),
});

const ytdTool = defineTool({
  name: "politie_year_to_date",
  title: "Year to date vs a year earlier",
  description:
    "This year so far (or rolling 12 months) vs a year earlier. Counts only, no % topics.",
  inputSchema: z.object({
    ...seriesFields,
    rolling: z.boolean().default(false).describe("Last 12 months vs the 12 before."),
  }),
  readOnly: true,
  positional: ["regions"],
  handler: (input) => yearToDate(input),
});

const breakdownTool = defineTool({
  name: "politie_breakdown",
  title: "Which crime types dominate",
  description: "Each category of one region ranked by count, with aandeelPct, per period.",
  inputSchema: z.object({
    region: z.string().trim().optional().describe(ONE_REGION),
    level: LEVEL,
    period: PERIOD,
    top: z.number().int().min(1).max(59).default(25).describe("Categories per period."),
    dataset: DATASET,
    topic: TOPIC,
  }),
  readOnly: true,
  positional: ["region"],
  handler: (input) => breakdown(input),
});

/** Areas are compared on one number: one category, never the total plus its sub-types. */
const AREA_CATEGORY = z
  .string()
  .trim()
  .optional()
  .describe("ONE type (code or fragment); 'alle' = total.");

const areaFields = {
  level: z.enum(LEVELS).default("gemeente").describe("Areas to rank."),
  within: z.string().trim().optional().describe("Provincie/eenheid/VR (gemeenten) or gemeente (wijk/buurt)."),
  category: AREA_CATEGORY,
  period: PERIOD,
  perInhabitant: PER_INHABITANT.describe("Rank by per-1000 rate."),
  minInhabitants: z.number().int().min(0).optional().describe("Min inwoners for rates (default 500 wijk/buurt, 5000 gemeente)."),
  compareTo: z.string().trim().optional().describe("Period to compare with; ranks by change."),
  minBase: z.number().int().min(0).default(20).describe("Min compareTo count (summed base for % topics)."),
  dataset: DATASET,
  topic: TOPIC,
};

const rankingTool = defineTool({
  name: "politie_ranking",
  title: "Rank areas",
  description:
    "Rank areas on one category by count, per-1000 rate or change. Counts favour big cities: use perInhabitant for 'veiligste'.",
  inputSchema: z.object({
    ...areaFields,
    ascending: z.boolean().default(false).describe("Lowest first (safest)."),
    top: z.number().int().min(1).max(500).default(25).describe(TOP),
  }),
  readOnly: true,
  handler: (input) => ranking(input),
});

const geojsonTool = defineTool({
  name: "politie_geojson",
  outputFormat: "json",
  title: "Choropleth GeoJSON",
  description:
    "GeoJSON for a crime map of one category. Large: keep within a provincie or gemeente. Values only: politie_ranking.",
  inputSchema: z.object({
    ...areaFields,
    maxFeatures: z.number().int().min(1).max(600).default(50).describe("Feature cap, highest values kept."),
    precision: z.number().int().min(2).max(5).default(3).describe("Coordinate decimals (3 = 100 m)."),
  }),
  readOnly: true,
  handler: (input) => geojson(input),
});

const profileTool = defineTool({
  name: "politie_neighbourhood_profile",
  title: "Safety profile of an address or buurt",
  description:
    "Safety of an address/buurt: 12-month crime for buurt vs wijk vs gemeente, top types, overlast, wijkagent.",
  inputSchema: z.object({ location: LOCATION.describe("Address, postcode or BU code; not a plaats.") }),
  readOnly: true,
  positional: ["location"],
  handler: (input) => profile(input.location),
});

// ---------- api.politie.nl ----------

const wantedTool = defineTool({
  name: "politie_wanted",
  title: "Wanted persons and witness appeals",
  description:
    "Current opsporingsberichten (wanted, getuigenoproepen, …); full text: politie_case. Real people: quote, link url.",
  inputSchema: z.object({
    type: z.enum(WANTED_TYPES).optional().describe("Only this type."),
    near: NEAR,
    radiusKm: RADIUS,
    search: z.string().trim().optional().describe(SEARCH),
    openOnly: z.boolean().default(false).describe("Skip solved cases."),
    top: z.number().int().min(1).max(100).default(25).describe(TOP),
  }),
  readOnly: true,
  handler: (input) => cases("gezocht", input),
});

const missingTool = defineTool({
  name: "politie_missing",
  title: "Missing persons",
  description:
    "Current missing-person notices, like politie_wanted. Real people: quote, link url, don't speculate.",
  inputSchema: z.object({
    type: z.enum(MISSING_TYPES).optional().describe("Only this type."),
    near: NEAR,
    radiusKm: RADIUS,
    search: z.string().trim().optional().describe(SEARCH),
    openOnly: z.boolean().default(false).describe("Skip found persons."),
    top: z.number().int().min(1).max(100).default(25).describe(TOP),
  }),
  readOnly: true,
  handler: (input) => cases("vermist", input),
});

const caseTool = defineTool({
  name: "politie_case",
  title: "One wanted/missing case",
  description: "Full text and signalementen of one case (uuid from politie_wanted/politie_missing).",
  inputSchema: z.object({ uuid: z.string().trim().regex(/^[0-9A-Za-z-]{8,64}$/).describe("Uuid from the list.") }),
  readOnly: true,
  positional: ["uuid"],
  handler: (input) => zaak(input.uuid),
});

const newsTool = defineTool({
  name: "politie_news",
  title: "Police news",
  description: "Police news, newest first: text search, date range, radius.",
  inputSchema: z.object({
    query: z.string().trim().optional().describe("Search text ('inbraak')."),
    near: NEAR,
    radiusKm: RADIUS,
    from: z.string().trim().optional().describe("From date, YYYY-MM-DD."),
    to: z.string().trim().optional().describe("Until date, YYYY-MM-DD."),
    top: z.number().int().min(1).max(100).default(25).describe(TOP),
  }),
  readOnly: true,
  positional: ["query"],
  handler: (input) => nieuws(input),
});

const officerTool = defineTool({
  name: "politie_community_officer",
  title: "Wijkagent for an address",
  description: "The responsible wijkagent(en) for an address, plus nearby ones.",
  inputSchema: z.object({
    location: LOCATION,
    top: z.number().int().min(1).max(25).default(10).describe(TOP),
  }),
  readOnly: true,
  positional: ["location"],
  handler: (input) => wijkagent(input.location, input.top),
});

const stationsTool = defineTool({
  name: "politie_stations",
  title: "Police stations near a place",
  description: "Police stations near a place: address, distance, opening hours.",
  inputSchema: z.object({
    location: LOCATION,
    radiusKm: RADIUS,
    top: z.number().int().min(1).max(10).default(10).describe(TOP),
  }),
  readOnly: true,
  positional: ["location"],
  handler: (input) => bureaus(input.location, input.radiusKm, input.top),
});

const urgentTool = defineTool({
  name: "politie_urgent",
  title: "Urgent police message",
  description: "Current urgent police message (warning, child alert); usually none.",
  inputSchema: z.object({}),
  readOnly: true,
  handler: () => urgent(),
});

// ---------- raw ----------

const rawTool = defineTool({
  name: "politie_raw",
  raw: true,
  title: "Raw OData on a Politie table",
  description:
    "Raw OData v3 GET on a Politie table. Keys are space-padded ('NL01  '); only eq/or filter reliably; $orderby/$count ignored.",
  inputSchema: z.object({
    table: TABLE,
    entity: z.string().trim().default("TypedDataSet").describe("TypedDataSet, DataProperties, TableInfos or a dimension."),
    params: z
      .union([z.record(z.string(), z.union([z.string(), z.number()])), z.string()])
      .optional()
      .describe("OData options or query string, e.g. {\"$filter\": \"…\", \"$select\": \"…\"}."),
    limit: z.number().int().min(1).max(10_000).default(25).describe(TOP),
    feed: z.boolean().default(false).describe("Use the ODataFeed (over 10 000 rows, $skip)."),
  }),
  readOnly: true,
  positional: ["table", "entity"],
  handler: (input) => raw(input.table, input.entity, input.params, input.limit, input.feed),
});

export const tools = [
  tablesTool,
  infoTool,
  methodologyTool,
  findRegionTool,
  crimeTypesTool,
  areaTool,
  addressTool,
  crimesTool,
  nuisanceTool,
  clearanceTool,
  responseTool,
  trendTool,
  ytdTool,
  breakdownTool,
  rankingTool,
  geojsonTool,
  profileTool,
  wantedTool,
  missingTool,
  caseTool,
  newsTool,
  officerTool,
  stationsTool,
  urgentTool,
  rawTool,
];
