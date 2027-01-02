/** Tool definitions for the Politie open data (dataderden.cbs.nl tables, api.politie.nl, CBS population, PDOK). */
import { Effect, Schema } from "effect";
import { boolDefault, intDefault, oneOfDefault, optInt, optOneOf, optStr, str, strDefault } from "../../core/schema.ts";
import { inputError } from "../../core/errors.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { breakdown, dataTable, geojson, profile, ranking, trend, yearToDate } from "./analyses.ts";
import { address, area, crimeTypes, findRegion, info, methodology, raw, tables } from "./discovery.ts";
import { SEASON_YEARS, seasonality } from "./seasonality.ts";
import { bureaus, cases, MISSING_TYPES, nieuws, urgent, WANTED_TYPES, wijkagent, zaak } from "./live.ts";
import { MAX_ROWS_CEILING } from "./query.ts";
import { DATASET_NAMES, LEVELS } from "./regions.ts";

// ---------- shared input fields ----------
// Descriptions are sent with every tools/list, so they stay one line each. The full region, period and category
// syntax, and the data caveats, live in skills/politie-data (SKILL.md "Inputs", references/*.md).
// Text fields trim on decode (`trim: true`), as zod's `.trim()` did.

/** "Utrecht" is the gemeente; the suffixes pick the provincie / politie-eenheid. Ambiguous names fail with candidates. */
const REGION_EXAMPLES = "'Utrecht', 'Utrecht (PV)', 'Amsterdam (RE)'";

const TRIM = { trim: true } as const;

const REGIONS = optStr(`Names/codes, comma list, one level: ${REGION_EXAMPLES}.`, { ...TRIM, commaList: true });

const LEVEL = optOneOf("Level for name lookup.", LEVELS);

const CATEGORY = optStr("Fragment ('woning'), code ('1.1.1'), prefix ('1.4'), list or 'alle'.", { ...TRIM, commaList: true });

const PERIOD = optStr("laatste, laatste:N (N months), 2025, 2025-03, 2020..2025 or list.", { ...TRIM, commaList: true });

function perInhabitant(description: string) {
  return boolDefault(description, false);
}

const PER_INHABITANT = perInhabitant("Add per-1000-inwoners rates.");

const MAX_ROWS = intDefault("Refuse above N estimated rows.", 2_500, { min: 1, max: MAX_ROWS_CEILING });

const DATASET = oneOfDefault("Register; opheldering: RE + NL only.", DATASET_NAMES, "misdrijven");

const TOPIC = optStr("Measure, e.g. aangiften, relatief.", TRIM);

const NEAR = optStr("Address, postcode, plaats or 'lat,lon'.", TRIM);

/** Positive and at most 25 km; api.politie.nl honours only 0.5, 2, 5, 10, 25 (live.ts snaps up). */
const RADIUS = Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(25)).annotate({ description: "Km: 0.5, 2, 5 (default), 10 or 25." }));

function location(description: string) {
  return str(description, { min: 1, trim: true });
}

const LOCATION = location("Address, postcode, plaats, BU code or 'lat,lon'.");

const TABLE = str("Table id, e.g. 47013NED.", { min: 1, trim: true });

const TOP = "Max results.";

/** api.politie.nl ignores free text on gezocht/vermist, so the tools filter a bounded scan themselves. */
const SEARCH = "Client-side text filter over 200 items.";

const YEAR = /^\d{4}$/;

/** Every tool whose code paths can run an observation query (politie TypedDataSet, CBS population/Gebieden). */
const OBSERVATIONS = 180;

// ---------- discovery ----------

const tablesTool = defineTool({
  name: "politie_tables",
  title: "List Politie open data tables",
  description:
    "The 12 Politie tables with period, last change and rows. Data tools pick tables themselves.",
  parameters: Schema.Struct({}),
  readOnly: true,
  handler() {
    return tables();
  },
});

