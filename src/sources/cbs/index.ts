import type { Source } from "../../core/tool.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "cbs",
  name: "CBS StatLine",
  homepage: "https://opendata.cbs.nl/statline",
  // Licence, checked 2026-12-20 at https://www.cbs.nl/nl-nl/over-ons/website/copyright:
  // "Tenzij anders vermeld, is op de inhoud van deze website de Creative Commons Naamsvermelding (CC BY 4.0) van toepassing."
  licence: "CC BY 4.0",
  licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
  description: "Statistics Netherlands: any StatLine table, demographics, regions, neighbourhoods",
  // catalog: 24 h; table metadata and code lists pass their own 30-day TTL and are validated against Modified
  defaultTtlSeconds: 86_400,
  cacheMaxMb: 100,
  tools,
};
