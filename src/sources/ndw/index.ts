/**
 * NDW (Nationaal Dataportaal Wegverkeer): Dutch road traffic now (jams, accidents, roadworks) and bridge openings,
 * from the open DATEX II feeds on opendata.ndw.nu, and EV charging points from DOT-NL (dotnl.ndw.nu). Keyless.
 * Road numbers and place names come from AlertC codes through VILD (shared/vild.ts), bridge names from FIS
 * (shared/fis.ts).
 */
import type { Source } from "../../core/tool.ts";
import { commands } from "./commands.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "ndw",
  name: "NDW (Nationaal Dataportaal Wegverkeer)",
  homepage: "https://opendata.ndw.nu",
  // Licence, checked 2026-12-20 at https://docs.ndw.nu/algemeen/data-gebruiksvoorwaarden/: "Tenzij bij een specifieke
  // dataset, API of ander dataproduct uitdrukkelijk anders is vermeld, wordt de door NDW als open data beschikbaar gestelde
  // informatie aangeboden onder de Creative Commons Zero (CC0 1.0) licentie."
  licence: "CC0 1.0",
  licenceUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
  description: "NDW: traffic jams, accidents and roadworks on Dutch roads now; bridge openings; matrix signs; EV charging points",
  // the feeds change every minute; VILD and FIS lists are cached far longer per route
  defaultTtlSeconds: 60,
  // the CLI-only commands cache planned roadworks (~5 MB) and the travel-time site index (~10 MB)
  cacheMaxMb: 50,
  commands,
  tools,
};
