/** Tool definitions for NDW: names, descriptions and input schemas (what the model sees). Caveats live in the ndw skill. */
import { Schema } from "effect";
import { boolDefault, intDefault, oneOf, oneOfDefault, optNum, optNumList, optOneOf, optStr, str } from "../../core/schema.ts";
import { PROVINCIES } from "../../lib/provinces.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { FEEDS } from "./feed.ts";
import { bridgeOpenings } from "./bridges.ts";
import { charging } from "./charging.ts";
import { matrixSigns } from "./msi.ts";
import { RAW_MAX, rawFeed } from "./raw.ts";
import { TRAFFIC_GROEPEN, TRAFFIC_SOORTEN, trafficNow } from "./traffic.ts";

const trafficTool = defineTool({
  name: "ndw_traffic_now",
  title: "Traffic jams, accidents and roadworks now",
  description:
    "Jams, accidents, roadworks on Dutch roads now (NDW, per min): road, from/to, delay, queue km; " +
    "totalen over all matches. Filter: road, provincie, place. Planned: CLI `dutch-data ndw roadworks-planned`.",
  parameters: Schema.Struct({
    wegnummer: optStr("Road, e.g. A2, N201.", { trim: true, min: 1 }),
    provincie: optOneOf("Provincie.", PROVINCIES),
    bij: optStr("Place or address: within 15 km, nearest first.", { trim: true, min: 2 }),
    soort: oneOfDefault("What to list.", TRAFFIC_SOORTEN, "alles"),
    groepeerOp: optOneOf("groepen (sums per road/provincie), not situaties.", TRAFFIC_GROEPEN),
    limit: intDefault("Max situaties or groepen.", 20, { min: 1, max: 100 }),
  }),
  readOnly: true,
  handler: (input) => trafficNow(input),
});

const bridgesTool = defineTool({
  name: "ndw_bridge_openings",
  title: "Bridge openings now and planned",
  description:
    "Road bridges that are open for shipping now or will open soon (NDW planning, refreshed each minute): per bridge " +
    "the next 5 openings, open-now first. Names come from FIS (nearest bridge within 150 m). Filter by name or place.",
  parameters: Schema.Struct({
    naam: optStr("Bridge name or its start, e.g. Julianabrug.", { trim: true, min: 2 }),
    bij: optStr("Place or address: bridges within 15 km, nearest first.", { trim: true, min: 2 }),
    limit: intDefault("Max bridges.", 20, { min: 1, max: 100 }),
  }),
  readOnly: true,
  // a cold FIS bridge list is 14 pages at 2 req/s
  deadlineSeconds: 180,
  handler: (input) => bridgeOpenings(input),
});

const msiTool = defineTool({
  name: "ndw_matrix_signs",
  title: "Matrix signs above the lanes now",
  description:
    "Matrix signs over a motorway now, per gantry: per lane '80' (limit), '90 advies', X (closed), naar links/rechts, einde.",
  parameters: Schema.Struct({
    wegnummer: str("Road, e.g. A2.", { trim: true, min: 1 }),
    vanKm: optNum("From km (hectometre).", { min: 0, max: 400 }),
    totKm: optNum("To km.", { min: 0, max: 400 }),
    rijbaan: optOneOf("R (km rising) or L.", ["L", "R"]),
    ookLeeg: boolDefault("Also blank gantries.", false),
    limit: intDefault("Max gantries.", 20, { min: 1, max: 100 }),
  }),
  positional: ["wegnummer"],
  readOnly: true,
  handler: (input) => matrixSigns(input),
});

const chargingTool = defineTool({
  name: "ndw_charging",
  title: "EV charging points now",
  description:
    "Electric car charging points in the Netherlands now (NDW DOT-NL): address, operator, per connector type and power " +
    "how many are free, tariff ids (no prices). aantal counts locations, each with one or more connectors " +
    "(totalen.aansluitingen); totaal - vrij is not \"in use\". No national count. One of gebied, bij or bbox.",
  parameters: Schema.Struct({
    gebied: optStr("Gemeente, woonplaats, wijk or buurt: inside its outline.", { trim: true, min: 2 }),
    bij: optStr("Place or address: within km, nearest first.", { trim: true, min: 2 }),
    km: optNum("Radius with bij (default 1).", { min: 0.1, max: 25 }),
    bbox: optNumList("[minLon, minLat, maxLon, maxLat] WGS84, at most 1 square degree.", { min: 4, max: 4 }),
    minKw: optNum("Only connectors of at least this power, e.g. 50 for fast charging.", { min: 0.1 }),
    alleenVrij: boolDefault("Only connectors free now.", false),
    limit: intDefault("Max locations.", 20, { min: 1, max: 100 }),
  }),
  readOnly: true,
  handler: (input) => charging(input),
});

const rawTool = defineTool({
  name: "ndw_raw",
  raw: true,
  title: "Raw NDW DATEX II situations",
  description:
    "The first situations of an NDW feed as DATEX II XML (actueel_beeld: incidents, jams, roadworks now; " +
    "planningsfeed_brugopeningen: bridge openings), for fields the ndw tools don't read. At most 200 KB.",
  parameters: Schema.Struct({
    feed: oneOf("Feed.", FEEDS),
    limit: intDefault("Situations to return.", 5, { min: 1, max: RAW_MAX }),
  }),
  positional: ["feed"],
  readOnly: true,
  handler: (input) => rawFeed(input),
});

export const tools: ToolDef[] = [trafficTool, bridgesTool, msiTool, chargingTool, rawTool];
