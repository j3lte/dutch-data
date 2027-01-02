/**
 * What an address, building or street was before, from the BAG API "individuele bevragingen" of the Kadaster: read
 * only, with a free key. The present facts of an address are in the `pdok` source, without one.
 */
import type { Source } from "../../core/tool.ts";
import { BAG_KEY } from "./keys.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "kadaster",
  name: "Kadaster (BAG history)",
  homepage: "https://www.kadaster.nl/zakelijk/registraties/basisregistraties/bag",
  licence: "Public Domain Mark 1.0",
  licenceUrl: "https://creativecommons.org/publicdomain/mark/1.0/",
  description: "History of addresses, buildings and streets in the BAG: earlier area, use, status and names, splits, demolitions",
  defaultTtlSeconds: 600,
  cacheMaxMb: 10,
  requiresEnv: ["KADASTER_BAG_API_KEY"],
  keys: [BAG_KEY],
  tools,
};