const infoTool = defineTool({
  name: "politie_table_info",
  title: "Politie table dimensions and topics",
  description: "Dimensions, topics, latest period and next update of one table. Use before politie_raw.",
  parameters: Schema.Struct({ table: TABLE }),
  readOnly: true,
  positional: ["table"],
  handler(input) {
    return info(input.table);
  },
});

const methodologyTool = defineTool({
  name: "politie_methodology",
  title: "Politie table methodology text",
  description: "A table's toelichting: definitions, series breaks, release rhythm.",
  parameters: Schema.Struct({
    table: TABLE,
    section: optInt("Only section N (1 toelichting, 2 definities, …).", { min: 1, max: 5 }),
  }),
  readOnly: true,
  positional: ["table"],
  handler(input) {
    return methodology(input.table, input.section);
  },
});

const findRegionTool = defineTool({
  name: "politie_find_region",
  title: "Find Politie region codes",
  description: "Region codes by name, any level, exact names first. For ambiguous names and wijk/buurt codes. More than `top` hits: `{totaal, let, regios}`.",
  parameters: Schema.Struct({
    query: str("Name or part, e.g. 'jordaan'.", { min: 1, trim: true }),
    level: optOneOf("Only this level.", LEVELS),
    gemeente: optStr("Wijk/buurt search within this gemeente.", TRIM),
    top: intDefault(TOP, 50, { min: 1, max: 200 }),
  }),
  readOnly: true,
  positional: ["query"],
  handler(input) {
    return findRegion(input.query, input.level, input.gemeente, input.top);
  },
});

const crimeTypesTool = defineTool({
  name: "politie_crime_types",
  title: "Crime and overlast categories",
  description:
    "Category codes: 59 crime types (0.0.0 total, 1.4 geweld) or 9 overlast types (E33 verward).",
  parameters: Schema.Struct({
    query: optStr("Name fragment, code or prefix ('inbraak', '1.4').", TRIM),
    dataset: DATASET,
  }),
  readOnly: true,
  positional: ["query"],
  handler(input) {
    return crimeTypes(input.query, input.dataset);
  },
});

const ONE_REGION = `One name/code: ${REGION_EXAMPLES}.`;

const areaTool = defineTool({
  name: "politie_area",
  title: "Region hierarchy and inhabitants",
  description:
    "A region's parents (provincie, eenheid, veiligheidsregio), member gemeenten and inwoners.",
  parameters: Schema.Struct({
    region: str(ONE_REGION, { min: 1, trim: true }),
    level: LEVEL,
  }),
  readOnly: true,
  deadlineSeconds: OBSERVATIONS,
  positional: ["region"],
  handler(input) {
    return area(input.region, input.level);
  },
});

const addressTool = defineTool({
  name: "politie_address",
  title: "Address to CBS codes",
  description:
    "Geocode a place via PDOK: coordinates, gemeente/wijk/buurt codes, eenheid. `benadering: true` = fuzzy.",
  parameters: Schema.Struct({ location: LOCATION }),
  readOnly: true,
  deadlineSeconds: OBSERVATIONS,
  positional: ["location"],
  handler(input) {
    return address(input.location);
  },
});

// ---------- data ----------

const dataFields = { regions: REGIONS, level: LEVEL, period: PERIOD, perInhabitant: PER_INHABITANT, maxRows: MAX_ROWS };

const crimesTool = defineTool({
  name: "politie_crimes",
  title: "Registered crime per region",
  description:
    "Registered crimes, aangiften, internetaangiften per region × type × period. Registered ≠ actual crime; null = unknown, not 0. " +
    "perInhabitant true adds `inwoners` and a `_per_1000` column per count.",
  parameters: Schema.Struct({ ...dataFields, category: CATEGORY }),
  readOnly: true,
  deadlineSeconds: OBSERVATIONS,
  positional: ["regions"],
  handler(input) {
    return dataTable("misdrijven", { regions: input.regions, level: input.level, category: input.category, period: input.period, perInhabitant: input.perInhabitant, maxRows: input.maxRows });
  },
});

