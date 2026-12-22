/**
 * Election results from the Kiesraad: the Databank Verkiezingsuitslagen (client.ts) and, per polling station, the
 * files on data.overheid.nl (stations.ts). Keyless, CC0.
 */
import type { Source } from "../../core/tool.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "kiesraad",
  name: "Kiesraad (election results)",
  homepage: "https://www.verkiezingsuitslagen.nl",
  licence: "CC0 (name Kiesraad)",
  licenceUrl: "https://www.verkiezingsuitslagen.nl/Info/Copyright",
  description: "Dutch election and referendum results since 1918 per gemeente, provincie and waterschap, candidate votes, and votes per polling station",
  defaultTtlSeconds: 86_400,
  cacheMaxMb: 100,
  tools,
};
