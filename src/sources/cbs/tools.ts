/**
 * CBS StatLine tools: discovery (search → info → codes / methodology), generic queries on any table, and
 * shortcuts for demographics, neighbourhoods and regional classifications.
 */
import { z } from "zod";
import { ToolInputError } from "../../errors.ts";
import { defineTool, type ToolDef } from "../types.ts";
import { migration, migrationByCountry, origin, population, pyramid } from "./demography.ts";
import { codes, methodology, rawQuery, searchTables, tableInfo } from "./explore.ts";
import { getMeta } from "./meta.ts";
import { neighbourhood } from "./neighbourhood.ts";
import { buildQuery, MAX_ROWS, plan, planWithin, run } from "./query.ts";
import { geoSel, LEVELS, regionLookup } from "./regions.ts";
import { isGeo, isTime } from "./select.ts";

// ---------- shared field descriptions ----------

const TABLE = z
  .string()
  .trim()
  .min(1)
  .describe("Table id, e.g. `03759ned`.");
const REGIONS = z
  .string()
  .optional()
  .describe("Names or codes, comma list, e.g. `Utrecht (PV)`, `GM*`. Default NL01.");
const LEVEL = z
  .enum(LEVELS)
  .optional()
  .describe("All areas of this level.");
const WITHIN = z
  .string()
  .optional()
  .describe("Parent area for `level`, e.g. `Zeeland`.");
const PERIOD = z
  .string()
  .optional()
  .describe("`2025`, `2015..2025`, `2025-03`, `2025Q1`, `laatste`, `laatste:N` (N years).");
const SEX = z.string().optional().describe("`m`, `v`, `alle` (both as rows), `totaal`.");
const TOP = z.number().int().min(1).max(10_000).optional();
const TOP_ONE = "Server-side top N; needs exactly one measure.";
const AGE = z.string().optional().describe("Leeftijd titles or codes.");
const ASC = z.boolean().default(false).describe("Lowest first.");
const MAX_ROWS_FIELD = z
  .number()
  .int()
  .min(1)
  .max(100_000)
  .default(MAX_ROWS)
  .describe("Max estimated rows, else refused.");
const V3 = z.boolean().default(false).describe("Force OData v3 (when `let` says so).");

/** `filters` as object, JSON text or `Dim=values;Dim2=values` (CLI). */
/** Without a prototype: a dimension named "__proto__" stays an own key and is refused as unknown downstream. */
function filterRecord(): Record<string, string> {
  return Object.create(null) as Record<string, string>;
}

