/**
 * Errors a tool may throw on purpose. The MCP layer turns both into `isError: true` results with a short,
 * LLM-readable message; anything else becomes a generic "internal error" (logged, never sent with a stack).
 */

/** Upstream API failure (HTTP status, network, timeout). `status` 0 = no response. */
export class UpstreamError extends Error {
  override name = "UpstreamError";
  constructor(
    readonly source: string,
    readonly status: number,
    message: string,
    readonly url?: string,
  ) {
    super(message);
  }
}

/** Bad or ambiguous input. `hint` tells the model how to fix the call (e.g. the candidate names). */
export class ToolInputError extends Error {
  override name = "ToolInputError";
  constructor(
    message: string,
    readonly hint?: string,
  ) {
    super(message);
  }
}

/** Message for a client: expected errors verbatim, everything else generic. */
export function clientMessage(err: unknown): { message: string; expected: boolean } {
  if (err instanceof ToolInputError) return { message: err.hint ? `${err.message}\n${err.hint}` : err.message, expected: true };
  if (err instanceof UpstreamError) {
    const status = err.status ? ` (HTTP ${err.status})` : "";
    return { message: `${err.source} upstream error${status}: ${err.message}`, expected: true };
  }
  return { message: "Internal error while running the tool.", expected: false };
}
