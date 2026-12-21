/**
 * Rijksfinanciën (rijksfinancien.nl): the rijksbegroting (budgettaire tabellen, OWB and JV) and the financiële
 * instrumenten (realised payments per ontvanger, regeling, hoofdstuk and artikel). Keyless JSON API with its own
 * documentation page; CC0 (the API documentation page, checked 2026-12-21). Fiscal regulations (`fiscale_regelingen`)
 * are not covered: overheid_get reaches them. Ontvangers that look like natural persons are never listed (privacy.ts).
 */
import type { Source } from "../../core/tool.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "rijksfin",
  name: "Rijksfinanciën (rijksbegroting and subsidies)",
  homepage: "https://www.rijksfinancien.nl",
  licence: "CC0 1.0 (rijksfinancien.nl API documentation)",
  licenceUrl: "https://www.rijksfinancien.nl/open-data/api",
  description:
    "Rijksbegroting per hoofdstuk and artikel (ontwerpbegroting vs jaarverslag, x € 1 000) and financiële instrumenten: " +
    "who received how much (subsidies, bijdragen, leningen) per ontvanger, regeling, hoofdstuk, artikel",
  // budget tables and instrument lists change once a year (OWB in September, JV in May): 7 days, set per call
  defaultTtlSeconds: 604_800,
  cacheMaxMb: 50,
  tools,
};
