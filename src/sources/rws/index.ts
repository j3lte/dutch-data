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
  // Licence, checked 2026-12-20 on the data.overheid.nl records registered by Rijkswaterstaat for the datasets used: NWB
  // wegen (14767), DISK beheerobjecten (53851), Verkeersongevallen Nederland - Ongevallen (53580), Landelijk zoet en
  // zoutwatermeetnet (44666): all CC0 1.0. No licence found for the FIS and NtS data on vaarweginformatie.nl.
  licence: "CC0 1.0 (vaarweginformatie.nl: none stated)",
  licenceUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
  description: "Rijkswaterstaat: water levels, discharges and forecasts; road accidents (BRON); roads, assets, waterways and closures",
  // observations minutes, the catalog a week, accident years a day
  defaultTtlSeconds: 600,
  cacheMaxMb: 50,
  tools,
};
