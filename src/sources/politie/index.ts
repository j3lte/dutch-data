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
  // Licence, checked 2026-12-20 on the data.overheid.nl records registered by Politie:
  // https://data.overheid.nl/dataset/5249-geregistreerde-misdrijven-en-aangiften--soort-misdrijf--gemeente (CC-BY 4.0) and
  // https://data.overheid.nl/dataset/politiebureau-s-api (CC0 1.0, api.politie.nl). data.politie.nl itself states no
  // licence; politie.nl refuses automated requests.
  licence: "CC BY 4.0 (registers); api.politie.nl CC0 1.0",
  licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
  description: "Registered crime, overlast, response times per region; wanted/missing persons, police news, wijkagenten",
  // code lists and metadata 12 h, query results 6 h, api.politie.nl lists 10 min; PDOK addresses 7 d, boundaries 30 d
  defaultTtlSeconds: DAY_S,
  cacheMaxMb: 25,
  tools,
};
