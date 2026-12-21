/**
 * Raadsinformatie: documents of gemeenteraden, Provinciale Staten and waterschappen (agendas, raadsvoorstellen, moties,
 * minutes, transcripts) from OpenBesluitvorming (openbesluitvorming.nl, run by Ontola), successor of Open Raadsinformatie.
 *
 * Terms (checked 2026-12-21): CC0 1.0 (DCAT dct:license on the catalogue and every dataset; metadata, structure and
 * extracted text; the documents stay the public body's). No key. Rate limit: a token bucket of 60 units a minute per
 * client (a search of up to 24 rows is 1 unit, a quoted phrase +1 per word), 429 with Retry-After: one throttle of at
 * most 50 requests a minute, 4 a second (src/sources/raad/client.ts). Files in object storage: on demand only, never prefetched (we link
 * the stable /api/entities/<id>/pdf, never fetch it). No bulk (/api/export is not used), no raw tool: overheid_get is
 * the passthrough.
 *
 * Privacy: these are public records as the council published them; the tools read them one search or one item at a
 * time and extract nothing about persons. An item removed at the source answers 410, an error here. A copy cached
 * before the removal can be served for at most 1 hour (searches 15 minutes and entities 30 minutes fresh, both up to 1
 * hour when the source is down).
 */
import type { Source } from "../../core/tool.ts";
import { documentTool, searchTool, sourcesTool } from "./tools.ts";

export const source: Source = {
  id: "raad",
  name: "Raadsinformatie (OpenBesluitvorming)",
  homepage: "https://openbesluitvorming.nl",
  licence: "CC0 1.0",
  licenceUrl: "https://openbesluitvorming.nl/api/dcat",
  description: "Council documents of gemeenten, provincies and waterschappen: agendas, raadsvoorstellen, moties, minutes and transcripts, and which councils take part and how current they are",
  defaultTtlSeconds: 900,
  cacheMaxMb: 50,
  tools: [searchTool, documentTool, sourcesTool],
};
