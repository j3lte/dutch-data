/** Tool definitions for KNMI: names, descriptions and input schemas (what the model sees). Caveats live in the knmi skill. */
import { Schema } from "effect";
import { optInt, optOneOf, optStr, optStrList, str } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { knmiDaily } from "./daily.ts";
import { knmiHourly } from "./hourly.ts";
import { knmiRain, RAIN_PERS } from "./rain.ts";
import { knmiStations, NETWORKS } from "./stations-tool.ts";
import { knmiSummary } from "./summary-tool.ts";
import { PERS } from "./summary.ts";

const BIJ = "Place, address or postcode: the nearest station that measures the variables. Instead of stations.";
const STATIONS = "Codes or names, at most 10: ['260', 'De Bilt']. Or bij.";
const MAX_STATIONS = 10;

const stationsTool = defineTool({
  name: "knmi_stations",
  title: "KNMI weather stations",
  description:
    "KNMI weather stations (about 50, closed ones too): code, naam, position, provincie, sinds/tot (years with data), " +
    "actief, meet (variable groups measured now: coastal stations often only wind). bij (place or address) puts the " +
    "nearest first with afstandKm; gebied limits to a provincie or gemeente. Codes go into knmi_daily and knmi_hourly. " +
    "netwerk neerslag lists the ~310 open and ~350 closed rain gauges instead (codes for knmi_rain).",
  parameters: Schema.Struct({
    bij: optStr("Place, address or postcode: nearest stations first (10 by default).", { trim: true, min: 2 }),
    gebied: optStr("Only stations inside this area: 'provincie Limburg', 'gemeente Utrecht'.", { trim: true, min: 2 }),
    zoek: optStr("Part of a station name or its code.", { trim: true, min: 1 }),
    netwerk: optOneOf("weer (default) or neerslag: the rain gauges.", NETWORKS),
    limit: optInt("Maximum stations.", { min: 1, max: 700 }),
  }),
  readOnly: true,
  handler: (input) => knmiStations(input),
});

const dailyTool = defineTool({
  name: "knmi_daily",
  title: "KNMI daily weather values",
  description:
    "Daily weather values (KNMI; data runs about 2 days behind; De Bilt from 1901): temperature TG mean, TN min, TX max " +
    "(°C), rain RH (mm), sun SQ (h), wind, pressure, humidity, cloud, evaporation, by KNMI code in real units " +
    "(variabelen = legend). Name stations or give bij (nearest station with data). At most 366 days; per month, " +
    "year or season, records and day counts (frost, summer days) use knmi_summary. " +
    "For a longer period as a file, do not split it: ask it in one call with stations, and the error gives a link to KNMI's own CSV. Rain at a place: knmi_rain.",
  parameters: Schema.Struct({
    stations: optStrList(STATIONS, { max: MAX_STATIONS, item: { min: 1, trim: true } }),
    bij: optStr(BIJ, { trim: true, min: 2 }),
    variabelen: optStrList("Groups (temperatuur, neerslag, zon, wind, luchtdruk, vocht, bewolking, verdamping) or codes (TG, RH, FXX…). Default TG TN TX RH SQ.", { item: { min: 1, trim: true } }),
    van: optStr("First day, inclusive: YYYY, YYYY-MM or YYYY-MM-DD. Default: the last 31 days.", { trim: true }),
    tot: optStr("Last day, inclusive. Default: the end of van's year, month or day.", { trim: true }),
  }),
  readOnly: true,
  handler: (input) => knmiDaily(input),
});

