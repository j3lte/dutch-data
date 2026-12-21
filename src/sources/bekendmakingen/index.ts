/**
 * Officiële bekendmakingen (KOOP): Gemeenteblad, Provinciaal blad, Waterschapsblad, Blad gemeenschappelijke regeling,
 * Staatscourant, Staatsblad, Tractatenblad, with the permits (rubriek omgevingsvergunning, evenementenvergunning, …)
 * published in them. SRU 2.0 at repository.overheid.nl, the host of tk's full-text search (shared/koop-sru.ts).
 *
 * Terms (data.overheid.nl dataset officiele-bekendmakingen, checked 2026-12-21): CC0 1.0. No key; fair use, no
 * published rate limit (one throttle for the host). Notices about private persons (BRP, insolvency, …) are left out of
 * every item list and count. No raw tool: overheid_get is the passthrough for anything the tools do not cover.
 */
import type { Source } from "../../core/tool.ts";
import { searchTool, textTool } from "./tools.ts";

export const source: Source = {
  id: "bekendmakingen",
  name: "Officiële bekendmakingen (KOOP)",
  homepage: "https://www.officielebekendmakingen.nl",
  licence: "CC0 1.0",
  licenceUrl: "https://data.overheid.nl/dataset/officiele-bekendmakingen",
  description: "Officiële bekendmakingen: permits, besluiten and regelingen in the seven bladen (Gemeenteblad, Provinciaal blad, Waterschapsblad, Staatscourant, Staatsblad, …), by place, organisatie and rubriek",
  defaultTtlSeconds: 900,
  cacheMaxMb: 50,
  tools: [searchTool, textTool],
};
