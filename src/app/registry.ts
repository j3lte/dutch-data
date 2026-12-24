/**
 * Source registry. Register a new source by importing it and adding it to DATA_SOURCES (see docs/adding-a-source.md).
 * The built-in meta source `dutch-data` carries `dutch_data_sources`, so the server is testable end to end and an
 * agent can see what is enabled.
 */
import { Effect, Schema } from "effect";
import type { SourceEnvName } from "../core/config.ts";
import { CacheStore } from "../core/cache/store.ts";
import { AppConfig, type Config } from "../core/config.ts";
import { ConfigError } from "../core/errors.ts";
import { optionalKeyNames } from "../core/keys.ts";
import { optBool } from "../core/schema.ts";
import { defineTool, type Source, type ToolDef } from "../core/tool.ts";
import { DISCLAIMER } from "./disclaimer.ts";
import { mapTool } from "./map/tool.ts";
import { runtimeName, runtimeVersion } from "../runtime/index.ts";
import { source as algoritmes } from "../sources/algoritmes/index.ts";
import { source as bekendmakingen } from "../sources/bekendmakingen/index.ts";
import { source as raad } from "../sources/raad/index.ts";
import { source as cbs } from "../sources/cbs/index.ts";
import { source as overheid } from "../sources/overheid/index.ts";
import { source as politie } from "../sources/politie/index.ts";
import { source as rechtspraak } from "../sources/rechtspraak/index.ts";
import { source as tk } from "../sources/tk/index.ts";
import { source as ndw } from "../sources/ndw/index.ts";
import { source as rdw } from "../sources/rdw/index.ts";
import { source as lucht } from "../sources/lucht/index.ts";
import { source as pdok } from "../sources/pdok/index.ts";
import { source as knmi } from "../sources/knmi/index.ts";
import { source as tenderned } from "../sources/tenderned/index.ts";
import { source as rijksfin } from "../sources/rijksfin/index.ts";
import { source as rivm } from "../sources/rivm/index.ts";
import { source as kiesraad } from "../sources/kiesraad/index.ts";
import { source as woo } from "../sources/woo/index.ts";
import { source as duo } from "../sources/duo/index.ts";
import { source as rce } from "../sources/rce/index.ts";
import { source as roo } from "../sources/roo/index.ts";
import { source as cbg } from "../sources/cbg/index.ts";
import { source as rws } from "../sources/rws/index.ts";
import { source as wetten } from "../sources/wetten/index.ts";
import { VERSION } from "../version.ts";

/** Data sources, in the order tools are listed. */
const DATA_SOURCES: readonly Source[] = [cbs, politie, tk, rechtspraak, wetten, rws, ndw, rdw, pdok, lucht, knmi, tenderned, bekendmakingen, raad, algoritmes, rijksfin, woo, duo, rivm, kiesraad, rce, roo, cbg, overheid];

const META_ID = "dutch-data";

/** False when SOURCES names other sources. The meta source is always selected. */
function selected(config: Config, s: Source): boolean {
  const ids = config.sources;
  return ids === undefined || s.id === META_ID || ids.includes(s.id);
}

function missingEnv(config: Config, s: Source): SourceEnvName[] {
  return (s.requiresEnv ?? []).filter((name) => !config.sourceEnv[name]);
}

/** By default only what picking a source needs: this answer is read before a question, so every field costs tokens. */
function sourceInfo(config: Config, s: Source, details: boolean) {
  const missing = missingEnv(config, s);
  const on = selected(config, s);
  const optional = details ? optionalKeyNames(s) : [];
  return {
    id: s.id,
    ...(details ? { name: s.name, homepage: s.homepage } : {}),
    ...(details && s.licence ? { licence: s.licence } : {}),
    ...(details && s.licenceUrl ? { licenceUrl: s.licenceUrl } : {}),
    description: s.description,
    enabled: on && missing.length === 0,
    ...(on ? {} : { disabledBy: "SOURCES" }),
    ...(missing.length ? { missingEnv: missing } : {}),
    ...(optional.length ? { optionalEnv: optional.map((name) => ({ name, set: Boolean(config.sourceEnv[name]) })) } : {}),
    tools: s.tools.filter((t) => config.rawTools || !t.raw).map((t) => t.name),
  };
}

