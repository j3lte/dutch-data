/**
 * Source registry. Register a new source by importing it and adding it to SOURCES (see docs/adding-a-source.md).
 * The built-in meta source `dutch-data` carries `dutch_data_sources`, so the server is testable end to end and an
 * agent can see what is enabled.
 */
import { z } from "zod";
import { stats as cacheStats, setCacheLimits } from "../cache.ts";
import { ConfigError, getConfig, type SourceEnvName } from "../config.ts";
import { runtimeName, runtimeVersion } from "../runtime/index.ts";
import { VERSION } from "../version.ts";
import { source as cbs } from "./cbs/index.ts";
import { source as overheid } from "./overheid/index.ts";
import { source as politie } from "./politie/index.ts";
import { source as rechtspraak } from "./rechtspraak/index.ts";
import { source as tk } from "./tk/index.ts";
import { defineTool, type Source, type ToolDef } from "./types.ts";

export type { Source, ToolDef } from "./types.ts";

/** Data sources, in the order tools are listed. */
const DATA_SOURCES: readonly Source[] = [cbs, politie, tk, rechtspraak, overheid];

/** False when SOURCES names other sources. The meta source is always selected. */
function selected(s: Source): boolean {
  const ids = getConfig().sources;
  return ids === undefined || s === metaSource || ids.includes(s.id);
}

/** Throws ConfigError when SOURCES names an unknown source (checked at startup). */
export function checkSourceSelection(): void {
  const ids = getConfig().sources;
  if (!ids) return;
  const known = new Set(DATA_SOURCES.map((s) => s.id));
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length) throw new ConfigError(`SOURCES: unknown source ${unknown.join(", ")} (known: ${[...known].join(", ")})`);
}

function missingEnv(s: Source): SourceEnvName[] {
  const env = getConfig().sourceEnv;
  const missing: SourceEnvName[] = [];
  for (const name of s.requiresEnv ?? []) if (!env[name]) missing.push(name);
  return missing;
}

const sourcesTool = defineTool({
  name: "dutch_data_sources",
  title: "List Dutch data sources",
  description:
    "Which Dutch data sources this server has, whether each is enabled, its tools, and cache stats. Call first when " +
    "unsure which source answers a question.",
  inputSchema: z.object({}),
  readOnly: true,
  async handler() {
    const env = getConfig().sourceEnv;
    const cache = await cacheStats();
    return {
      server: { name: "dutch-data", version: VERSION, runtime: `${runtimeName()} ${runtimeVersion()}` },
      sources: DATA_SOURCES.map((s) => {
        const missing = missingEnv(s);
        return {
          id: s.id,
          name: s.name,
          homepage: s.homepage,
          description: s.description,
          enabled: selected(s) && missing.length === 0,
          ...(selected(s) ? {} : { disabledBy: "SOURCES" }),
          ...(missing.length ? { missingEnv: missing } : {}),
          ...(s.optionalEnv?.length ? { optionalEnv: s.optionalEnv.map((name) => ({ name, set: Boolean(env[name]) })) } : {}),
          tools: s.tools.filter((t) => getConfig().rawTools || !t.raw).map((t) => t.name),
        };
      }),
      cache: cache.map((c) => ({ source: c.source, entries: c.entries, expired: c.expired, mb: Math.round((c.bytes / 1048576) * 100) / 100 })),
    };
  },
});

export const metaSource: Source = {
  id: "dutch-data",
  name: "dutch-data",
  homepage: "https://github.com/j3lte/dutch-data",
  description: "Meta tools: which sources are available",
  defaultTtlSeconds: 0,
  tools: [sourcesTool],
};

export const sources: readonly Source[] = [metaSource, ...DATA_SOURCES];

for (const s of sources) setCacheLimits(s.id, { maxMb: s.cacheMaxMb ?? 50 });

/** Sources selected by SOURCES whose required env vars are set. */
export function enabledSources(): Source[] {
  return sources.filter((s) => selected(s) && missingEnv(s).length === 0);
}

/** Every tool of the enabled sources (raw passthroughs only with RAW_TOOLS). Names are unique (tests check). */
export function enabledTools(): ToolDef[] {
  const raw = getConfig().rawTools;
  const out: ToolDef[] = [];
  for (const s of enabledSources()) for (const t of s.tools) if (raw || !t.raw) out.push(t);
  return out;
}
