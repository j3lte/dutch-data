/**
 * Woo documents: what government bodies published on open.overheid.nl (the Wet open overheid's central place): Woo
 * decisions, reports, advice, covenants, letters, and also parliamentary papers and official gazettes. The keyless
 * JSON API is the one the site's own pages use (client.ts): experimental, so a live test watches it. Licence: CC0
 * unless a document says otherwise (https://www.open-overheid.nl/copyright). Everything upstream publishes is
 * searchable and documents are returned as published.
 */
import type { Source } from "../../core/tool.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "woo",
  name: "Woo documents (open.overheid.nl)",
  homepage: "https://open.overheid.nl",
  licence: "CC0 1.0 unless stated otherwise",
  licenceUrl: "https://www.open-overheid.nl/copyright",
  description: "Documents government bodies published under the Wet open overheid: Woo decisions, reports, advice, covenants and letters, with their text",
  defaultTtlSeconds: 900,
  cacheMaxMb: 50,
  tools,
};
