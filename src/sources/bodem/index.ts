/**
 * BRO (Basisregistratie Ondergrond): cone penetration tests, soil drillings, groundwater monitoring wells and formation
 * resistance dossiers (FRD) that government bodies delivered, and the national soil map and groundwater depth model (with the AHN heights of the ground and the surface).
 * Keyless: publiek.broservices.nl, the PDOK groundwater monitoring API and PDOK WMS maps.
 *
 * Licence: CC0 1.0, as the national catalogue states for the BRO datasets CPT, BHR-GT, BHR-G, BHR-P, GLD and
 * grondwatermonitoring (https://data.overheid.nl/data/api/3/action/package_search?q=title:BRO, and the licence link of
 * https://api.pdok.nl/tno/bro-grondwatermonitoring-in-samenhang-karakteristieken/ogc/v1, both checked 2026-12-25).
 * The soil map and the groundwater depth model are CC BY 4.0: their records in the national register ask for
 * attribution (checked 2026-12-25; the WMS capabilities say CC0, the stricter one is followed). AHN: CC0 up to AHN4, which
 * the heights are; AHN5 and AHN6 are CC BY 4.0 (the AHN tile viewer, checked 2026-12-30), which bodem_pointcloud says per file.
 *
 * FRD has no record of its own in the national catalogue (searched 2027-01-01), so no licence is claimed for it beyond
 * what the source as a whole states. The BRO has no list of all dossiers and no search by place: bodem_resistivity reads
 * the index frd-seed.json (scripts/bodem-frd.ts).
 *
 * GeoTOP (bodem_geotop): the national register lists it as CC0 without restrictions, but the file on TNO's server refers
 * to www.dinoloket.nl, whose disclaimer allows personal, non-commercial use, otherwise permission of TNO (both read
 * 2026-12-25). So it is a tool of its own that says so in its description and in every answer, and no other tool
 * of this source reads it. docs/sources/bodem.md quotes both.
 *
 * REGIS II (bodem_regis): the same two statements. The register lists it as CC0 without restrictions; the file has the
 * licence "cc-by-", cut off, and names www.dinoloket.nl as its source (both read 2027-01-01). It is treated as GeoTOP is.
 *
 * No raw tool: overheid_get is the passthrough for anything the bodem_* tools do not cover.
 */
import type { Source } from "../../core/tool.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "bodem",
  name: "BRO (ondergrond)",
  homepage: "https://www.broloket.nl",
  licence: "CC0 1.0; soil map, groundwater depth model, AHN5 and AHN6 CC BY 4.0; GeoTOP and REGIS II have two statements: CC0 in the national register, and the files refer to dinoloket.nl, whose disclaimer allows only personal, non-commercial use, otherwise prior written permission of TNO",
  licenceUrl: "https://creativecommons.org/publicdomain/zero/1.0/deed.nl",
  description: "BRO subsurface: soil map, groundwater depth and the height of the ground, a building or a tree at a point, CPTs (sonderingen) with cone resistance, friction and, where measured, electrical conductivity over depth, drillings with layers, groundwater levels, electrical resistance of the ground along wells, TNO's 3D model GeoTOP, hydraulic conductivity per layer (REGIS II), and download links of the AHN point cloud",
  defaultTtlSeconds: 86_400,
  cacheMaxMb: 50,
  tools,
};