const hourlyTool = defineTool({
  name: "knmi_hourly",
  title: "KNMI hourly weather values",
  description:
    "Hourly weather values (KNMI; data runs about 2 days behind): temperature T, rain RH, wind FH and gust FX, sun, " +
    "pressure, humidity, cloud, weather flags. tijd = end of the hour in local time (the value covers the hour before). " +
    "Stations or bij as knmi_daily. At most 31 days; for a day or longer use knmi_daily or knmi_summary. " +
    "For a longer period as a file, do not split it: ask it in one call with stations, and the error gives a link to KNMI's own CSV.",
  parameters: Schema.Struct({
    stations: optStrList(STATIONS, { max: MAX_STATIONS, item: { min: 1, trim: true } }),
    bij: optStr(BIJ, { trim: true, min: 2 }),
    variabelen: optStrList("Groups (temperatuur, neerslag, zon, wind, luchtdruk, vocht, bewolking, weer) or codes (T, TD, RH, FH, FX, DD…). Default T RH FH FX.", { item: { min: 1, trim: true } }),
    van: optStr("First local day, inclusive: YYYY-MM-DD or YYYY-MM. Default: 3 days ago.", { trim: true }),
    tot: optStr("Last local day, inclusive. Default: van.", { trim: true }),
  }),
  readOnly: true,
  handler: (input) => knmiHourly(input),
});

const summaryTool = defineTool({
  name: "knmi_summary",
  title: "KNMI weather summaries per month, year or season",
  description:
    "Weather aggregated from KNMI daily data (from 1901, De Bilt): per month, year, season (meteorological), calendar " +
    "month or the whole period. Temperature means, extremes with date, day counts (ijsdagen, vorstdagen, zomerse en " +
    "tropische dagen), rain sums and wet days, sun, wind. kalendermaand over e.g. 1991-2020 gives a climate-normal " +
    "style mean to compare with. Not homogenised: no trend claims. compleet = no missing day in any value used.",
  parameters: Schema.Struct({
    stations: optStrList("Codes or names, at most 5: ['260', 'De Bilt']. Or bij.", { max: 5, item: { min: 1, trim: true } }),
    bij: optStr(BIJ, { trim: true, min: 2 }),
    van: str("First day, inclusive: YYYY, YYYY-MM or YYYY-MM-DD, from 1901.", { trim: true }),
    tot: optStr("Last day, inclusive. Default: the end of van's year, month or day.", { trim: true }),
    per: optOneOf("Bucket: maand (default), jaar, seizoen, kalendermaand (01-12), periode (one row).", PERS),
    variabelen: optStrList("Groups: temperatuur, neerslag, zon, wind. Default: temperatuur, neerslag, zon.", { item: { min: 1, trim: true } }),
  }),
  readOnly: true,
  deadlineSeconds: 180,
  handler: (input) => knmiSummary(input),
});

const rainTool = defineTool({
  name: "knmi_rain",
  title: "KNMI rain gauges",
  description:
    "Rain at a place from KNMI's ~310 manual rain gauges (neerslagstations; some from the 1850s), much denser than the ~33 " +
    "weather stations with rain: sum, wettest day and wet days per month, year, season, calendar month or period, or " +
    "mm per day. First choice for rain in a town. Runs up to about a month behind: for yesterday or last week use knmi_daily. " +
    "A day runs 08-08 UTC. bij takes the nearest gauge with the data.",
  parameters: Schema.Struct({
    stations: optStrList("Gauge codes or names, at most 5: ['550', 'Winterswijk']. Own codes, not those of knmi_daily (De Bilt = 550). Or bij.", { max: 5, item: { min: 1, trim: true } }),
    bij: optStr("Place, address or postcode: the nearest gauge. Instead of stations.", { trim: true, min: 2 }),
    van: str("First day, inclusive: YYYY, YYYY-MM or YYYY-MM-DD.", { trim: true }),
    tot: optStr("Last day, inclusive. Default: the end of van's year, month or day.", { trim: true }),
    per: optOneOf("dag (max 1000 rows), maand (default), jaar, seizoen, kalendermaand (01-12), periode (one row).", RAIN_PERS),
  }),
  readOnly: true,
  deadlineSeconds: 180,
  handler: (input) => knmiRain(input),
});

export const tools: ToolDef[] = [stationsTool, dailyTool, hourlyTool, summaryTool, rainTool];
