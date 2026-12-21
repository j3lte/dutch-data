/**
 * KNMI klimatologie: daily and hourly weather observations of the ~50 KNMI weather stations and daily rain of the ~310 rain gauges, keyless, through KNMI's
 * script endpoints (www.daggegevens.knmi.nl). Deprecation risk: KNMI's script page says the method "stopt binnenkort"
 * (checked 2026-12-21) in favour of the KNMI Data Platform, which needs an API key; see client.ts for how a shutdown
 * shows. The KNMI Data Platform stays out of scope (keyed, listed in overheid's KEYED_HOSTS).
 */
import type { Source } from "../../core/tool.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "knmi",
  name: "KNMI (klimatologie: daggegevens, uurgegevens, neerslagstations)",
  homepage: "https://www.knmi.nl/nederland-nu/klimatologie",
  // Checked 2026-12-21: data.overheid.nl dataset 82134 (KNMI daily in-situ observations) lists CC BY 4.0
  // (https://data.overheid.nl/dataset/82134-daily-and-automated-in-situ-ground-based-meteorological-observations-in-the-netherlands);
  // KDP fair use: free to use, also commercially, as long as KNMI is credited. The CSV header says SOURCE: KNMI.
  licence: "CC BY 4.0 (bron: KNMI)",
  licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
  description:
    "KNMI weather history: daily and hourly temperature, rain, sun, wind, pressure and more per weather station, daily rain of ~310 rain gauges, nearest station to a place. " +
    "Uses KNMI's keyless script endpoint, which KNMI has announced it will retire",
  // the daily and hourly answers of a closed period never change (30 days), recent ones 3 hours, the station list a day
  defaultTtlSeconds: 86_400,
  cacheMaxMb: 100,
  tools,
};