function parseFilters(f: Record<string, string> | string | undefined): Record<string, string> {
  if (f === undefined) return filterRecord();
  if (typeof f !== "string") return Object.assign(filterRecord(), f);
  const s = f.trim();
  if (!s) return filterRecord();
  if (s.startsWith("{")) {
    try {
      const j = JSON.parse(s) as Record<string, unknown>;
      const out = filterRecord();
      for (const k of Object.keys(j)) out[k] = String(j[k]);
      return out;
    } catch {
      throw new ToolInputError("filters is not valid JSON", 'Pass an object like {"Geslacht": "3000,4000"}.');
    }
  }
  const out = filterRecord();
  for (const part of s.split(";")) {
    if (!part.trim()) continue;
    const i = part.indexOf("=");
    if (i < 1) throw new ToolInputError(`filters: expected Dim=values, got "${part}"`, 'E.g. "Geslacht=3000,4000;Leeftijd=*" or {"Geslacht": "3000,4000"}.');
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

// ---------- discovery ----------

const searchTablesTool = defineTool({
  name: "cbs_search_tables",
  title: "Search CBS tables",
  description:
    "Find CBS StatLine tables (Dutch official statistics) by title words, when you lack a table id. All words must match; titles are " +
    "Dutch. Returns ids, title, period, status, best first. Next: cbs_table_info.",
  inputSchema: z.object({
    query: z.string().trim().min(1).describe("Title words, e.g. `werkloosheid gemeente`."),
    includeDiscontinued: z.boolean().default(false).describe("Include discontinued tables."),
    english: z.boolean().default(false).describe("English tables (`…ENG`) instead."),
    deep: z.boolean().default(false).describe("Also search table descriptions."),
    catalog: z.string().optional().describe("Third-party catalog, e.g. `Politie`; `derden` = all."),
    limit: z.number().int().min(1).max(100).default(15).describe("Max tables."),
  }),
  readOnly: true,
  positional: ["query"],
  handler: (input) => searchTables(input),
});

const tableInfoTool = defineTool({
  name: "cbs_table_info",
  title: "Describe a CBS table",
  description:
    "Structure of a CBS table: dimensions (code counts, periods, geo levels, groups), measures (id, title, unit), StatLine link " +
    "(`bron`). Call before cbs_query. Lists 40 measures unless `all`.",
  inputSchema: z.object({
    table: TABLE,
    all: z.boolean().default(false).describe("Every measure, code example and group."),
    v3: V3,
  }),
  readOnly: true,
  positional: ["table"],
  handler: (input) => tableInfo(input.table, input.all, input.v3),
});

const codesTool = defineTool({
  name: "cbs_codes",
  title: "List codes of a CBS table dimension",
  description:
    "Codes of a table dimension (id, title, group), or its measures with dimension `Measure`: find region, country, age, period or " +
    "measure codes for cbs_query. Includes historical codes; levels mix.",
  inputSchema: z.object({
    table: TABLE,
    dimension: z.string().trim().min(1).describe("Dimension id (`RegioS`, `Herkomstland`) or `Measure`."),
    search: z.string().optional().describe("Id or title fragment, e.g. `turk`."),
    group: z.string().optional().describe("Hierarchy group id or title, e.g. `GMPV26`."),
    limit: z.number().int().min(1).max(20_000).default(200).describe("Max codes; `totaal` has the full count."),
    v3: V3,
  }),
  readOnly: true,
  positional: ["table", "dimension", "search"],
  handler: (input) => codes(input),
});

const methodologyTool = defineTool({
  name: "cbs_methodology",
  title: "CBS table methodology",
  description:
    "Methodology (toelichting) of a CBS table: definitions, coverage, method changes, series breaks (why numbers jump). Returns " +
    "`secties` and text. No herindelingen.",
  inputSchema: z.object({
    table: TABLE,
    section: z.union([z.string(), z.number()]).optional().describe("Section number from `secties`."),
    v3: V3,
  }),
  readOnly: true,
  positional: ["table"],
  handler: (input) => methodology(input.table, input.section === undefined ? undefined : String(input.section), input.v3),
});

// ---------- generic query ----------

const queryTool = defineTool({
  name: "cbs_query",
  title: "Query any CBS table",
  description:
    "Fetch a slice of any CBS table (call cbs_table_info first). Unset dimensions take their total code and time the latest period: " +
    "read `vast`. Returns {tabel, bron, vast, kolommen, rijen, voorlopig, let}, a column per measure. Rows mix hierarchy levels: never " +
    "sum all. null = unknown, not 0.",
  inputSchema: z.object({
    table: TABLE,
    filters: z
      .union([z.record(z.string(), z.string()), z.string()])
      .optional()
      .describe("Per dimension id: comma list of codes, titles, `*`, `GM*`, `gemeenten`, `@GMPV26`, e.g. {\"Geslacht\": \"3000,4000\"}."),
    region: REGIONS,
    level: LEVEL,
    within: WITHIN,
    period: PERIOD,
    measures: z
      .string()
      .optional()
      .describe("Ids, keys or title fragments, comma list. Default all."),
    top: TOP.describe(TOP_ONE),
    ascending: ASC,
    countOnly: z.boolean().default(false).describe("Only estimate size and requests."),
    maxRows: MAX_ROWS_FIELD,
    v3: V3,
  }),
  readOnly: true,
  positional: ["table"],
  async handler(input) {
    const f = parseFilters(input.filters);
    const meta = await getMeta(input.table, input.v3);
    const keys = new Set(Object.keys(f).map((k) => k.toLowerCase()));
    const g = meta.dims.find(isGeo);
    if (g && !keys.has(g.id.toLowerCase())) {
      const gs = await geoSel(meta, { regions: input.region, level: input.level, within: input.within });
      if (gs) f[g.id] = gs;
    } else if (!g && (input.region || input.level || input.within)) {
      throw new ToolInputError(`${meta.id} has no region dimension`, `Dimensions: ${meta.dims.map((d) => d.id).join(", ")}.`);
    }
    const t = meta.dims.find(isTime);
    if (t && input.period && !keys.has(t.id.toLowerCase())) f[t.id] = input.period;
    const q = await buildQuery(input.table, f, input.measures, { top: input.top, asc: input.ascending, v3: input.v3 });
    if (input.countOnly) {
      const p = await plan(q);
      const out: { schatting: number; eenheid: string; requests: number; split?: string; urls?: string[] } = {
        schatting: p.estimate,
        eenheid: q.meta.backend === "v4" ? "observaties" : "rijen",
        requests: p.urls.length,
      };
      if (p.split) out.split = p.split;
      if (p.urls.length <= 3) out.urls = p.urls;
      return out;
    }
    return run(q, await planWithin(q, input.maxRows));
  },
});

const rawTool = defineTool({
  name: "cbs_raw",
  raw: true,
  title: "Raw CBS OData request",
  description:
    "Raw OData GET on CBS for what cbs_query can't express ($count, `<Dim>Groups`). v4: filtering on Value gives 400. v3: codes are " +
    "space-padded; ranges and $orderby silently wrong.",
  inputSchema: z.object({
    path: z.string().trim().min(1).describe("Path under datasets.cbs.nl/odata/v1 (`CBS/03759ned/Observations`), or a full opendata/dataderden.cbs.nl URL."),
    params: z
      .union([z.record(z.string(), z.union([z.string(), z.number()])), z.string()])
      .optional()
      .describe("OData options ($filter, $select, $top, …), object or string."),
    limit: z.number().int().min(1).max(10_000).default(500).describe("Max rows; `afgekapt` marks a cut-off."),
  }),
  readOnly: true,
  positional: ["path"],
  handler: (input) => rawQuery(input.path, input.params, input.limit),
});

// ---------- demographics ----------

const populationTool = defineTool({
  name: "cbs_population",
  title: "Population by region, age and sex",
  description:
    "Population on 1 January (03759ned, 1988-now) per region, year, sex, age band; bands get `pct` of the total. Rank with level + " +
    "top. Herindelingen cause jumps in gemeente series.",
  inputSchema: z.object({
    regions: REGIONS,
    level: LEVEL,
    within: WITHIN,
    period: PERIOD,
    ageBands: z
      .string()
      .optional()
      .describe("`0-17,18-64,65+` (upper age included; `0 tot 18` = 0-17) or Leeftijd codes."),
    sex: SEX,
    measures: z.string().optional().describe("Default `M000352` (1 January); `M000365` = average."),
    top: TOP.describe("N highest rows (by sortBy with bands)."),
    sortBy: z.enum(["value", "pct"]).optional().describe("With bands: rank on count or share."),
    ascending: ASC,
    maxRows: MAX_ROWS_FIELD,
  }),
  readOnly: true,
  positional: ["regions"],
  handler: (input) => population(input),
});

const pyramidTool = defineTool({
  name: "cbs_age_pyramid",
  title: "Age pyramid",
  description:
    "Age pyramid (03759ned): men and women per age band with share of total, per region and period: `piramides[].groepen[]`.",
  inputSchema: z.object({
    regions: REGIONS,
    level: LEVEL,
    within: WITHIN,
    period: PERIOD,
    bandWidth: z.number().int().min(1).max(50).default(5).describe("Band width, years."),
    maxRows: MAX_ROWS_FIELD,
  }),
  readOnly: true,
  positional: ["regions"],
  handler: (input) => pyramid(input),
});

const originTool = defineTool({
  name: "cbs_origin",
  title: "Population by origin (herkomst)",
  description:
    "Population by herkomstland (85458NED, 2022-now) per region with `pct` of the total; top groups unless `detail`. Replaced " +
    "migratieachtergrond in 2022: don't mix. Rows mix levels: never sum.",
  inputSchema: z.object({
    regions: REGIONS,
    level: LEVEL,
    within: WITHIN,
    period: PERIOD,
    detail: z.boolean().default(false).describe("All 65 herkomstlanden."),
    countries: z
      .string()
      .optional()
      .describe("Titles or codes, `@group`, `*`, e.g. `Turkije,Marokko`."),
    age: AGE,
    sex: SEX,
    byBirthCountry: z.boolean().default(false).describe("Also split born in NL / abroad."),
    top: TOP.describe("N largest rows."),
    ascending: ASC,
    maxRows: MAX_ROWS_FIELD,
  }),
  readOnly: true,
  positional: ["regions"],
  handler: (input) => origin(input),
});

const migrationTool = defineTool({
  name: "cbs_migration",
  title: "Population change and migration",
  description:
    "Births, deaths, immigration, emigration, moves, growth and saldo's per region and year (37259ned, 1942-now). Emigration " +
    "includes administrative corrections. By country: cbs_migration_by_country.",
  inputSchema: z.object({
    regions: REGIONS,
    level: LEVEL,
    within: WITHIN,
    period: PERIOD,
    sex: SEX,
    measures: z.string().optional().describe("Instead of the default set: ids, keys or titles."),
    top: TOP.describe(TOP_ONE),
    ascending: ASC,
    maxRows: MAX_ROWS_FIELD,
  }),
  readOnly: true,
  positional: ["regions"],
  handler: (input) => migration(input),
});

const migrationByCountryTool = defineTool({
  name: "cbs_migration_by_country",
  title: "Immigration and emigration by country",
  description:
    "Immigration, emigration, saldo by country of birth (85468NED, 2010-now) or nationality (85451NED) per region and year; " +
    "continents unless `detail`. Rows mix levels: never sum.",
  inputSchema: z.object({
    by: z.enum(["geboorteland", "nationaliteit"]).default("geboorteland").describe("Country of birth or nationality."),
    regions: REGIONS,
    level: LEVEL,
    within: WITHIN,
    period: PERIOD,
    detail: z.boolean().default(false).describe("Every country."),
    countries: z.string().optional().describe("Titles or codes, `@group`, `*`."),
    age: AGE,
    sex: SEX,
    measures: z.string().optional().describe("Default `Immigratie,Emigratie,Migratiesaldo`."),
    top: TOP.describe(TOP_ONE),
    ascending: ASC,
    maxRows: MAX_ROWS_FIELD,
  }),
  readOnly: true,
  positional: ["regions"],
  handler: (input) => migrationByCountry(input),
});

// ---------- neighbourhoods and regions ----------

const neighbourhoodTool = defineTool({
  name: "cbs_neighbourhood",
  title: "Wijk and buurt figures",
  description:
    "Kerncijfers wijken en buurten: profile of wijken/buurten (inwoners, age, herkomst, housing, WOZ, income), or list/rank those of a " +
    "gemeente. Gaps in new tables come from older ones (`jaar` per column). Counts rounded to 5.",
  inputSchema: z.object({
    areas: z
      .string()
      .optional()
      .describe("Names or codes, e.g. `Jordaan,BU0363AD01`. Omit to list `within`."),
    within: z.string().optional().describe("Gemeente of the areas, or whose to list."),
    level: z.enum(["gemeente", "wijk", "buurt"]).optional().describe("Without `areas`: list wijken (default) or buurten."),
    measures: z
      .string()
      .optional()
      .describe("Instead of the profile: titles, keys or ids, comma list."),
    rankBy: z.string().optional().describe("Rank on this one measure."),
    top: TOP.describe("With rankBy: how many (default 10)."),
    ascending: ASC,
    year: z
      .string()
      .regex(/^\d{4}$/)
      .optional()
      .describe("Only this year's table, e.g. `2024`."),
    maxRows: MAX_ROWS_FIELD,
  }),
  readOnly: true,
  positional: ["areas"],
  handler: (input) => neighbourhood(input),
});

const regionTool = defineTool({
  name: "cbs_region",
  title: "Regional classification of gemeenten",
  description:
    "Gebieden in Nederland: a gemeente's provincie, COROP, GGD, veiligheidsregio, politie-eenheid, arbeidsmarktregio, …; or a " +
    "region's gemeenten and inwoners. No name: all gemeenten.",
  inputSchema: z.object({
    name: z
      .string()
      .optional()
      .describe("Gemeente or region, e.g. `Utrecht`, `Utrecht (PV)`, `VR13`."),
    year: z
      .string()
      .regex(/^\d{4}$/)
      .optional()
      .describe("Classification year; default current."),
  }),
  readOnly: true,
  positional: ["name"],
  handler: (input) => regionLookup(input.name, input.year),
});

export const tools: readonly ToolDef[] = [
  searchTablesTool,
  tableInfoTool,
  codesTool,
  methodologyTool,
  queryTool,
  rawTool,
  populationTool,
  pyramidTool,
  originTool,
  migrationTool,
  migrationByCountryTool,
  neighbourhoodTool,
  regionTool,
];
