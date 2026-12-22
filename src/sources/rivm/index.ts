/**
 * RIVM health figures, published as StatLine tables on dataderden.cbs.nl (client.ts). Licence: CC BY 4.0, as each
 * table's description states. Any other RIVM table stays reachable with cbs_table_info and cbs_query.
 */
import type { Source } from "../../core/tool.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "rivm",
  name: "RIVM StatLine",
  homepage: "https://statline.rivm.nl",
  licence: "CC BY 4.0",
  licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
  description: "RIVM health figures: health and lifestyle per neighbourhood, vaccination uptake, deaths and life expectancy, care costs",
  defaultTtlSeconds: 86_400,
  cacheMaxMb: 50,
  tools,
};