const nuisanceTool = defineTool({
  name: "politie_nuisance",
  title: "Registered overlast per region",
  description: "Registered overlast meldingen (not crimes) per region × type × period, e.g. verward persoon (E33).",
  parameters: Schema.Struct({ ...dataFields, category: CATEGORY }),
  readOnly: true,
  deadlineSeconds: OBSERVATIONS,
  positional: ["regions"],
  handler(input) {
    return dataTable("overlast", { regions: input.regions, level: input.level, category: input.category, period: input.period, perInhabitant: input.perInhabitant, maxRows: input.maxRows });
  },
});

const clearanceTool = defineTool({
  name: "politie_clearance",
  title: "Clearance rates (ophelderingen)",
  description: "Ophelderingen and % per politie-eenheid and NL only, quarterly. Hidden since Oct 2024: null, not 0.",
  parameters: Schema.Struct({
    regions: optStr("Eenheden, comma list: 'Amsterdam (RE)', RE05, NL01.", { ...TRIM, commaList: true }),
    category: CATEGORY,
    period: PERIOD,
    maxRows: MAX_ROWS,
  }),
  readOnly: true,
  deadlineSeconds: OBSERVATIONS,
  positional: ["regions"],
  handler(input) {
    return dataTable("opheldering", { regions: input.regions, category: input.category, period: input.period, maxRows: input.maxRows });
  },
});

const responseTool = defineTool({
  name: "politie_response_times",
  title: "Prio 1 response times",
  description: "Prio 1 response times per gemeente: meldingen, time buckets, % on site within 15 min.",
  parameters: Schema.Struct({ regions: REGIONS, level: LEVEL, period: PERIOD, maxRows: MAX_ROWS }),
  readOnly: true,
  deadlineSeconds: OBSERVATIONS,
  positional: ["regions"],
  handler(input) {
    return dataTable("reactietijd", { regions: input.regions, level: input.level, period: input.period, maxRows: input.maxRows });
  },
});

// ---------- analyses ----------

const seriesFields = { regions: REGIONS, level: LEVEL, category: CATEGORY, perInhabitant: PER_INHABITANT, dataset: DATASET, topic: TOPIC, maxRows: MAX_ROWS };

const trendTool = defineTool({
  name: "politie_trend",
  title: "Yearly trend with % change",
  description:
    "Yearly series with % change (default 10). Registered ≠ actual crime. The partial current year gets no %: politie_year_to_date. perMaand: mean per calendar month + seasonal index.",
  parameters: Schema.Struct({
    ...seriesFields,
    from: optStr("First year (default latest-9).", { pattern: YEAR }),
    to: optStr("Last year (default latest; perMaand: latest whole year).", { pattern: YEAR }),
    perMaand: boolDefault("Mean per calendar month over whole years, index vs mean month.", false),
    years: optInt(`perMaand: whole years back from to (default ${SEASON_YEARS}); not with from.`, { min: 1, max: 15 }),
  }),
  readOnly: true,
  deadlineSeconds: OBSERVATIONS,
  positional: ["regions"],
  handler(input) {
    if (input.perMaand) return seasonality(input);
    if (input.years !== undefined) return Effect.fail(inputError("years works with perMaand only", "Add perMaand true, or use from/to for a yearly trend."));
    return trend(input);
  },
});

const ytdTool = defineTool({
  name: "politie_year_to_date",
  title: "Year to date vs a year earlier",
  description:
    "This year so far (or rolling 12 months) vs a year earlier. Counts only, no % topics.",
  parameters: Schema.Struct({
    ...seriesFields,
    rolling: boolDefault("Last 12 months vs the 12 before.", false),
  }),
  readOnly: true,
  deadlineSeconds: OBSERVATIONS,
  positional: ["regions"],
  handler(input) {
    return yearToDate(input);
  },
});

