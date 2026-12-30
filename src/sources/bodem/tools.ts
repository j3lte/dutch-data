/** Tool definitions for the BRO subsurface source: names, descriptions and input schemas (what the model sees). */
import { Schema } from "effect";
import { intDefault, oneOf, oneOfDefault, optInt, optNum, optOneOf, optStr, str } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { DRILLING_REGISTERS, drillingLayers } from "./drilling.ts";
import { geotopProfile } from "./geotop.ts";
import { groundwaterSeries } from "./groundwater.ts";
import { nearbyInvestigations } from "./nearby.ts";
import { bodemPlace } from "./place.ts";
import { pointCloud } from "./pointcloud.ts";

const placeTool = defineTool({
  name: "bodem_place",
  title: "Soil, groundwater depth, ground and building height at a point",
  description:
    "Grondsoort (soil map), grondwaterstand GHG/GLG/GVG and grondwatertrap (model) and maaiveldhoogte in m NAP (AHN) at one " +
    "address or point, and how high a building or tree stands there (gebouwhoogte: one 0.5 m cell, not its top). Soil is a map, groundwater a model, heights are measurements; none is an investigation of the spot. Drillings and wells nearby: bodem_nearby.",
  parameters: Schema.Struct({
    locatie: str("Address with number, or 'lat,lon'.", { trim: true, min: 2 }),
  }),
  positional: ["locatie"],
  readOnly: true,
  handler: (input) => bodemPlace(input),
});

const nearbyTool = defineTool({
  name: "bodem_nearby",
  title: "Soil investigations and wells nearby (BRO)",
  description:
    "Start here for the subsurface (ondergrond) near a place. Lists nearest first: sondering (CPT), boring (soil drilling) " +
    "with end depth and date, or put (groundwater well, peilbuis) with screen depth and series period, running series first and those without measurement dates last. Each row has lat and lon. " +
    "Then bodem_drilling for the soil layers of a boring, bodem_groundwater for the levels (grondwaterstand) of a put. " +
    "No CPT curves. Not for drinking water, pollution or foundation advice; river water levels: rws_*.",
  parameters: Schema.Struct({
    locatie: str("Address with number, or 'lat,lon'.", { trim: true, min: 2 }),
    soort: oneOf("What to list.", ["sondering", "boring", "put"]),
    straalM: optInt("Radius in m; default 500, for put 1000.", { min: 10, max: 3000 }),
    minDiepteM: optNum("sondering/boring: end depth at least this many m.", { min: 0, max: 200 }),
    vanaf: optStr("sondering/boring: done on or after, YYYY[-MM[-DD]].", { trim: true, min: 4 }),
    reeksVanaf: optStr("put: series that start by this date and still run, YYYY[-MM[-DD]].", { trim: true, min: 4 }),
    limit: intDefault("Most rows.", 20, { min: 1, max: 100 }),
  }),
  positional: ["locatie", "soort"],
  readOnly: true,
  handler: (input) => nearbyInvestigations(input),
});

const groundwaterTool = defineTool({
  name: "bodem_groundwater",
  title: "Groundwater levels of one well (BRO)",
  description:
    "Grondwaterstand over time of one GLD series (peilbuis), measured: mean, lowest and highest day per year, month or day " +
    "in m NAP, and cm below ground level where known. Get the gld id from bodem_nearby soort=put.",
  parameters: Schema.Struct({
    gld: str("GLD id, e.g. GLD000000013726.", { trim: true, min: 1 }),
    van: optStr("From, YYYY[-MM[-DD]].", { trim: true, min: 4 }),
    tot: optStr("Up to and including, YYYY[-MM[-DD]].", { trim: true, min: 4 }),
    per: oneOfDefault("Row period; dag: at most 366 rows.", ["dag", "maand", "jaar"], "jaar"),
  }),
  positional: ["gld"],
  readOnly: true,
  handler: (input) => groundwaterSeries(input),
});

const drillingTool = defineTool({
  name: "bodem_drilling",
  title: "Soil layers of one drilling (BRO)",
  description:
    "Soil layers (bodemopbouw: zand, klei, veen, depths in m) of one boring as described in BRO, with position, date and " +
    "the groundwater seen while drilling. Get the BHR id from bodem_nearby soort=boring.",
  parameters: Schema.Struct({
    bhr: str("BHR id, e.g. BHR000000378640.", { trim: true, min: 1 }),
    register: optOneOf("Register from bodem_nearby; tried in turn when absent.", DRILLING_REGISTERS),
  }),
  positional: ["bhr"],
  readOnly: true,
  handler: (input) => drillingLayers(input),
});

const geotopTool = defineTool({
  name: "bodem_geotop",
  title: "Soil layers expected under a point (GeoTOP model)",
  description:
    "Grondsoort (veen, klei, zand, grind) and geological unit per layer expected under one address or point, with chances. " +
    "Model of TNO (100 m cells), not a measurement. Experimental. The file refers to dinoloket.nl for its terms (personal, non-commercial use, otherwise permission of TNO). " +
    "Measured layers near a place: start with bodem_nearby soort=boring; surface soil type: bodem_place.",
  parameters: Schema.Struct({
    locatie: str("Address with number, or 'lat,lon'.", { trim: true, min: 2 }),
    diepteM: intDefault("Depth in m below the top of the model.", 30, { min: 1, max: 160 }),
  }),
  positional: ["locatie"],
  readOnly: true,
  handler: (input) => geotopProfile(input),
});

const pointCloudTool = defineTool({
  name: "bodem_pointcloud",
  title: "Download links of the AHN laser points (LAZ) at a point",
  description:
    "AHN puntenwolk (point cloud, lidar, LAZ/COPC): official download link, size, flight years and licence per AHN version for the square km " +
    "of one address or point. Links only, never the points. One height of the ground or a building: bodem_place.",
  parameters: Schema.Struct({
    locatie: str("Address with number, or 'lat,lon'.", { trim: true, min: 2 }),
  }),
  positional: ["locatie"],
  readOnly: true,
  handler: (input) => pointCloud(input),
});

export const tools: readonly ToolDef[] = [placeTool, nearbyTool, groundwaterTool, drillingTool, geotopTool, pointCloudTool];
