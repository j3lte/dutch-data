/**
 * NDW (Nationaal Dataportaal Wegverkeer): Dutch road traffic now (jams, accidents, roadworks) and bridge openings,
 * from the open DATEX II feeds on opendata.ndw.nu. Keyless. Road numbers and place names come from AlertC codes
 * through VILD (shared/vild.ts), bridge names from FIS (shared/fis.ts).
 */
import type { Source } from "../../core/tool.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "ndw",
  name: "NDW (Nationaal Dataportaal Wegverkeer)",
  homepage: "https://opendata.ndw.nu",
  description: "NDW: traffic jams, accidents and roadworks on Dutch roads now; bridge openings",
  // the feeds change every minute; VILD and FIS lists are cached far longer per route
  defaultTtlSeconds: 60,
  cacheMaxMb: 20,
  tools,
};
