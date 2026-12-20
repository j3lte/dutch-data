/**
 * Open Data van de Rechtspraak (data.rechtspraak.nl): published Dutch court rulings — search, counts, full text,
 * appeal chains — plus judges and their linked rulings via Open Rechtspraak (openrechtspraak.nl).
 * Public, no key. Service rules: ≤ 10 requests/s (we throttle to 8/s), no full-set downloads.
 */
import type { Source } from "../../core/tool.ts";
import { HOUR_S } from "./client.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "rechtspraak",
  name: "Open Data van de Rechtspraak",
  homepage: "https://data.rechtspraak.nl",
  // Licence, checked 2026-12-20: https://data.overheid.nl/dataset/uitspraken-rechtspraak-nl, registered by the Raad voor de
  // rechtspraak, gives Public Domain Mark 1.0. https://www.rechtspraak.nl/uitspraken/open-data states no licence (it asks
  // for at most 10 requests per second).
  licence: "Public Domain Mark 1.0",
  licenceUrl: "https://creativecommons.org/publicdomain/mark/1.0/",
  description: "Published Dutch court rulings: search, counts, full text, appeal chains, judges",
  // search pages and counts (1 h; counts of closed years 1 day); value lists and rulings are cached 30 days, judge data 1 day
  defaultTtlSeconds: HOUR_S,
  // a ruling is up to ~100 KB of text; a 1000-hit search page ~600 KB parsed
  cacheMaxMb: 100,
  tools,
};
