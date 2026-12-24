/**
 * Which building and planning rules apply at a place under the Omgevingswet: the DSO-LV "Presenteren" API
 * (omgevingsdocumenten) and the Ruimtelijke plannen API (old bestemmingsplannen), both read only, each with its own key.
 */
import type { Source } from "../../core/tool.ts";
import { PLANNEN_KEY, PRESENTEREN_KEY } from "./keys.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "dso",
  name: "Omgevingswet (DSO) and Ruimtelijke plannen",
  homepage: "https://omgevingswet.overheid.nl",
  licence: "CC BY 4.0 (Kadaster / DSO-LV)",
  licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
  description: "Building and planning rules at an address: omgevingsplan, verordeningen, drafts ter inzage and old bestemmingsplannen",
  defaultTtlSeconds: 21_600,
  cacheMaxMb: 200,
  keys: [PRESENTEREN_KEY, PLANNEN_KEY],
  tools,
};
