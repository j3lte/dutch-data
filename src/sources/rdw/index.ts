/**
 * RDW (Dienst Wegverkeer) open data on opendata.rdw.nl (Socrata): vehicles by kenteken, fleet counts, APK history and parking. Keyless; an
 * optional RDW_APP_TOKEN raises the request limit. Free parking spaces come from RDW's NPR API (npropendata.rdw.nl, see npr.ts), which is
 * experimental: the API itself states no licence and no limits. Its registry is the public domain one of opendata.rdw.nl, and
 * the gemeente Amsterdam lists the API as CC BY 4.0 on data.overheid.nl (dataset vhpvabeew6vbca; checked 2026-12-24).
 */
import type { Source } from "../../core/tool.ts";
import { RDW_APP_TOKEN } from "./keys.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "rdw",
  name: "RDW",
  homepage: "https://opendata.rdw.nl",
  // Licence, checked 2026-12-21 on the dataset views (https://opendata.rdw.nl/api/views/<id>.json: license "Public Domain")
  licence: "Public Domain",
  description: "RDW: vehicles by kenteken, fleet counts, APK history and recalls, parking",
  keys: [RDW_APP_TOKEN],
  // data is refreshed daily; routes set their own TTLs
  defaultTtlSeconds: 86_400,
  cacheMaxMb: 50,
  tools,
};
