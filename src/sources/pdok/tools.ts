/** Tool definitions for PDOK: names, descriptions and input schemas (what the model sees). Caveats live in the pdok skill. */
import { Schema } from "effect";
import { boolDefault, intDefault, oneOf, oneOfDefault, optNum, optNumList, optStr, str } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { pdokAddress } from "./address.ts";
import { COLLECTION_IDS, GEBRUIKSDOELEN, pdokFeatures } from "./features.ts";
import { pdokLocate } from "./locate.ts";
import { pdokParcel } from "./parcel.ts";

const addressTool = defineTool({
  name: "pdok_address",
  title: "Building facts for one address (BAG)",
  description:
    "Facts of one address and its building only (BAG, Kadaster): bouwjaar, oppervlakte m², gebruiksdoel, status of the object and its " +
    "panden, plus area codes, linked perceel ids and the point. Input: street + number + place, postcode + number, or a " +
    "16-digit BAG id. Not a place or street. Bouwjaar null = unknown. Parcels in detail: pdok_parcel. " +
    "A tool that takes an address takes it as text: no lookup here first. Only the area codes: pdok_locate.",
  parameters: Schema.Struct({
    adres: str("'Dam 1, Amsterdam', '1012JS 1' (add letter/toevoeging: '99A', '99-1') or a BAG id.", { trim: true, min: 2 }),
    geometrie: boolDefault("Add the object point and pand outlines as GeoJSON (lon/lat).", false),
  }),
  positional: ["adres"],
  readOnly: true,
  handler: (input) => pdokAddress(input),
});

const locateTool = defineTool({
  name: "pdok_locate",
  title: "Which gemeente, wijk and buurt a point or address lies in",
  description:
    "The areas that contain a point or address (PDOK): provincie, gemeente, woonplaats, wijk, buurt, waterschap, each " +
    "with code and name, plus the perceel ids (of a point: the perceel it lies in; of an address: its linked ones) and, for a point, the nearest address. Codes are today's Locatieserver " +
    "indeling (an older cbs_neighbourhood year may differ). Not for a place name: cbs_region or politie_area; " +
    "boundary files: dutch_data_map. politie_address gives the police units.",
  parameters: Schema.Struct({
    locatie: str("'lat,lon', RD 'x,y' or an address with number ('Dam 1, Amsterdam', '1012JS 1').", { trim: true, min: 2 }),
  }),
  positional: ["locatie"],
  readOnly: true,
  handler: (input) => pdokLocate(input),
});

const parcelTool = defineTool({
  name: "pdok_parcel",
  title: "Kadastrale percelen at an address, point or aanduiding",
  description:
    "Kadastrale percelen (Kadaster, CC BY 4.0) at an address, a point or an aanduiding ('ASD04 F 6417', 'Amsterdam F 6417'): " +
    "id, kadastrale gemeente, sectie, number, size m², point; the outline only with geometrie. No owner or price: " +
    "not open data.",
  parameters: Schema.Struct({
    locatie: str("Address ('Dam 1, Amsterdam'), 'lat,lon', RD 'x,y' or aanduiding ('ASD04 F 6417').", { trim: true, min: 2 }),
    geometrie: boolDefault("Add each outline as GeoJSON (lon/lat).", false),
  }),
  positional: ["locatie"],
  readOnly: true,
  handler: (input) => pdokParcel(input),
});

const featuresTool = defineTool({
  name: "pdok_features",
  title: "Buildings, objects and parcels in a small area (BAG, kadaster)",
  description:
    "Lists panden, verblijfsobjecten, ligplaatsen, standplaatsen or percelen in a small area (PDOK): within straalM of an " +
    "address or point (bij; nearest first, afstandM to the outline) or in a bbox, filtered by bouwjaar, gebruiksdoel or " +
    "minOppervlakte. Demolished or withdrawn BAG objects are left out. onvolledig = more exist than shown. No counts or " +
    "area names: overheid_query (gebied; count may then be a lower bound, group is refused).",
  parameters: Schema.Struct({
    collectie: oneOf("What to list.", COLLECTION_IDS),
    bij: optStr("Centre: address with number ('Dam 1, Amsterdam'), 'lat,lon' or RD 'x,y'. Or bbox.", { trim: true, min: 2 }),
    straalM: intDefault("Radius in m around bij.", 50, { min: 1, max: 250 }),
    bbox: optNumList("[minLon, minLat, maxLon, maxLat] WGS84, sides at most 0.05°. Unsorted, may be incomplete.", { min: 4, max: 4 }),
    bouwjaar: optStr("pand only: '1990', '1900-1950', '<1900', '>=2000'.", { trim: true }),
    gebruiksdoel: optStr(`pand, verblijfsobject: one of ${GEBRUIKSDOELEN.join(", ")}.`, { trim: true }),
    minOppervlakte: optNum("verblijfsobject only: minimum oppervlakte in m².", { min: 0 }),
    limit: intDefault("Maximum items.", 20, { min: 1, max: 100 }),
    geometrie: boolDefault("Add each outline or point as GeoJSON.", false),
    crs: oneOfDefault("Coordinates of punt and geometrie: wgs84 or rd (x/y).", ["wgs84", "rd"], "wgs84"),
  }),
  readOnly: true,
  handler: (input) => pdokFeatures(input),
});

export const tools: ToolDef[] = [addressTool, locateTool, parcelTool, featuresTool];