const breakdownTool = defineTool({
  name: "politie_breakdown",
  title: "Which crime types dominate",
  description: "Each category of one region ranked by count, with aandeelPct, per period.",
  parameters: Schema.Struct({
    region: optStr(ONE_REGION, TRIM),
    level: LEVEL,
    period: PERIOD,
    top: intDefault("Categories per period.", 25, { min: 1, max: 59 }),
    dataset: DATASET,
    topic: TOPIC,
  }),
  readOnly: true,
  deadlineSeconds: OBSERVATIONS,
  positional: ["region"],
  handler(input) {
    return breakdown(input);
  },
});

/** Areas are compared on one number: one category, never the total plus its sub-types. */
const AREA_CATEGORY = optStr("ONE type (code or fragment); 'alle' = total.", TRIM);

const areaFields = {
  level: oneOfDefault("Areas to rank.", LEVELS, "gemeente"),
  within: optStr("Provincie/eenheid/VR (gemeenten) or gemeente (wijk/buurt).", TRIM),
  category: AREA_CATEGORY,
  period: PERIOD,
  perInhabitant: perInhabitant("Rank by per-1000 rate."),
  minInhabitants: optInt("Min inwoners for rates (default 500 wijk/buurt, 5000 gemeente).", { min: 0 }),
  compareTo: optStr("Period to compare with; ranks by change.", TRIM),
  minBase: intDefault("Min compareTo count (summed base for % topics).", 20, { min: 0 }),
  dataset: DATASET,
  topic: TOPIC,
};

const rankingTool = defineTool({
  name: "politie_ranking",
  title: "Rank areas",
  description:
    "Rank areas by count, per-1000 rate or change. Registered ≠ actual crime. Counts favour big cities: use perInhabitant for 'veiligste'. compareTo compares equal months.",
  parameters: Schema.Struct({
    ...areaFields,
    ascending: boolDefault("Lowest first (safest).", false),
    top: intDefault(TOP, 25, { min: 1, max: 500 }),
  }),
  readOnly: true,
  deadlineSeconds: OBSERVATIONS,
  handler(input) {
    return ranking(input);
  },
});

const geojsonTool = defineTool({
  name: "politie_geojson",
  outputFormat: "json",
  title: "Choropleth GeoJSON",
  description:
    "GeoJSON for a crime map of one category. Large: keep within a provincie or gemeente. Values only: politie_ranking. Bare boundaries, no figures: dutch_data_map.",
  parameters: Schema.Struct({
    ...areaFields,
    maxFeatures: intDefault("Feature cap, highest values kept.", 50, { min: 1, max: 600 }),
    precision: intDefault("Coordinate decimals (3 = 100 m).", 3, { min: 2, max: 5 }),
  }),
  readOnly: true,
  deadlineSeconds: OBSERVATIONS,
  handler(input) {
    return geojson(input);
  },
});

const profileTool = defineTool({
  name: "politie_neighbourhood_profile",
  title: "Safety profile of an address or buurt",
  description:
    "Safety of an address/buurt: 12-month crime for buurt vs wijk vs gemeente, top types, overlast, wijkagent.",
  parameters: Schema.Struct({ location: location("Address, postcode or BU code; not a plaats.") }),
  readOnly: true,
  deadlineSeconds: OBSERVATIONS,
  positional: ["location"],
  handler(input) {
    return profile(input.location);
  },
});

// ---------- api.politie.nl ----------

const wantedTool = defineTool({
  name: "politie_wanted",
  title: "Wanted persons and witness appeals",
  description:
    "Current opsporingsberichten (wanted, getuigenoproepen, …); full text: politie_case. Real people: quote, link url.",
  parameters: Schema.Struct({
    type: optOneOf("Only this type.", WANTED_TYPES),
    near: NEAR,
    radiusKm: RADIUS,
    search: optStr(SEARCH, TRIM),
    openOnly: boolDefault("Skip solved cases.", false),
    top: intDefault(TOP, 25, { min: 1, max: 100 }),
  }),
  readOnly: true,
  handler(input) {
    return cases("gezocht", input);
  },
});

