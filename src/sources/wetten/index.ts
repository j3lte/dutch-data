/**
 * Basiswettenbestand (BWB): Dutch national legislation from wetten.overheid.nl, keyless (SRU search + repository XML)
 * with a local index in <CACHE_DIR>/wetten-index.db (regeling versions for search, parsed artikelen of laws read).
 * `cache clear wetten` removes both wetten.db and the index file; `dutch-data wetten index` builds the index by hand.
 */
import type { Source } from "../../core/tool.ts";
import { commands } from "./commands.ts";
import { INDEX_FILE, WETTEN_APPLICATION_ID } from "./index-db.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "wetten",
  name: "Basiswettenbestand (wetten.overheid.nl)",
  homepage: "https://wetten.overheid.nl",
  // Licence, checked 2026-12-20: https://data.overheid.nl/dataset/basis-wetten-bestand, registered by Logius, gives CC0 1.0.
  // wetten.overheid.nl itself states no licence.
  licence: "CC0 1.0",
  licenceUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
  description: "Dutch national laws and regulations (BWB): find a law, read its artikelen as in force on a date",
  // SRU searches; the version for a peildatum is cached 6 h, toestanden are stored parsed in the index file
  defaultTtlSeconds: 86_400,
  cacheMaxMb: 50,
  extraCacheFiles: [{ file: INDEX_FILE, applicationId: WETTEN_APPLICATION_ID }],
  commands,
  tools,
};
