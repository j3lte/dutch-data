/**
 * Binds the tool registry to an McpServer. Results are one text block, encoded per OUTPUT_FORMAT (TOON by default:
 * fewer tokens). No structuredContent: clients may hand both to the model, which would double the tokens.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { getConfig } from "../config.ts";
import { clientMessage } from "../errors.ts";
import { formatResult } from "../format.ts";
import { log } from "../log.ts";
import { enabledTools, type ToolDef } from "../sources/index.ts";

export interface TextResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

/** Run a tool handler and encode the result; expected errors become `isError` results, others a generic one. */
export async function runTool(tool: ToolDef, input: unknown): Promise<TextResult> {
  const started = performance.now();
  try {
    const data = await tool.handler(input as never);
    return { content: [{ type: "text", text: formatResult(data, tool.outputFormat ?? getConfig().outputFormat) }] };
  } catch (err) {
    const { message, expected } = clientMessage(err);
    if (expected) log.info("tool error", { tool: tool.name, error: message });
    else log.error("tool failed", { tool: tool.name, error: (err as Error)?.stack ?? String(err) });
    return { content: [{ type: "text", text: message }], isError: true };
  } finally {
    log.debug("tool", { tool: tool.name, ms: Math.round(performance.now() - started) });
  }
}

export function registerTools(server: McpServer, tools: readonly ToolDef[] = enabledTools()): void {
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        ...(tool.title ? { title: tool.title } : {}),
        description: tool.description,
        inputSchema: tool.inputSchema,
        // idempotentHint and destructiveHint are meaningful only when readOnlyHint is false (MCP spec), and every
        // tool here is read-only: leaving them out saves ~4 KB of tools/list, paid on every prompt.
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      (input: unknown) => runTool(tool, input),
    );
  }
}
