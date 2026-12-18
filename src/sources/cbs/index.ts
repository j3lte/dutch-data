import type { Source } from "../../core/tool.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "cbs",
  name: "CBS StatLine",
  homepage: "https://opendata.cbs.nl/statline",
  description: "Statistics Netherlands: any StatLine table, demographics, regions, neighbourhoods",
  // catalog: 24 h; table metadata and code lists pass their own 30-day TTL and are validated against Modified
  defaultTtlSeconds: 86_400,
  cacheMaxMb: 100,
  tools,
};
