/** The one kadaster tool: the history of an address, building or street. */
import { Schema } from "effect";
import { optStr, str } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { isDay, today } from "../../lib/dates.ts";
import { kadasterHistory } from "./history.ts";

/** A calendar day that is not in the future. */
const PAST_DAY = { test: (s: string) => isDay(s) && s <= today(), message: "datum is a real day as YYYY-MM-DD, today or earlier" };

export const tools: ToolDef[] = [
  defineTool({
    name: "kadaster_history",
    title: "History of an address, building or street (BAG)",
    description:
      "History of one address, building or street in the BAG: earlier area, registered use and status, a home that was split or merged, " +
      "a demolished building and what stands there now, a former street name; with datum also the state on that day. " +
      "Dates are those of the register. For the facts as they are now: pdok_address.",
    parameters: Schema.Struct({
      adres: str("Street, number and place, postcode and number, street and place, or a 16-digit BAG id.", { trim: true, min: 2 }),
      datum: optStr("Also give the state on this day (YYYY-MM-DD).", { trim: true, refine: PAST_DAY }),
    }),
    readOnly: true,
    positional: ["adres"],
    handler: (input) => kadasterHistory(input),
  }),
];
