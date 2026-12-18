/**
 * Tool definitions for Rijkswaterstaat: names, descriptions and input schemas, which are what the model sees. Handlers
 * live per area (locations.ts, …). Recipes and caveats live in the rws skill.
 */
import { Schema } from "effect";
import { intDefault, oneOf, oneOfDefault, optStr, str, strDefault, strList, type StrOptions } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { findLocations } from "./locations.ts";
import { rawDdapi, SERVICES, type Service } from "./raw.ts";
import { waterNow, waterSeries } from "./water.ts";

const locationsTool = defineTool({
  name: "rws_locations",
  title: "Find Rijkswaterstaat measuring locations",
  description:
    "Find DD-API measuring locations (code, name, lat/lon, grootheden) by name. Use when rws_water_now or rws_water_series " +
    "says a name is ambiguous or unknown; pass the code there.",
  parameters: Schema.Struct({
    query: str("Part of the location name or code, e.g. 'lobith', 'hoek van holland'.", { trim: true, min: 2 }),
    grootheid: optStr("Only locations measuring this grootheid code, e.g. WATHTE, Q, T, Hm0."),
    limit: intDefault("Locations to return.", 20, { min: 1, max: 100 }),
  }),
  positional: ["query"],
  readOnly: true,
  handler: (input) => findLocations(input),
});

/** Shared by the water tools. */
const grootheid = strDefault("Grootheid code: WATHTE water level (cm), Q discharge (m3/s), T temperature, Hm0 wave height, WINDSHD, WINDRTG.", "WATHTE");
const compartiment = strDefault("Compartiment: OW surface water, LT air (e.g. air temperature).", "OW");

const waterNowTool = defineTool({
  name: "rws_water_now",
  title: "Latest Rijkswaterstaat water measurements",
  description:
    "Latest measured value per location (water level, discharge, temperature, waves, wind) from Rijkswaterstaat, with " +
    "time, unit and reference (NAP). Takes place names or codes; an ambiguous name lists codes. Series over time: rws_water_series.",
  parameters: Schema.Struct({
    locaties: strList("Location names or codes, e.g. ['Lobith', 'hoekvanholland'].", { min: 1, max: 10 }),
    grootheid,
    compartiment,
  }),
  readOnly: true,
  handler: (input) => waterNow(input),
});

const WHEN: StrOptions = { pattern: /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/, message: "use YYYY-MM-DD or YYYY-MM-DDTHH:MM (local time)" };

const waterSeriesTool = defineTool({
  name: "rws_water_series",
  title: "Rijkswaterstaat water series and forecasts",
  description:
    "Measured, forecast (verwachting) or tide (astronomisch) values of one location over a period, at most 93 days; long " +
    "periods come as hourly or daily min/gem/max. Default: last 24 h measured, next 48 h otherwise. Latest only: rws_water_now.",
  parameters: Schema.Struct({
    locatie: str("Location name or code, e.g. 'Lobith'.", { trim: true, min: 2 }),
    grootheid,
    compartiment,
    soort: oneOfDefault("meting measured, verwachting forecast, astronomisch tide.", ["meting", "verwachting", "astronomisch"], "meting"),
    van: optStr("Start, local: YYYY-MM-DD or YYYY-MM-DDTHH:MM.", WHEN),
    tot: optStr("End, local: YYYY-MM-DD or YYYY-MM-DDTHH:MM.", WHEN),
  }),
  positional: ["locatie"],
  readOnly: true,
  deadlineSeconds: 180,
  handler: (input) => waterSeries(input),
});

const SERVICE_NAMES = Object.keys(SERVICES) as [Service, ...Service[]];

const rawTool = defineTool({
  name: "rws_raw",
  raw: true,
  title: "Raw Rijkswaterstaat DD-API call",
  description:
    "POST a JSON body to one DD-API service (WaterWebservices 2.0) for queries rws_water_* don't make (other grootheden, " +
    "OphalenAantalWaarnemingen). Replies over 2 MB are refused: keep Periode short. Body format: the rws skill.",
  parameters: Schema.Struct({
    dienst: oneOf("DD-API service.", SERVICE_NAMES),
    body: str("Request body, JSON.", { min: 2 }),
  }),
  readOnly: true,
  handler: (input) => rawDdapi(input),
});

export const tools: ToolDef[] = [waterNowTool, waterSeriesTool, locationsTool, rawTool];
