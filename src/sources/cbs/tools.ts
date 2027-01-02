/**
 * CBS StatLine tools: discovery (search → info → codes / methodology), generic queries on any table, and
 * shortcuts for demographics, neighbourhoods and regional classifications.
 */
import { Effect, Schema } from "effect";
import { Downloads } from "../../core/downloads.ts";
import { fromPure, inputError } from "../../core/errors.ts";
import { boolDefault, intDefault, oneOfDefault, optBool, optInt, optOneOf, optStr, str } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { migration, migrationByCountry, origin, population, pyramid } from "./demography.ts";
import { AGGREGATE_TO, aggregateQuery, aggregateTarget, aggregator, classificationRequests, type AggregateTo, type AggSpec } from "./aggregate.ts";
import { checkSortBy, compareFilter, compareMeasure, runCompare } from "./compare.ts";
import { FILE_VALUES, exportTable, fileFits } from "./export.ts";
import { codes, methodology, rawQuery, searchTables, tableInfo } from "./explore.ts";
import { getMeta, type MetaError, type MetaServices } from "./meta.ts";
import { V3_DERDEN } from "./http.ts";
import { neighbourhood } from "./neighbourhood.ts";
import { rateQuery, rateTarget } from "./rates.ts";
import { buildQuery, MAX_ROWS, plan, planWithin, run, type Planned } from "./query.ts";
import { geoSel, LEVELS, regionLookup } from "./regions.ts";
import { addNote } from "./util.ts";
import { isGeo, isTime } from "./select.ts";
import { dropPrevious, trendColumns, withTrend } from "./trend.ts";
import type { Meta, Loaded, Query } from "./types.ts";

// ---------- shared field descriptions ----------

const TABLE = str("Table id, e.g. `03759ned`.", { min: 1, trim: true });
const REGIONS = optStr("Names or codes, comma list, e.g. `Utrecht (PV)`, `GM*`. Default NL01.", { commaList: true });
const LEVEL = optOneOf("All areas of this level.", LEVELS);
const WITHIN = optStr("Parent area for `level`, e.g. `Zeeland`.");
const PERIOD = optStr("`2025`, `2015..2025`, `2025-03`, `2025Q1`, `laatste`, `laatste:N` (N years).");
const SEX = optStr("`m`, `v`, `alle` (both as rows), `totaal`.");
function top(description: string) {
  return optInt(description, { min: 1, max: 10_000 });
}
const TOP_ONE = "Server-side top N; needs exactly one measure.";
const AGE = optStr("Leeftijd titles or codes.");
const ASC = boolDefault("Lowest first.", false);
const MAX_ROWS_FIELD = intDefault("Max estimated rows, else refused.", MAX_ROWS, { min: 1, max: 100_000 });
const COMPARE_TO = optStr("One earlier period of the same frequency as `period` (default its latest), e.g. `2015`: one row per series with the change, ranked.");
const V3 = boolDefault("Force OData v3 (when `let` says so).", false);
const YEAR = /^\d{4}$/;

/**
 * Every tool that can run an observation query (src/sources/cbs/http.ts: 120 s per attempt, 64 MiB) gets the long
 * deadline; the metadata-only tools keep the default.
 */
const OBSERVATIONS = 180;

/** `filters` as object, JSON text or `Dim=values;Dim2=values` (CLI). */
/** Without a prototype: a dimension named "__proto__" stays an own key and is refused as unknown downstream. */
function filterRecord(): Record<string, string> {
  return Object.create(null) as Record<string, string>;
}

