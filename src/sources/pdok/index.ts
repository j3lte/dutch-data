/**
 * PDOK (Kadaster): addresses and buildings from the BAG, kadastrale percelen from the BRK kadastrale kaart, and which
 * areas a point lies in, through the PDOK Locatieserver and the BAG OGC API. Keyless. The Locatieserver client is
 * shared with politie, ndw, rws and overheid (shared/pdok.ts); one breaker key per API keeps a flaky service from
 * cutting off the others (pdok-loc, pdok-bag, pdok-brk).
 */
import type { Source } from "../../core/tool.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "pdok",
  name: "PDOK (Kadaster: BAG addresses and buildings, kadastrale percelen)",
  homepage: "https://www.pdok.nl",
  // Licences, checked 2026-12-21: the BAG OGC API root links the Public Domain Mark 1.0; the BRK kadastrale kaart OGC
  // API is CC BY 4.0 with attribution "Kadaster".
  licence: "BAG: Public Domain Mark 1.0; kadastrale kaart: CC BY 4.0 (Kadaster)",
  licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
  description: "PDOK: addresses and buildings (BAG: bouwjaar, oppervlakte), kadastrale percelen, which gemeente/wijk/buurt a point lies in",
  // BAG and BRK update daily; the Locatieserver routes cache a week on their own
  defaultTtlSeconds: 86_400,
  cacheMaxMb: 50,
  tools,
};
