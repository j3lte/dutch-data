/** Tool definitions for NDW: names, descriptions and input schemas (what the model sees). Caveats live in the ndw skill. */
import { Schema } from "effect";
import { intDefault, oneOf } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { FEEDS } from "./feed.ts";
import { rawFeed } from "./raw.ts";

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

export const tools: ToolDef[] = [rawTool];