function parseFilters(f: Readonly<Record<string, string>> | string | undefined): Record<string, string> {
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
      throw inputError("filters is not valid JSON", 'Pass an object like {"Geslacht": "3000,4000"}.');
    }
  }
  const out = filterRecord();
  for (const part of s.split(";")) {
    if (!part.trim()) continue;
    const i = part.indexOf("=");
    if (i < 1) throw inputError(`filters: expected Dim=values, got "${part}"`, 'E.g. "Geslacht=3000,4000;Leeftijd=*" or {"Geslacht": "3000,4000"}.');
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

// ---------- discovery ----------

const searchTablesTool = defineTool({
  name: "cbs_search_tables",
  title: "Search CBS tables",
  description:
    "Find CBS StatLine tables (Dutch official statistics) by Dutch title words (all must match) when you lack a table id. Best " +
    "first; more title matches than `limit`: `{totaal, let, tabellen}`. Next: cbs_table_info. Not for election results (kiesraad_results) or vehicle registrations by make " +
    "(rdw_fleet_count).",
  parameters: Schema.Struct({
    query: str("Title words, e.g. `werkloosheid gemeente`.", { min: 1, trim: true }),
    includeDiscontinued: boolDefault("Include discontinued tables.", false),
    english: boolDefault("English tables (`…ENG`) instead.", false),
    deep: boolDefault("Also search table descriptions.", false),
    catalog: optStr("Third-party catalog, e.g. `Politie`; `derden` = all."),
    limit: intDefault("Max tables.", 15, { min: 1, max: 100 }),
  }),
  readOnly: true,
  positional: ["query"],
  handler(input) {
    return searchTables({ ...input, query: input.query.trim() });
  },
});

const tableInfoTool = defineTool({
  name: "cbs_table_info",
  title: "Describe a CBS table",
  description:
    "Structure of a CBS table: dimensions (code counts, periods, geo levels, groups), measures (id, title, unit), StatLine link " +
    "(`bron`). Call before cbs_query. Lists 40 measures unless `all`.",
  parameters: Schema.Struct({
    table: TABLE,
    all: boolDefault("Every measure, code example and group.", false),
    v3: V3,
  }),
  readOnly: true,
  positional: ["table"],
  handler(input) {
    return tableInfo(input.table.trim(), input.all, input.v3);
  },
});

const codesTool = defineTool({
  name: "cbs_codes",
  title: "List codes of a CBS table dimension",
  description:
    "Codes of a table dimension (id, title, group), or its measures with dimension `Measure`: find region, country, age, period or " +
    "measure codes for cbs_query. Includes historical codes; levels mix.",
  parameters: Schema.Struct({
    table: TABLE,
    dimension: str("Dimension id (`RegioS`, `Herkomstland`) or `Measure`.", { min: 1, trim: true }),
    search: optStr("Id or title fragment, e.g. `turk`."),
    group: optStr("Hierarchy group id or title, e.g. `GMPV26`."),
    limit: intDefault("Max codes; `totaal` has the full count.", 200, { min: 1, max: 20_000 }),
    v3: V3,
  }),
  readOnly: true,
  positional: ["table", "dimension", "search"],
  handler(input) {
    return codes({ ...input, table: input.table.trim(), dimension: input.dimension.trim() });
  },
});

const methodologyTool = defineTool({
  name: "cbs_methodology",
  title: "CBS table methodology",
  description:
    "Methodology (toelichting) of a CBS table: definitions, coverage, method changes, series breaks (why numbers jump). Returns " +
    "`secties` and text. No herindelingen.",
  parameters: Schema.Struct({
    table: TABLE,
    section: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite]).annotate({ description: "Section number from `secties`." })),
    v3: V3,
  }),
  readOnly: true,
  positional: ["table"],
  handler(input) {
    return methodology(input.table.trim(), input.section === undefined ? undefined : String(input.section), input.v3);
  },
});

// ---------- generic query ----------

const FILTERS =
  'Per dimension id: comma list of codes, titles, `*`, `GM*`, `gemeenten`, `@GMPV26`, e.g. {"Geslacht": "3000,4000"}.';

const queryParameters = Schema.Struct({
  table: TABLE,
  filters: Schema.optionalKey(Schema.Union([Schema.Record(Schema.String, Schema.String), Schema.String]).annotate({ description: FILTERS })),
  region: REGIONS,
  level: LEVEL,
  within: WITHIN,
  period: PERIOD,
  measures: optStr("Ids, keys or title fragments, comma list. Default all.", { commaList: true }),
  top: top("Top N; needs exactly one measure. Server-side, except with compareTo, perInhabitant or aggregateTo."),
  ascending: ASC,
  compareTo: COMPARE_TO,
  sortBy: optOneOf("With compareTo: verschil or verschil_pct (default; verschil for a %). With perInhabitant: per1000.", ["verschil", "verschil_pct", "per1000"]),
  aggregateTo: optOneOf("Sum gemeente rows (counts only) into these regions, each year by its own indeling; top ranks the sum.", AGGREGATE_TO),
  perInhabitant: optBool("Add inwoners and per1000 (one count measure); top ranks per1000 (one period); with compareTo compares per1000."),
  minInhabitants: optInt("perInhabitant: drop smaller regions (ranking a level: default 5000 gemeente, 500 wijk/buurt).", { min: 0 }),
  countOnly: boolDefault("Only estimate size and requests.", false),
  maxRows: MAX_ROWS_FIELD,
  asFile: optBool("Only when the user asks for a file: every row that filters, level and period select, as CSV behind a temporary link for the user."),
  v3: V3,
});

