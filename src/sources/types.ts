import type { z } from "zod";
import type { SourceEnvName } from "../config.ts";

export type InputSchema = z.ZodObject;

/**
 * One tool, shared by the CLI, the stdio MCP server and the HTTP MCP server.
 * Name: `<source>_<verb>[_<noun>]`, snake_case. The description is written for an LLM: when to use it, what it
 * returns, which other tool to call first. Handlers return JSON-serialisable data (no undefined-heavy objects:
 * omit keys instead) and throw ToolInputError / UpstreamError for expected failures.
 */
export interface ToolDef<S extends InputSchema = InputSchema> {
  name: string;
  title?: string;
  description: string;
  inputSchema: S;
  /** All tools are read-only (MCP annotation readOnlyHint). */
  readOnly: true;
  /**
   * Raw passthrough to the source's own API (GET, host-restricted, size-capped) for queries the other tools don't
   * cover. Hidden when RAW_TOOLS=false.
   */
  raw?: true;
  /**
   * Force JSON for this tool's MCP result, whatever OUTPUT_FORMAT says: for output that is a standard format of its
   * own (GeoJSON), which TOON would make invalid and larger.
   */
  outputFormat?: "json";
  /** CLI only: input properties that may be given as positional arguments, in order. */
  positional?: readonly string[];
  // method syntax on purpose: bivariant parameter, so ToolDef<Specific> fits in ToolDef[]
  handler(input: z.output<S>): Promise<unknown>;
}

export interface Source {
  /** Short id: tool prefix (`cbs` → `cbs_*`), cache file (`<CACHE_DIR>/cbs.db`), CLI namespace. [a-z0-9-]+ */
  id: string;
  /** Human name, e.g. "CBS StatLine". */
  name: string;
  homepage: string;
  /** One line: what data this source answers. */
  description: string;
  /** Env vars without which the source is disabled (its tools are not registered). */
  requiresEnv?: readonly SourceEnvName[];
  /** Env vars that unlock extra endpoints or higher limits. */
  optionalEnv?: readonly SourceEnvName[];
  /** Default cache TTL for this source's responses, seconds. Tools pick shorter/longer TTLs per call. */
  defaultTtlSeconds: number;
  /** Upper bound of the source's cache file (stored JSON), MB. Default 50. */
  cacheMaxMb?: number;
  tools: readonly ToolDef[];
}

/** Identity helper that keeps the handler's input type inferred from the schema. */
export function defineTool<S extends InputSchema>(def: ToolDef<S>): ToolDef {
  return def as unknown as ToolDef;
}
