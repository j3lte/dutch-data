/** CLI-only commands of the ndw source (never MCP tools): the big NDW feeds, read on request into a file. */
import type { SourceCommand } from "../../core/tool.ts";
import { plannedCommand } from "./planned.ts";

export const commands: ReadonlyMap<string, SourceCommand> = new Map([["roadworks-planned", plannedCommand]]);