type QueryInput = (typeof queryParameters)["Type"];

interface CountOnly {
  schatting: number;
  eenheid: string;
  requests: number;
  gebiedenRequests?: number;
  /** Dimensions the request was split on, comma-separated (v3 reports one). */
  split?: string;
  urls?: string[];
}

/** The period asked: a filter on the time dimension wins over `period`. */
function askedPeriod(meta: Meta, f: Record<string, string>, input: QueryInput): string | undefined {
  const time = meta.dims.find(isTime)?.id.toLowerCase();
  return Object.entries(f).find(([k]) => k.toLowerCase() === time)?.[1] ?? input.period;
}

/** filters, plus region/level/within on the geo dimension and period on the time dimension unless filters set them. */
const queryFilters = Effect.fn("cbs.queryFilters")(function* (input: QueryInput): Effect.fn.Return<{ f: Record<string, string>; loaded: Loaded; note: string | undefined }, MetaError, MetaServices> {
  const f = yield* fromPure(() => parseFilters(input.filters));
  const meta = yield* getMeta(input.table, input.v3);
  const loaded: Loaded = { meta, cls: {} };
  let note: string | undefined;
  const keys = new Set(Object.keys(f).map((k) => k.toLowerCase()));
  const g = meta.dims.find(isGeo);
  if (g && !keys.has(g.id.toLowerCase())) {
    // aggregateTo sums gemeenten: no region asked means all of them
    const level = input.level ?? (input.aggregateTo && !input.region && !input.within ? "gemeente" : undefined);
    const notes: string[] = [];
    const period = askedPeriod(meta, f, input);
    const gs = yield* geoSel(meta, { regions: input.region, level, within: input.within, period, compareTo: input.compareTo, notes }, loaded);
    if (gs) f[g.id] = gs;
    note = notes[0];
  } else if (!g && (input.region || input.level || input.within)) {
    return yield* inputError(`${meta.id} has no region dimension`, `Dimensions: ${meta.dims.map((d) => d.id).join(", ")}.`);
  }
  const t = meta.dims.find(isTime);
  if (t && input.period && !keys.has(t.id.toLowerCase())) f[t.id] = input.period;
  return { f, loaded, note };
});

/** The size of a query before fetching; aggregateTo adds the cold Gebieden in Nederland requests of each classification year (an upper bound). */
const countOnly = Effect.fn("cbs.countOnly")(function* (q: Parameters<typeof plan>[0], agg?: AggSpec): Effect.fn.Return<CountOnly, MetaError, MetaServices> {
  const p = yield* plan(q);
  const out: CountOnly = { schatting: p.estimate, eenheid: q.meta.backend === "v4" ? "observaties" : "rijen", requests: p.urls.length };
  if (p.split) out.split = p.split;
  if (p.urls.length <= 3) out.urls = p.urls;
  if (agg) {
    // an upper bound: a cached classification costs no request
    out.gebiedenRequests = yield* classificationRequests(agg);
    out.requests += out.gebiedenRequests;
  }
  return out;
});

/** sortBy per1000 and minInhabitants only mean something with perInhabitant. */
function checkRateOptions(input: QueryInput): void {
  if (input.perInhabitant) return;
  if (input.sortBy === "per1000") throw inputError("sortBy per1000 ranks a rate", "Add perInhabitant: true.");
  if (input.minInhabitants !== undefined) throw inputError("minInhabitants filters rates", "Add perInhabitant: true.");
}

const ASK_FILE = `If the user wants every row as a file, ask it again with asFile: true (a file holds at most ${FILE_VALUES} values).`;

/** A table that CBS publishes itself: only such a one leaves the server as a file. */
function ownTable(meta: Meta): boolean {
  return meta.catalog === "CBS" && meta.host !== V3_DERDEN;
}

