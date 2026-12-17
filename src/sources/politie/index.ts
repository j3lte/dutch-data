/**
 * Politie open data: the 12 tables of catalog `Politie` on dataderden.cbs.nl (data.politie.nl is only the viewer;
 * registered crime, overlast, ophelderingen, Prio 1 response times), live content from api.politie.nl (gezocht,
 * vermist, nieuws, wijkagenten, politiebureaus), CBS population for per-1000 rates (through the cbs source) and PDOK
 * for addresses and boundaries. Public, no key.
 */
import type { Source } from "../../core/tool.ts";
import { DAY_S } from "./client.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "politie",
  name: "Politie open data",
  homepage: "https://data.politie.nl",
  description: "Registered crime, overlast, response times per region; wanted/missing persons, police news, wijkagenten",
  // code lists and metadata 12 h, query results 6 h, api.politie.nl lists 10 min; PDOK addresses 7 d, boundaries 30 d
  defaultTtlSeconds: DAY_S,
  cacheMaxMb: 25,
  tools,
};
