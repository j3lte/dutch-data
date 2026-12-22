/** Registered medicines: the CBG's Geneesmiddeleninformatiebank, read from the one file it publishes. Keyless, CC0. */
import type { Source } from "../../core/tool.ts";
import { SITE } from "./file.ts";
import { TTL_SECONDS } from "./register.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "cbg",
  name: "CBG (registered medicines)",
  homepage: SITE,
  // the file's page metadata says "CC0 1.0 Universal"; cbg-meb.nl/service/copyright declares CC0 (checked 2026-12-22)
  licence: "CC0 1.0 (name College ter Beoordeling van Geneesmiddelen)",
  licenceUrl: "https://www.cbg-meb.nl/service/copyright",
  description: "Medicines registered in the Netherlands: substances, excipients, holder, prescription status, leaflet and SmPC links",
  defaultTtlSeconds: TTL_SECONDS,
  cacheMaxMb: 30,
  tools,
};