const missingTool = defineTool({
  name: "politie_missing",
  title: "Missing persons",
  description:
    "Current missing-person notices, like politie_wanted. Real people: quote, link url, don't speculate.",
  parameters: Schema.Struct({
    type: optOneOf("Only this type.", MISSING_TYPES),
    near: NEAR,
    radiusKm: RADIUS,
    search: optStr(SEARCH, TRIM),
    openOnly: boolDefault("Skip found persons.", false),
    top: intDefault(TOP, 25, { min: 1, max: 100 }),
  }),
  readOnly: true,
  handler(input) {
    return cases("vermist", input);
  },
});

const caseTool = defineTool({
  name: "politie_case",
  title: "One wanted/missing case",
  description: "Full text and signalementen of one case (uuid from politie_wanted/politie_missing).",
  parameters: Schema.Struct({ uuid: str("Uuid from the list.", { pattern: /^[0-9A-Za-z-]{8,64}$/, trim: true }) }),
  readOnly: true,
  positional: ["uuid"],
  handler(input) {
    return zaak(input.uuid);
  },
});

const newsTool = defineTool({
  name: "politie_news",
  title: "Police news",
  description: "Police news, newest first: text search, date range, radius.",
  parameters: Schema.Struct({
    query: optStr("Search text ('inbraak').", TRIM),
    near: NEAR,
    radiusKm: RADIUS,
    from: optStr("From date, YYYY-MM-DD.", TRIM),
    to: optStr("Until date, YYYY-MM-DD.", TRIM),
    top: intDefault(TOP, 25, { min: 1, max: 100 }),
  }),
  readOnly: true,
  positional: ["query"],
  handler(input) {
    return nieuws(input);
  },
});

const officerTool = defineTool({
  name: "politie_community_officer",
  title: "Wijkagent for an address",
  description: "The responsible wijkagent(en) for an address, plus nearby ones.",
  parameters: Schema.Struct({
    location: LOCATION,
    top: intDefault(TOP, 10, { min: 1, max: 25 }),
  }),
  readOnly: true,
  positional: ["location"],
  handler(input) {
    return wijkagent(input.location, input.top);
  },
});

const stationsTool = defineTool({
  name: "politie_stations",
  title: "Police stations near a place",
  description: "Police stations near a place: address, distance, opening hours.",
  parameters: Schema.Struct({
    location: LOCATION,
    radiusKm: RADIUS,
    top: intDefault(TOP, 10, { min: 1, max: 10 }),
  }),
  readOnly: true,
  positional: ["location"],
  handler(input) {
    return bureaus(input.location, input.radiusKm, input.top);
  },
});

const urgentTool = defineTool({
  name: "politie_urgent",
  title: "Urgent police message",
  description: "Current urgent police message (warning, child alert); usually none.",
  parameters: Schema.Struct({}),
  readOnly: true,
  handler() {
    return urgent();
  },
});

// ---------- raw ----------

const rawTool = defineTool({
  name: "politie_raw",
  raw: true,
  title: "Raw OData on a Politie table",
  description:
    "Raw OData v3 GET on a Politie table. Keys are space-padded ('NL01  '); only eq/or filter reliably; $orderby/$count ignored.",
  parameters: Schema.Struct({
    table: TABLE,
    entity: strDefault("TypedDataSet, DataProperties, TableInfos or a dimension.", "TypedDataSet", TRIM),
    params: Schema.optionalKey(
      Schema.Union([Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Finite])), Schema.String]).annotate({
        description: 'OData options or query string, e.g. {"$filter": "…", "$select": "…"}.',
      }),
    ),
    limit: intDefault(TOP, 25, { min: 1, max: 10_000 }),
    feed: boolDefault("Use the ODataFeed (over 10 000 rows, $skip).", false),
  }),
  readOnly: true,
  // dataderden.cbs.nl answered a 6 103-character URL and refused (400) 8 103 (probed 2026-12)
  argLimits: { params: 6000 },
  deadlineSeconds: OBSERVATIONS,
  positional: ["table", "entity"],
  handler(input) {
    return raw(input.table, input.entity, input.params, input.limit, input.feed);
  },
});

export const tools: readonly ToolDef[] = [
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
