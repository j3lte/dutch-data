/**
 * Basiswettenbestand (BWB): Dutch national legislation from wetten.overheid.nl, keyless (SRU search + repository XML)
 * with a local index in <CACHE_DIR>/wetten-index.db. The tools come with the next step; for now the source carries
 * the `wetten index` command and the index file, so `cache clear wetten` removes it.
 */
import type { Source } from "../../core/tool.ts";
import { commands } from "./commands.ts";
import { INDEX_FILE, WETTEN_APPLICATION_ID } from "./index-db.ts";

export const source: Source = {
  id: "wetten",
  name: "Basiswettenbestand (wetten.overheid.nl)",
  homepage: "https://wetten.overheid.nl",
  description: "Dutch national legislation (wetten, AMvB's, regelingen): find a law, read its artikelen as in force on a date",
  defaultTtlSeconds: 86_400,
  cacheMaxMb: 50,
  extraCacheFiles: [{ file: INDEX_FILE, applicationId: WETTEN_APPLICATION_ID }],
  commands,
  tools: [],
};
