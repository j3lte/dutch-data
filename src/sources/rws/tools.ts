/**
 * Tool definitions for Rijkswaterstaat: names, descriptions and input schemas, which are what the model sees. Handlers
 * live per area (locations.ts, …). Recipes and caveats live in the rws skill.
 */
import { Schema } from "effect";
import { boolDefault, intDefault, oneOf, oneOfDefault, optBool, optInt, optNum, optOneOf, optStr, str, strDefault, strList, type StrOptions } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { ASSET_LAYERS, type AssetSoort, findAssets } from "./assets.ts";
import { closures } from "./closures.ts";
import { countAccidents, GROUP_VALUES, listAccidents } from "./accidents.ts";
import { FIRST_YEAR, LAST_YEAR } from "./bron.ts";
import { findLocations } from "./locations.ts";
import { rawDdapi, SERVICES, type Service } from "./raw.ts";
import { roadInfo } from "./roads.ts";
import { waterNow, waterSeries } from "./water.ts";
import { findWaterwayObjects, WATERWAY_SOORTEN, type WaterwaySoort } from "./waterways.ts";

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
    "periods come as hourly or daily min/gem/max (a direction: vector mean only). samenvatting/boven/onder: stats and threshold exceedance over up to 366 " +
    "days. Default: last 24 h measured, next 48 h otherwise. Latest only: rws_water_now.",
  parameters: Schema.Struct({
    locatie: str("Location name or code, e.g. 'Vlissingen'; a name matching several locations returns their codes.", { trim: true, min: 2 }),
    grootheid,
    compartiment,
    soort: oneOfDefault("meting measured, verwachting forecast, astronomisch tide.", ["meting", "verwachting", "astronomisch"], "meting"),
    van: optStr("Start, local: YYYY-MM-DD or YYYY-MM-DDTHH:MM.", WHEN),
    tot: optStr("End, exclusive, local: YYYY-MM-DD or YYYY-MM-DDTHH:MM. One day: van = tot = that date.", WHEN),
    samenvatting: boolDefault("Only min/max with times, gem, p10/p50/p90, n, ontbrekend from the raw values.", false),
    boven: optNum("Count values above this (hours, days, first, last); always gives the summary, even with samenvatting false."),
    onder: optNum("Count values below this; always gives the summary."),
  }),
  positional: ["locatie"],
  readOnly: true,
  deadlineSeconds: 180,
  handler: (input) => waterSeries(input),
});

/** Shared by the accident tools. No road number: BRON has none (wegbeheerder + straatnaam instead). */
const accidentFilter = {
  jaar: intDefault("Year (2022-2024).", LAST_YEAR, { min: FIRST_YEAR, max: LAST_YEAR }),
  jaarTot: optInt("Last year of a range.", { min: FIRST_YEAR, max: LAST_YEAR }),
  gemeente: optStr("Gemeente, e.g. 'Utrecht', 'Den Haag'.", { trim: true, min: 2 }),
  provincie: optOneOf("Provincie.", GROUP_VALUES.provincie),
  wegbeheerder: optOneOf("Road authority (Rijk = national roads).", GROUP_VALUES.wegbeheerder),
  straatnaam: optStr("Part of the street name, any case, e.g. 'Rijksweg 27'.", { trim: true, min: 2 }),
  afloop: optOneOf("Outcome: dodelijk fatal, letsel injury, ums damage only.", GROUP_VALUES.afloop),
  aard: optOneOf("Kind of accident.", GROUP_VALUES.aard),
  bebouwdeKom: optBool("Inside (true) or outside the built-up area."),
};

const accidentCountTool = defineTool({
  name: "rws_accident_count",
  title: "Count road accidents (BRON)",
  description:
    "Exact count of registered road accidents (BRON) 2022-2024, optionally grouped or per 100 000 inhabitants. No filter: national. Older years: rws skill.",
  parameters: Schema.Struct({
    ...accidentFilter,
    groepeerOp: optOneOf("Count per value of this field.", ["jaar", "afloop", "aard", "provincie", "bebouwdeKom", "wegbeheerder"]),
    perInwoners: optBool("Add inwoners and per100k (CBS); needs a gemeente/provincie filter or groepeerOp provincie (then sorted by per100k)."),
  }),
  readOnly: true,
  handler: (input) => countAccidents(input),
});

const accidentsTool = defineTool({
  name: "rws_accidents",
  title: "List road accidents (BRON)",
  description:
    "Registered road accidents (BRON) 2022-2024: outcome, kind, parties, road, light, weather, place, lat/lon. No date or " +
    "victims. Needs a filter besides the year.",
  parameters: Schema.Struct({
    ...accidentFilter,
    limit: intDefault("Accidents to return.", 20, { min: 1, max: 100 }),
  }),
  readOnly: true,
  handler: (input) => listAccidents(input),
});

