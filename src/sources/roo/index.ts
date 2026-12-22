/**
 * The Register van Overheidsorganisaties (Logius): every Dutch government body with its codes and contact details, and
 * the mergers and renames. Keyless REST API, read only.
 */
import type { Source } from "../../core/tool.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "roo",
  name: "Register van Overheidsorganisaties",
  homepage: "https://organisaties.overheid.nl",
  // data.overheid.nl "overheidsorganisaties-xml" says CC0; the API's OpenAPI description a Public Domain Mark (2026-12-22)
  licence: "CC0 1.0 / public domain",
  licenceUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
  description: "Dutch government organisations: names, codes (KvK, OIN), addresses, contact, Woo index, and mergers or renames",
  defaultTtlSeconds: 86_400,
  cacheMaxMb: 50,
  tools,
};
