/** Tool definitions for NDW: names, descriptions and input schemas (what the model sees). Caveats live in the ndw skill. */
import { Schema } from "effect";
import { intDefault, oneOf, oneOfDefault, optStr } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { FEEDS } from "./feed.ts";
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
    provincie: optStr("Provincie, e.g. Gelderland.", { trim: true, min: 2 }),
    bij: optStr("Place or address: situations within 15 km, nearest first.", { trim: true, min: 2 }),
    soort: oneOfDefault("What to list.", TRAFFIC_SOORTEN, "alles"),
    limit: intDefault("Max situations.", 20, { min: 1, max: 100 }),
  }),
  readOnly: true,
  handler: (input) => trafficNow(input),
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

export const tools: ToolDef[] = [trafficTool, rawTool];
