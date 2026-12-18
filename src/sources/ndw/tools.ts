/** Tool definitions for NDW: names, descriptions and input schemas (what the model sees). Caveats live in the ndw skill. */
import { Schema } from "effect";
import { intDefault, oneOf, oneOfDefault, optOneOf, optStr } from "../../core/schema.ts";
import { PROVINCIES } from "../../lib/provinces.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { FEEDS } from "./feed.ts";
import { bridgeOpenings } from "./bridges.ts";
import { rawFeed } from "./raw.ts";
import { TRAFFIC_SOORTEN, trafficNow } from "./traffic.ts";

const trafficTool = defineTool({
  name: "ndw_traffic_now",
  title: "Traffic jams, accidents and roadworks now",
  description:
    "Jams, accidents and roadworks on Dutch roads right now (NDW, refreshed each minute): road, from/to, delay, queue " +
    "length, since when. Filter by road, provincie or place (15 km). soort werk = roadworks active now only; planned " +
    "roadworks are not in this source yet.",
  parameters: Schema.Struct({
    wegnummer: optStr("Road, e.g. A2, N201.", { trim: true, min: 1 }),
    provincie: optOneOf("Provincie.", PROVINCIES),
    bij: optStr("Place or address: situations within 15 km, nearest first.", { trim: true, min: 2 }),
    soort: oneOfDefault("What to list.", TRAFFIC_SOORTEN, "alles"),
    limit: intDefault("Max situations.", 20, { min: 1, max: 100 }),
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

const rawTool = defineTool({
  name: "ndw_raw",
  raw: true,
  title: "Raw NDW DATEX II situations",
  description:
    "The first situations of an NDW feed as DATEX II XML (actueel_beeld: incidents, jams, roadworks now; " +
    "planningsfeed_brugopeningen: bridge openings), for fields the ndw tools don't read. At most 200 KB.",
  parameters: Schema.Struct({
    feed: oneOf("Feed.", FEEDS),
    limit: intDefault("Situations to return.", 5, { min: 1, max: 20 }),
  }),
  positional: ["feed"],
  readOnly: true,
  handler: (input) => rawFeed(input),
});

export const tools: ToolDef[] = [trafficTool, bridgesTool, rawTool];
