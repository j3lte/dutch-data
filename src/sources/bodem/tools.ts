/** Tool definitions for the BRO subsurface source: names, descriptions and input schemas (what the model sees). */
import { Schema } from "effect";
import { intDefault, oneOf, oneOfDefault, optBool, optInt, optNum, optOneOf, optStr, str } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { cptValues } from "./cpt.ts";
import { DRILLING_REGISTERS, drillingLayers } from "./drilling.ts";
import { geotopProfile } from "./geotop.ts";
import { groundwaterSeries } from "./groundwater.ts";
import { nearbyInvestigations } from "./nearby.ts";
import { bodemPlace } from "./place.ts";
import { pointCloud } from "./pointcloud.ts";
import { regisProfile } from "./regis.ts";
import { resistivity } from "./resistivity.ts";

const placeTool = defineTool({
  name: "bodem_place",
  title: "Soil, groundwater depth, ground and building height at a point",
  description:
    "Grondsoort (soil map), grondwaterstand GHG/GLG/GVG and grondwatertrap (model) and maaiveldhoogte in m NAP (AHN) at one " +
    "address or point, and how high a building or tree stands there (gebouwhoogte: one 0.5 m cell, not its top). Soil is a map, groundwater a model, heights are measurements; none is an investigation of the spot. Drillings and wells nearby: bodem_nearby; fresh or salt groundwater: bodem_resistivity.",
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
    "Start here for the subsurface (ondergrond) near an address or point; it takes the address itself. Lists nearest first: sondering (CPT), boring (soil drilling) " +
    "with end depth and date, or put (groundwater well, peilbuis) with screen depth and series period, running series first and those without measurement dates last. Each row has lat and lon. " +
    "Then bodem_cpt for the cone resistance and friction of a sondering, bodem_drilling for the soil layers of a boring, bodem_groundwater for the levels (grondwaterstand) of a put. " +
    "CPTs with electrical conductivity: geleidbaarheid=true. " +
    "put also lists formation resistance dossiers (FRD) in the circle; to look for formatieweerstand itself: bodem_resistivity. " +
    "Not for drinking water, pollution or foundation advice; river water levels: rws_*.",
  parameters: Schema.Struct({
    locatie: str("Address with number, or 'lat,lon'.", { trim: true, min: 2 }),
    soort: oneOf("What to list.", ["sondering", "boring", "put"]),
    straalM: optInt("Radius in m; default 500, put 1000, at most 3000; with geleidbaarheid default 10000, at most 50000.", { min: 10, max: 50000 }),
    geleidbaarheid: optBool("sondering: only CPTs with electrical conductivity over depth; rare, so up to 50 km away."),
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

const cptTool = defineTool({
  name: "bodem_cpt",
  title: "Cone resistance, friction and conductivity of one CPT (BRO)",
  description:
    "One CPT (sondering) by its id (CPT…); which cone penetration tests are near an address: bodem_nearby soort=sondering. Measured per depth step: cone resistance (conusweerstand, MPa), local friction (plaatselijke wrijving, MPa) and friction ratio (wrijvingsgetal, %), " +
    "and the electrical conductivity (elektrische geleidbaarheid, EC, S/m) where measured. Also the web page to view the CPT, with a tab for its graph (sondeergrafiek). " +
    "EC is rare (bodem_nearby geleidbaarheid=true finds it) and of soil and pore water together, not of the groundwater alone; along a well and over time, formatieweerstand or an FRD id: bodem_resistivity. Not hydraulic conductivity (doorlatendheid: bodem_regis). " +
    "Numbers only. They do not say which soil this is, what it can bear (draagkracht) or which foundation fits: give no verdict on that, not even a probable one.",
  parameters: Schema.Struct({
    cpt: str("CPT id, e.g. CPT000000044567.", { trim: true, min: 1 }),
    vanM: optNum("From, m below the reference point.", { min: 0, max: 200 }),
    totM: optNum("To, m below the reference point.", { min: 0, max: 200 }),
    stapM: optNum("Depth step in m; default gives at most 60 steps.", { min: 0.02, max: 10 }),
  }),
  positional: ["cpt"],
  readOnly: true,
  handler: (input) => cptValues(input),
});

const resistivityTool = defineTool({
  name: "bodem_resistivity",
  title: "Electrical formation resistance of the ground at a monitoring well (BRO FRD)",
  description:
    "Start here for fresh, brackish or salt groundwater (zoet, brak, zout, verzilting) and the depth where it changes. " +
    "Formatieweerstand: electrical resistance in ohmm of the ground with its groundwater, measured with a geo-ohm cable along a well. Give locatie to find dossiers (FRD) near a place, or frd for the latest value per depth and its course over time. " +
    "It is resistance, not conductivity (mSm is 1000/ohmm); low can be salt water or clay. Few wells have it. Not hydraulic conductivity (doorlatendheid, k-waarde, kD, weerstand c): bodem_regis.",
  parameters: Schema.Struct({
    frd: optStr("FRD id, e.g. FRD000000000002.", { trim: true, min: 1 }),
    locatie: optStr("Address with number, or 'lat,lon'.", { trim: true, min: 2 }),
    straalM: optInt("locatie: radius in m; default 5000.", { min: 10, max: 50_000 }),
    limit: optInt("locatie: most dossiers with measurements; default 10.", { min: 1, max: 50 }),
    van: optStr("frd: from, YYYY[-MM[-DD]]; also limits the trend.", { trim: true, min: 4 }),
    tot: optStr("frd: up to and including, YYYY[-MM[-DD]]; also limits the trend.", { trim: true, min: 4 }),
    metingen: optOneOf("frd: alle adds reeks, every measurement per depth; default laatste.", ["laatste", "alle"]),
  }),
  positional: ["frd"],
  readOnly: true,
  handler: (input) => resistivity(input),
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

const regisTool = defineTool({
  name: "bodem_regis",
  title: "How well water flows through the layers under a point (REGIS II model)",
  description:
    "Doorlatendheid: horizontal and vertical hydraulic conductivity (kh, kv), doorlaatvermogen kD and weerstand c per hydrogeological layer (aquifer, clay) under one address or point, " +
    "often hundreds of m deep. Regional model of TNO (100 m cells), not a measurement, not for one building. Not electrical conductivity (bodem_cpt) and nothing on salt or fresh water (bodem_resistivity). " +
    "Terms: CC0 in the national register, but dinoloket.nl, which the file names, allows only personal, non-commercial use, otherwise permission of TNO. Clay, peat or sand per layer: bodem_geotop.",
  parameters: Schema.Struct({
    locatie: str("Address with number, or 'lat,lon'.", { trim: true, min: 2 }),
    diepteM: optInt("Only layers that start less than this many m below the top; default all.", { min: 1, max: 1600 }),
  }),
  positional: ["locatie"],
  readOnly: true,
  handler: (input) => regisProfile(input),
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

export const tools: readonly ToolDef[] = [placeTool, nearbyTool, groundwaterTool, drillingTool, cptTool, resistivityTool, geotopTool, regisTool, pointCloudTool];