/** What asFile cannot go with, and where it gives no file; refused before anything is asked. */
function checkFile(input: QueryInput, mode: "link" | "off" | "local"): void {
  const other = (["countOnly", "top", "compareTo", "perInhabitant", "aggregateTo"] as const).find((k) => input[k]);
  if (other) throw inputError(`asFile gives every row of the selection, so it cannot be combined with ${other}`, `Leave out ${other}, or leave out asFile.`);
  if (mode === "local") throw inputError("asFile works only on a hosted server with download links", "Run the same query in the CLI and send its output to a file (see the README), or leave asFile out and ask for less.");
  if (mode === "off") throw inputError("asFile does not work on this server: its owner has not turned on download links", "Leave asFile out and ask for less.");
}

/** cbs_query with asFile: the selection made, written out whole. */
const fileResult = Effect.fn("cbs.fileResult")(function* (input: QueryInput, f: Record<string, string>, loaded: Loaded, note: string | undefined) {
  if (!ownTable(loaded.meta))
    return yield* inputError("asFile is only for tables of CBS itself", `${loaded.meta.id} is published by another body. Leave asFile out and ask for less.`);
  return yield* exportTable(yield* buildQuery(input.table, f, input.measures, { top: undefined, asc: false, v3: input.v3, loaded }), note);
});

/** The plain answer: a few rows, with the previous period next to each where that applies. */
const plainResult = Effect.fn("cbs.plainResult")(function* (input: QueryInput, q: Query) {
  // asFile is named only where asking for it would be taken
  const asFile = (yield* Downloads).mode === "link" && !input.top && ownTable(q.meta);
  const sentence = (p: Planned) => (fileFits(q, p) ? ASK_FILE : undefined);
  const shape = { extra: trendColumns, ...(asFile ? { sentence } : {}) };
  return dropPrevious(withTrend(q, yield* run(q, yield* planWithin(q, input.maxRows, shape))));
});

/** cbs_query on the selection made: plain, counted, compared, per inhabitant or aggregated. */
const queryResult = Effect.fn("cbs.queryResult")(function* (input: QueryInput, f: Record<string, string>, loaded: Loaded) {
  const table = input.table;
  const cmp = input.compareTo ? yield* compareFilter(table, f, input.compareTo, input.v3, loaded) : undefined;
  // with compareTo `top` ranks the change after pairing, with perInhabitant per1000 after the join: never the
  // values server-side
  const clientRank = !!cmp || !!input.perInhabitant || !!input.aggregateTo;
  const q = yield* buildQuery(table, f, input.measures, { top: clientRank ? undefined : input.top, asc: input.ascending, v3: input.v3, loaded });
  // checked before countOnly: an estimate for a call that would be refused helps no one
  if (cmp) yield* fromPure(() => compareMeasure(q.measures, input.sortBy));
  const agg = input.aggregateTo ? yield* fromPure(() => aggregateTarget(q, input.aggregateTo as AggregateTo)) : undefined;
  const rt = input.perInhabitant ? yield* fromPure(() => rateTarget(q)) : undefined;
  if (input.countOnly) return yield* countOnly(q, agg);
  if (cmp) return yield* runCompare(q, cmp, { ...input, aggregate: agg && aggregator(agg), rates: rt && { target: rt, minInhabitants: input.minInhabitants } });
  if (rt) return yield* rateQuery(q, rt, { ...input, aggregate: agg && aggregator(agg) });
  if (agg) return yield* aggregateQuery(q, agg, input);
  return yield* plainResult(input, q);
});

const queryTool = defineTool({
  name: "cbs_query",
  title: "Query any CBS table",
  description:
    "Fetch a slice of any CBS table (call cbs_table_info first). Unset dimensions take their total code and time the latest period (whole years first; `let` names newer months): " +
    "read `vast`. A column per measure. One measure over several periods " +
    "adds verschil, verschil_pct against the series' previous period; compareTo ranks regions on the change between two periods. " +
    "Rows mix hierarchy levels: never sum all. null = unknown, not 0.",
  parameters: queryParameters,
  readOnly: true,
  exportsTable: true,
  positional: ["table"],
  deadlineSeconds: OBSERVATIONS,
  handler: Effect.fn("cbs.cbs_query")(function* (input) {
    const table = input.table.trim();
    yield* fromPure(() => checkSortBy(input.sortBy, input.compareTo));
    yield* fromPure(() => checkRateOptions(input));
    const { mode } = yield* Downloads;
    if (input.asFile) yield* fromPure(() => checkFile(input, mode));
    const { f, loaded, note } = yield* queryFilters({ ...input, table });
    // the note goes into the file too
    if (input.asFile) return yield* fileResult({ ...input, table }, f, loaded, note);
    const out = yield* queryResult({ ...input, table }, f, loaded);
    if (note) addNote(out as { let?: string }, note);
    return out;
  }),
});