const cacheBlock = Effect.fn("app.cacheBlock")(function* () {
  const cache = yield* (yield* CacheStore).stats();
  return cache.map((c) => ({ source: c.source, entries: c.entries, expired: c.expired, maxMb: c.maxMb, mb: Math.round((c.bytes / 1048576) * 100) / 100 }));
});

/** The meta source, listing `data`. Exported so tests can list fake sources. */
export function makeMetaSource(data: readonly Source[]): Source {
  const sourcesTool = defineTool({
    name: "dutch_data_sources",
    title: "List Dutch data sources",
    description:
      "Which Dutch data sources this server has, whether each is enabled, and its tools. For questions " +
      "about this server itself; not needed before a source tool: call that directly. Not for government data " +
      "outside these sources: use overheid_route.",
    parameters: Schema.Struct({ details: optBool("Add licence, homepage, keys, cache.") }),
    readOnly: true,
    alwaysLoad: true,
    handler: Effect.fn("app.dutch_data_sources")(function* ({ details = false }) {
      const config = yield* AppConfig;
      return {
        server: { name: "dutch-data", version: VERSION, runtime: `${runtimeName()} ${runtimeVersion()}` },
        sources: data.map((s) => sourceInfo(config, s, details)),
        ...(details ? { cache: yield* cacheBlock() } : {}),
        disclaimer: DISCLAIMER,
      };
    }),
  });
  return {
    id: META_ID,
    name: "dutch-data",
    homepage: "https://github.com/j3lte/dutch-data",
    description: "Meta tools: which sources are available, boundary maps",
    defaultTtlSeconds: 0,
    tools: [sourcesTool, mapTool],
  };
}

export const metaSource: Source = makeMetaSource(DATA_SOURCES);

export const sources: readonly Source[] = [metaSource, ...DATA_SOURCES];

/** Fails with ConfigError when SOURCES names an unknown source (checked at startup). */
export function checkSourceSelection(config: Config, list: readonly Source[] = sources): Effect.Effect<void, ConfigError> {
  const ids = config.sources;
  if (!ids) return Effect.void;
  const known = list.filter((s) => s.id !== META_ID).map((s) => s.id);
  const unknown = ids.filter((id) => !known.includes(id));
  if (!unknown.length) return Effect.void;
  return Effect.fail(new ConfigError({ message: `SOURCES: unknown source ${unknown.join(", ")} (known: ${known.join(", ")})` }));
}

/** Sources selected by SOURCES whose required env vars are set. */
export function enabledSources(config: Config, list: readonly Source[] = sources): Source[] {
  return list.filter((s) => selected(config, s) && missingEnv(config, s).length === 0);
}

/** Every tool of the enabled sources (raw passthroughs only with RAW_TOOLS). Names are unique (tests check). */
export function enabledTools(config: Config, list: readonly Source[] = sources): ToolDef[] {
  return enabledSources(config, list).flatMap((s) => s.tools.filter((t) => config.rawTools || !t.raw));
}

/**
 * Tell the cache store each source's size cap and extra files. Call once at startup. CACHE_MAX_MB, when set, wins over
 * every source's own `cacheMaxMb` (the CLI, stdio and serve all start through here).
 */
export const registerLimits = Effect.fn("app.registerLimits")(function* (list: readonly Source[] = sources): Effect.fn.Return<void, never, CacheStore | AppConfig> {
  const store = yield* CacheStore;
  const config = yield* AppConfig;
  yield* Effect.forEach(list, (s) => store.setLimits(s.id, { maxMb: config.cacheMaxMb ?? s.cacheMaxMb ?? 50, ...(s.extraCacheFiles ? { extraFiles: s.extraCacheFiles } : {}) }), { discard: true });
});
