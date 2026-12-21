/**
 * Luchtmeetnet (RIVM and the regional environment agencies): air quality measured at about 100 stations, hourly, plus
 * the LKI and a model forecast per point. Keyless JSON API at api.luchtmeetnet.nl/open_api.
 *
 * Terms (https://www.luchtmeetnet.nl/informatie/download-data/open-data, checked 2026-12-21): "Ongevalideerde
 * uurgemiddelde data wordt via de API api.luchtmeetnet.nl beschikbaar gesteld." and "Bij hergebruik van de inhoud van
 * de datasets is bronvermelding (www.luchtmeetnet.nl) verplicht." Every result therefore carries the attribution.
 * Rate limit: 100 requests per 5 minutes for the network (fair use): see LUCHT_THROTTLE in client.ts and the windows
 * cached under hour keys.
 *
 * No raw tool: overheid_get is the passthrough for anything the lucht_* tools do not cover.
 */
import type { Source } from "../../core/tool.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "lucht",
  name: "Luchtmeetnet",
  homepage: "https://www.luchtmeetnet.nl",
  licence: "Bronvermelding verplicht (www.luchtmeetnet.nl)",
  licenceUrl: "https://www.luchtmeetnet.nl/informatie/download-data/open-data",
  description: "Luchtmeetnet: air quality now (NO2, PM10, PM2.5, O3, LKI), hourly series and forecast per station or place",
  defaultTtlSeconds: 600,
  cacheMaxMb: 20,
  tools,
};
