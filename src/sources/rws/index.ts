/**
 * Rijkswaterstaat: water levels and forecasts (WaterWebservices DD-API 2.0, POST JSON) and road accidents (BRON,
 * GeoServer WFS on geo.rijkswaterstaat.nl). Keyless. Waterways and roads follow in a later change.
 */
import type { Source } from "../../core/tool.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "rws",
  name: "Rijkswaterstaat",
  homepage: "https://rijkswaterstaatdata.nl",
  description: "Rijkswaterstaat: water levels, discharges and forecasts; road accidents (BRON); roads, assets, waterways and closures",
  // observations minutes, the catalog a week, accident years a day
  defaultTtlSeconds: 600,
  cacheMaxMb: 50,
  tools,
};
