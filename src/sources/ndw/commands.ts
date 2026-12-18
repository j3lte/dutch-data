/** CLI-only commands of the ndw source (never MCP tools): the big NDW feeds, read on request into a file. */
import type { SourceCommandEntry } from "../../core/tool.ts";
import { plannedCommand } from "./planned.ts";
import { travelCommand } from "./travel.ts";

export const commands: ReadonlyMap<string, SourceCommandEntry> = new Map([
  ["roadworks-planned", { summary: "Planned roadworks and events, from the 157 MB planning feed", run: plannedCommand }],
  ["travel-times", { summary: "Travel times and delays per road segment now, from the 56 MB measurement feed", run: travelCommand }],
]);
