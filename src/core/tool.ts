/**
 * One tool, shared by the CLI and the MCP servers (stdio and HTTP), and the source that groups tools.
 * Name: `<source>_<verb>[_<noun>]`, snake_case. The description is written for an LLM: when to use it, what it
 * returns, which other tool to call first. Handlers return JSON-serialisable data (omit keys instead of undefined)
 * and fail with ToolInputError / UpstreamError / SourceUnavailable; anything else is a defect ("internal error").
 */
import type { Effect, Schema } from "effect";
import type { Background } from "./background.ts";
import type { Cache } from "./cache/cache.ts";
import type { CacheStore, ExtraCacheFile } from "./cache/store.ts";
import type { AppConfig, SourceEnvName } from "./config.ts";
import type { SqliteFiles } from "./db.ts";
import type { Downloads } from "./downloads.ts";
import type { SourceUnavailable, ToolInputError, UpstreamError } from "./errors.ts";
import type { Upstream } from "./http/upstream.ts";
import type { KeyInfo } from "./keys.ts";
import type { Memo } from "./memo.ts";
import type { PdfText } from "./pdf-text.ts";
import type { Format } from "../format.ts";

/** Services a handler may use. Grows when a source needs more. */
export type ToolServices = AppConfig | Upstream | Cache | CacheStore | SqliteFiles | Memo | PdfText | Background | Downloads;

export type ToolFailure = ToolInputError | UpstreamError | SourceUnavailable;

export type Parameters = Schema.Struct<Schema.Struct.Fields>;

export interface ToolDef<S extends Parameters = Parameters> {
  name: string;
  title?: string;
  description: string;
  /** Input schema, built with the helpers in schema.ts. */
  parameters: S;
  /** All tools are read-only (MCP annotation readOnlyHint). */
  readOnly: true;
  /**
   * Raw passthrough to the source's own API (GET, host-restricted, size-capped) for queries the other tools don't
   * cover. Hidden when RAW_TOOLS=false.
   */
  raw?: true;
  /**
   * May offer its table as a file (`Downloads.offerFile`). Never for a tool whose rows are about persons; the licence
   * must allow passing the data on; its size is checked before the fetch.
   */
  exportsTable?: true;
  /**
   * Force JSON for this tool's result, whatever the format setting says: for output that is a standard format of its
   * own (GeoJSON), which TOON would make invalid and larger.
   */
  outputFormat?: "json";
  /** CLI only: input properties that may be given as positional arguments, in order. */
  positional?: readonly string[];
  /**
   * Load this tool upfront in Claude Code even when it defers MCP tools behind tool search (`_meta`
   * `"anthropic/alwaysLoad": true`). Only for the server's status tool (`dutch_data_sources`) and the map tool
   * (`dutch_data_map`): the owner wants agents to find maps without tool search. Every upfront tool costs context on
   * every turn.
   */
  alwaysLoad?: true;
  /**
   * Raised length caps (code points) for arguments that legitimately take long input, per top-level argument; every
   * other string argument, nested ones and object keys included, is capped at 2 000 (`src/core/arg-length.ts`).
   */
  argLimits?: { readonly [K in keyof S["fields"]]?: number };
  /** MCP deadline per call. 180 for tools that reach CBS observations, overheid CSV or Socrata; default 60. */
  deadlineSeconds?: 60 | 180;
  /** Env vars without which this tool alone cannot work; `Source.requiresEnv` covers every tool and command. */
  requiresEnv?: readonly SourceEnvName[];
  /**
   * Env vars of which any one lets this tool work, if only partly: it is hidden only when none is usable, and says
   * with `keyGap` what it could not check. At least two names, none also in `requiresEnv`.
   */
  requiresOneOf?: readonly SourceEnvName[];
  /** Deadline per decoded input, for a tool whose heavy mode alone needs 180 s; `deadlineSeconds` stays the maximum. */
  deadlineFor?(input: S["Type"]): 60 | 180;
  // method syntax on purpose: bivariant parameter, so ToolDef<Specific> fits in ToolDef[]
  handler(input: S["Type"]): Effect.Effect<unknown, ToolFailure, ToolServices>;
}

export interface Source {
  /** Short id: tool prefix (`cbs` → `cbs_*`), cache file (`<CACHE_DIR>/cbs.db`), CLI namespace. [a-z0-9-]+ */
  id: string;
  /** Human name, e.g. "CBS StatLine". */
  name: string;
  homepage: string;
  /**
   * The licence the source's data is published under, short ("CC0 1.0"); shown by dutch_data_sources with details, so
   * an answer can name it. State what the publisher states, with the page checked in a comment next to the value; a
   * source whose datasets differ says so. `licenceUrl` is the licence text.
   */
  licence?: string;
  licenceUrl?: string;
  /** One line: what data this source answers. */
  description: string;
  /** Env vars without which the source is disabled (its tools are not registered). */
  requiresEnv?: readonly SourceEnvName[];
  /** Every key the source uses. One that no `requiresEnv` or `requiresOneOf` names is optional. */
  keys?: readonly KeyInfo[];
  /** Default cache TTL for this source's responses, seconds. Tools pick shorter/longer TTLs per call. */
  defaultTtlSeconds: number;
  /** Upper bound of the source's cache file (stored JSON), MB. Default 50. */
  cacheMaxMb?: number;
  /**
   * Other SQLite files of this source in CACHE_DIR (a local index): `cache clear <id>` deletes each, with its
   * -wal/-shm, but only while it carries its application id stamp.
   */
  extraCacheFiles?: readonly ExtraCacheFile[];
  /**
   * CLI only, never MCP: `dutch-data <id> <name> [args]` runs the command with its raw arguments (`--help` included)
   * instead of a tool, for work a person or a spawned child starts (building a local index). The text is printed on
   * stdout (nothing when empty); an error is stderr and exit 1. Checked before the tools. `format` is the output flag
   * the CLI took off the arguments (--json, --toon, --pretty), for a command that prints data.
   */
  commands?: ReadonlyMap<string, SourceCommandEntry>;
  tools: readonly ToolDef[];
}

export type SourceCommand = (args: readonly string[], format: Format) => Effect.Effect<string, ToolInputError | UpstreamError | SourceUnavailable, ToolServices>;

/** A CLI-only command: one line for the source help and the README, and the command itself. */
export interface SourceCommandEntry {
  summary: string;
  run: SourceCommand;
}

/** Identity helper that keeps the handler's input type inferred from the schema. */
export function defineTool<S extends Parameters>(def: ToolDef<S>): ToolDef {
  return def as unknown as ToolDef;
}