const roadTool = defineTool({
  name: "rws_road",
  title: "Dutch A or N road: managers, km range, what is at a km",
  description:
    "A national or provincial road from the Nationaal Wegenbestand. Without km: road managers (beheerders) with their km " +
    "ranges. With km: per carriageway the hectometre post, lat/lon, street, place, gemeente, manager and speed limit (day/night).",
  parameters: Schema.Struct({
    wegnummer: str("Road number, e.g. 'A2', 'N201'.", { trim: true, min: 2 }),
    km: optNum("Kilometre (hectometre post / 10), e.g. 45 or 45.3.", { min: 0, max: 400 }),
  }),
  positional: ["wegnummer"],
  readOnly: true,
  handler: (input) => roadInfo(input),
});

const ASSET_SOORTEN = Object.keys(ASSET_LAYERS) as [AssetSoort, ...AssetSoort[]];

const assetsTool = defineTool({
  name: "rws_assets",
  title: "Rijkswaterstaat bridges, tunnels, viaducts, locks",
  description:
    "Objects Rijkswaterstaat manages (DISK): bridges, tunnels, viaducts, aqueducts, ecoducts, locks, pumping stations, " +
    "storm surge barriers, weirs. Filter by road, gemeente or near a place; or only count. Waterway bridges and locks with " +
    "operating times: rws_waterway_objects.",
  parameters: Schema.Struct({
    soort: oneOf("Kind of object.", ASSET_SOORTEN),
    wegnummer: optStr("Only objects on this road, e.g. 'A2'.", { trim: true }),
    gemeente: optStr("Only objects inside this gemeente (or 'provincie Utrecht').", { trim: true, min: 2 }),
    bij: optStr("Only objects within 10 km of this place or address, nearest first.", { trim: true, min: 2 }),
    alleenAantal: boolDefault("Only the count, no objects.", false),
    limit: intDefault("Objects to return.", 20, { min: 1, max: 100 }),
  }),
  positional: ["soort"],
  readOnly: true,
  handler: (input) => findAssets(input),
});

const WATERWAY_NAMES = Object.keys(WATERWAY_SOORTEN) as [WaterwaySoort, ...WaterwaySoort[]];

const waterwayObjectsTool = defineTool({
  name: "rws_waterway_objects",
  title: "Bridges, locks and berths on Dutch waterways",
  description:
    "Waterway bridges, locks, lock chambers (kolk) and berths from FIS (vaarweginformatie.nl) by name, fairway or near a " +
    "place: fairway, place, lat/lon, opens, remote-operated, phone; optionally operating hours. Closures: rws_closures.",
  parameters: Schema.Struct({
    soort: oneOf("brug, sluis, kolk (lock chamber) or ligplaats (berth).", WATERWAY_NAMES),
    naam: optStr("Part of the name, e.g. 'Erasmusbrug', 'Prinses Beatrixsluis'.", { trim: true, min: 2 }),
    vaarweg: optStr("Fairway name, e.g. 'Maas', 'Amsterdam-Rijnkanaal' (all fairways of that name).", { trim: true, min: 2 }),
    bij: optStr("Only objects within 25 km of this place or address, nearest first.", { trim: true, min: 2 }),
    metBedieningstijden: boolDefault("Add operating hours (seasons per weekday, holidays, exceptions).", false),
    limit: intDefault("Objects to return.", 20, { min: 1, max: 100 }),
  }),
  positional: ["soort"],
  readOnly: true,
  // a cold bridge list is 14 pages of FIS, throttled
  deadlineSeconds: 180,
  handler: (input) => findWaterwayObjects(input),
});

const closuresTool = defineTool({
  name: "rws_closures",
  title: "Experimental: waterway closures (NtS)",
  description:
    "Experimental: the website's own API, may change without notice. Closed bridges, locks and fairways from the " +
    "Notices to Skippers on vaarweginformatie.nl in a period (default next 7 days): object, fairway, limitation, from/to.",
  parameters: Schema.Struct({
    van: optStr("Start, local time (default now).", WHEN),
    tot: optStr("End, local time (default van + 7 days; at most 31 days).", WHEN),
    vaarweg: optStr("Only this fairway (part of the name), e.g. 'Maas'.", { trim: true, min: 2 }),
    naam: optStr("Only objects whose name contains this, e.g. 'Volkeraksluizen'.", { trim: true, min: 2 }),
    ookHinder: boolDefault("Also hindrance (height or width limits, delays), not only closures.", false),
    metReden: boolDefault("Add reason and text (one request per row; limit at most 20).", false),
    limit: intDefault("Notices to return.", 50, { min: 1, max: 100 }),
  }),
  readOnly: true,
  handler: (input) => closures(input),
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

export const tools: ToolDef[] = [waterNowTool, waterSeriesTool, locationsTool, accidentCountTool, accidentsTool, roadTool, assetsTool, waterwayObjectsTool, closuresTool, rawTool];