const rawTool = defineTool({
  name: "cbs_raw",
  raw: true,
  title: "Raw CBS OData request",
  description:
    "Raw OData GET on CBS for what cbs_query can't express ($count, `<Dim>Groups`). v4: filtering on Value gives 400. v3: codes are " +
    "space-padded; ranges and $orderby silently wrong. A $top above limit+1 is cut; over 16 MB is refused.",
  parameters: Schema.Struct({
    path: str("Path under datasets.cbs.nl/odata/v1 (`CBS/03759ned/Observations`), or a full opendata/dataderden.cbs.nl URL.", { min: 1, trim: true }),
    params: Schema.optionalKey(
      Schema.Union([Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Finite])), Schema.String]).annotate({
        description: "OData options ($filter, $select, $top, …), object or string.",
      }),
    ),
    limit: intDefault("Max rows; `afgekapt` marks a cut-off.", 500, { min: 1, max: 10_000 }),
  }),
  readOnly: true,
  // datasets.cbs.nl answered an 8 090-character URL (414 at 12 090), opendata.cbs.nl 7 268 (400 at 14 468) (probed
  // 2026-12): a long $filter or a full URL in `path` may go up to that
  argLimits: { path: 8000, params: 8000 },
  positional: ["path"],
  deadlineSeconds: OBSERVATIONS,
  handler(input) {
    return rawQuery(input.path, input.params, input.limit);
  },
});

// ---------- demographics ----------

const populationTool = defineTool({
  name: "cbs_population",
  title: "Population by region, age and sex",
  description:
    "Population on 1 January (03759ned, 1988-now) per region, year, sex, age band; bands get `pct` of the total. Rank with level + " +
    "top. Herindelingen cause jumps in gemeente series.",
  parameters: Schema.Struct({
    regions: REGIONS,
    level: LEVEL,
    within: WITHIN,
    period: PERIOD,
    ageBands: optStr("`0-17,18-64,65+` (upper age included; `0 tot 18` = 0-17) or Leeftijd codes."),
    gemiddeldeLeeftijd: optBool("Mean + median age per region, one row each; top/ascending rank on it."),
    sex: SEX,
    measures: optStr("Default `M000352` (1 January); `M000365` = average.", { commaList: true }),
    top: top("N highest rows (by sortBy with bands or compareTo)."),
    sortBy: optOneOf("With bands: rank on count or share; with compareTo: on verschil or verschil_pct (default; verschil for gemiddeldeLeeftijd).", ["value", "pct", "verschil", "verschil_pct"]),
    ascending: ASC,
    compareTo: COMPARE_TO,
    maxRows: MAX_ROWS_FIELD,
  }),
  readOnly: true,
  positional: ["regions"],
  deadlineSeconds: OBSERVATIONS,
  handler(input) {
    return population(input);
  },
});

const pyramidTool = defineTool({
  name: "cbs_age_pyramid",
  title: "Age pyramid",
  description: "Age pyramid (03759ned): men and women per age band with share of total, per region and period: `piramides[].groepen[]`.",
  parameters: Schema.Struct({
    regions: REGIONS,
    level: LEVEL,
    within: WITHIN,
    period: PERIOD,
    bandWidth: intDefault("Band width, years.", 5, { min: 1, max: 50 }),
    maxRows: MAX_ROWS_FIELD,
  }),
  readOnly: true,
  positional: ["regions"],
  deadlineSeconds: OBSERVATIONS,
  handler(input) {
    return pyramid(input);
  },
});

const originTool = defineTool({
  name: "cbs_origin",
  title: "Population by origin (herkomst)",
  description:
    "Population by herkomstland (85458NED, 2022-now) per region with `pct` of the total; top groups unless `detail`. Replaced " +
    "migratieachtergrond in 2022: don't mix. Rows mix levels: never sum.",
  parameters: Schema.Struct({
    regions: REGIONS,
    level: LEVEL,
    within: WITHIN,
    period: PERIOD,
    detail: boolDefault("All 65 herkomstlanden.", false),
    countries: optStr("Titles or codes, `@group`, `*`, e.g. `Turkije,Marokko`.", { commaList: true }),
    age: AGE,
    sex: SEX,
    byBirthCountry: boolDefault("Also split born in NL / abroad.", false),
    top: top("N largest rows."),
    ascending: ASC,
    maxRows: MAX_ROWS_FIELD,
  }),
  readOnly: true,
  positional: ["regions"],
  deadlineSeconds: OBSERVATIONS,
  handler(input) {
    return origin(input);
  },
});

