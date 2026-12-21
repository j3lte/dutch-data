/** Tool definitions for Luchtmeetnet: names, descriptions and input schemas (what the model sees). Caveats live in the luchtmeetnet skill. */
import { Schema } from "effect";
import { intDefault, optOneOf, optStr, optStrList } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { forecastTool } from "./forecast.ts";
import { nowLookup } from "./now.ts";
import { seriesTool } from "./series.ts";
import { stationsLookup, TYPES } from "./stations-tool.ts";

const stationsTool = defineTool({
  name: "lucht_stations",
  title: "Air quality measuring stations (Luchtmeetnet)",
  description:
    "Find Luchtmeetnet stations by name, gemeente or number, near a place (bij; nearest first, afstandKm), or measuring a stof. " +
    "Returns nummer, naam, gemeente, type, coordinates and stoffen; pass the numbers to lucht_now or lucht_series. totaal counts all matches.",
  parameters: Schema.Struct({
    zoek: optStr("Part of a station name or gemeente, or a station number ('NL10636').", { trim: true, min: 1 }),
    bij: optStr("Address, place, postcode or 'lat,lon': nearest stations first.", { trim: true, min: 2 }),
    stof: optStr("Only stations measuring this stof: NO2, PM10, PM25, O3, SO2, CO, NH3, …", { trim: true, min: 1 }),
    type: optOneOf("Station type.", TYPES),
    limit: intDefault("Most stations returned.", 10, { min: 1, max: 103 }),
  }),
  positional: ["zoek"],
  readOnly: true,
  handler: (input) => stationsLookup(input),
});

const nowTool = defineTool({
  name: "lucht_now",
  title: "Air quality now (Luchtmeetnet)",
  description:
    "Latest hourly NO2, PM10, PM2.5 and O3 (µg/m³) and the LKI 1–11 with klasse at named stations (stations) or the nearest to a " +
    "place (bij). Data is unvalidated. History: lucht_series; modelled values at an address and the next hours: lucht_forecast; " +
    "find stations: lucht_stations.",
  parameters: Schema.Struct({
    stations: optStrList("Station numbers or names, e.g. NL10636 or 'Vondelpark'. Or bij.", { min: 1, max: 5 }),
    bij: optStr("Address, place, postcode or 'lat,lon': the nearest stations. Or stations.", { trim: true, min: 2 }),
    aantal: intDefault("Stations nearest to bij.", 3, { min: 1, max: 5 }),
  }),
  readOnly: true,
  handler: (input) => nowLookup(input),
});

export const tools: readonly ToolDef[] = [stationsTool, nowTool, seriesTool, forecastTool];
