/**
 * Rijksdienst voor het Cultureel Erfgoed: the rijksmonumentenregister, from the SPARQL endpoint of the linked data
 * "Cultuurhistorische Objecten" (client.ts). Keyless, licence CC BY 4.0: answers name the RCE. No raw tool: queries
 * are fixed templates.
 */
import type { Source } from "../../core/tool.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "rce",
  name: "Rijksdienst voor het Cultureel Erfgoed (monuments)",
  homepage: "https://monumentenregister.cultureelerfgoed.nl",
  licence: "CC BY 4.0",
  licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
  description: "Rijksmonumenten (Dutch national monuments): what is listed at an address or number, search by place, function or architect, and counts",
  defaultTtlSeconds: 86_400,
  cacheMaxMb: 30,
  tools,
};