const migrationTool = defineTool({
  name: "cbs_migration",
  title: "Population change and migration",
  description:
    "Births, deaths, immigration, emigration, moves, growth and saldo's per region and year (37259ned, 1942-now). Emigration " +
    "includes administrative corrections. By country: cbs_migration_by_country.",
  parameters: Schema.Struct({
    regions: REGIONS,
    level: LEVEL,
    within: WITHIN,
    period: PERIOD,
    sex: SEX,
    measures: optStr("Instead of the default set: ids, keys or titles.", { commaList: true }),
    top: top(TOP_ONE),
    ascending: ASC,
    maxRows: MAX_ROWS_FIELD,
  }),
  readOnly: true,
  positional: ["regions"],
  deadlineSeconds: OBSERVATIONS,
  handler(input) {
    return migration(input);
  },
});

const migrationByCountryTool = defineTool({
  name: "cbs_migration_by_country",
  title: "Immigration and emigration by country",
  description:
    "Immigration, emigration, saldo by country of birth (85468NED, 2010-now) or nationality (85451NED) per region and year; " +
    "continents unless `detail`. Rows mix levels: never sum.",
  parameters: Schema.Struct({
    by: oneOfDefault("Country of birth or nationality.", ["geboorteland", "nationaliteit"], "geboorteland"),
    regions: REGIONS,
    level: LEVEL,
    within: WITHIN,
    period: PERIOD,
    detail: boolDefault("Every country.", false),
    countries: optStr("Titles or codes, `@group`, `*`.", { commaList: true }),
    age: AGE,
    sex: SEX,
    measures: optStr("Default `Immigratie,Emigratie,Migratiesaldo`.", { commaList: true }),
    top: top(TOP_ONE),
    ascending: ASC,
    maxRows: MAX_ROWS_FIELD,
  }),
  readOnly: true,
  positional: ["regions"],
  deadlineSeconds: OBSERVATIONS,
  handler(input) {
    return migrationByCountry(input);
  },
});

// ---------- neighbourhoods and regions ----------

const neighbourhoodTool = defineTool({
  name: "cbs_neighbourhood",
  title: "Wijk and buurt figures",
  description:
    "Kerncijfers wijken en buurten: profile of wijken/buurten (inwoners, age, herkomst, housing, WOZ, income), or list/rank those of a " +
    "gemeente. Gaps in new tables come from older ones (`jaar` per column). Counts rounded to 5.",
  parameters: Schema.Struct({
    areas: optStr("Names or codes, e.g. `Jordaan,BU0363AD01`. Omit to list `within`.", { commaList: true }),
    within: optStr("Gemeente of the areas, or whose to list."),
    level: optOneOf("Without `areas`: list wijken (default) or buurten.", ["gemeente", "wijk", "buurt"]),
    measures: optStr("Instead of the profile: titles, keys or ids, comma list.", { commaList: true }),
    rankBy: optStr("Rank on this one measure."),
    top: top("With rankBy: how many (default 10)."),
    ascending: ASC,
    year: optStr("Only this year's table, e.g. `2024`.", { pattern: YEAR }),
    maxRows: MAX_ROWS_FIELD,
  }),
  readOnly: true,
  positional: ["areas"],
  deadlineSeconds: OBSERVATIONS,
  handler(input) {
    return neighbourhood(input);
  },
});

const regionTool = defineTool({
  name: "cbs_region",
  title: "Regional classification of gemeenten",
  description:
    "Gebieden in Nederland: a gemeente's provincie, COROP, GGD, veiligheidsregio, politie-eenheid, arbeidsmarktregio, …; or a " +
    "region's gemeenten and inwoners. No name: all gemeenten. Boundary map: dutch_data_map.",
  parameters: Schema.Struct({
    name: optStr("Gemeente or region, e.g. `Utrecht`, `Utrecht (PV)`, `VR13`."),
    year: optStr("Classification year (1996 on); default current.", { pattern: YEAR }),
  }),
  readOnly: true,
  positional: ["name"],
  // Gebieden in Nederland is read with an observation query (cached 30 days)
  deadlineSeconds: OBSERVATIONS,
  handler(input) {
    return regionLookup(input.name, input.year);
  },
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
