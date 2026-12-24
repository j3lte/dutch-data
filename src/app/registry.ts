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
import { howToSetKey, type KeyInfo, keyState, keyUsable } from "../core/keys.ts";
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

/** The keys without which `tool` (or, without it, anything of the source) cannot work. */
export function requiredKeys(source: Source, tool?: ToolDef): SourceEnvName[] {
  return [...new Set([...(source.requiresEnv ?? []), ...(tool?.requiresEnv ?? [])])];
}

/** True when one of the tool's `requiresOneOf` keys is there, or it has none. */
export function oneOfMet(config: Config, tool: ToolDef): boolean {
  return !tool.requiresOneOf || tool.requiresOneOf.some((name) => keyUsable(config, name));
}

/** True when the tool can be called: every `requiresEnv` key is there, and one of `requiresOneOf`. */
export function toolUsable(config: Config, source: Source, tool: ToolDef): boolean {
  return requiredKeys(source, tool).every((name) => keyUsable(config, name)) && oneOfMet(config, tool);
}

/** The `keys` entry of each name. Throws for a name without one: a bug that a registry test catches. */
export function keyInfos(source: Source, names: readonly SourceEnvName[]): KeyInfo[] {
  return names.map((name) => {
    const info = source.keys?.find((k) => k.name === name);
    if (!info) throw new Error(`source ${source.id} requires ${name} but has no keys entry for it`);
    return info;
  });
}

/** The source's tools as RAW_TOOLS shows them, key or not. */
function shownTools(config: Config, s: Source): ToolDef[] {
  return s.tools.filter((t) => config.rawTools || !t.raw);
}

/** A source is of use when one of its tools is; one without tools to show (CLI commands only), when its own keys are there. */
function sourceUsable(config: Config, s: Source): boolean {
  const shown = shownTools(config, s);
  return shown.length ? shown.some((t) => toolUsable(config, s, t)) : requiredKeys(s).every((name) => keyUsable(config, name));
}

/** Every name the source or one of its tools requires, alone or as one of several. */
function everyRequired(s: Source): SourceEnvName[] {
  return [...new Set([...requiredKeys(s), ...s.tools.flatMap((t) => [...(t.requiresEnv ?? []), ...(t.requiresOneOf ?? [])])])];
}

/** The shown tools that a missing key `name` hides (`tools`) and those that work but do less without it (`partly`). */
function toolsWithout(config: Config, s: Source, name: SourceEnvName): { tools: string[]; partly: string[] } {
  const tools: string[] = [];
  const partly: string[] = [];
  for (const t of shownTools(config, s)) {
    const oneOf = t.requiresOneOf?.includes(name) ?? false;
    if (requiredKeys(s, t).includes(name) || (oneOf && !oneOfMet(config, t))) tools.push(t.name);
    else if (oneOf && toolUsable(config, s, t)) partly.push(t.name);
  }
  return { tools, partly };
}

export interface KeyNotSet {
  name: SourceEnvName;
  unlocks: string;
  request: string;
  /** Hidden tools that this key would unlock, or help to. */
  tools?: string[];
  /** Tools that work but do less without this key. */
  partly?: string[];
}

/**
 * The required keys that are not there, with what each one means for the tools. A key that only hidden raw tools need
 * is left out; a source with commands only has no tools to name.
 */
export function keysNotSet(config: Config, s: Source): KeyNotSet[] {
  const missing = everyRequired(s).filter((name) => !keyUsable(config, name));
  return keyInfos(s, missing).flatMap(({ name, unlocks, request }) => {
    const { tools, partly } = toolsWithout(config, s, name);
    if (s.tools.length && !tools.length && !partly.length) return [];
    return [{ name, unlocks, request, ...(tools.length ? { tools } : {}), ...(partly.length ? { partly } : {}) }];
  });
}

/** `details`: every key of the source with its state, never its value. */
function keyList(config: Config, s: Source) {
  const required = everyRequired(s);
  return (s.keys ?? []).map(({ name, unlocks, request }) => ({ name, state: keyState(config, name), required: required.includes(name), unlocks, request }));
}

/** By default only what picking a source needs: this answer is read before a question, so every field costs tokens. */
function sourceInfo(config: Config, s: Source, details: boolean) {
  const notSet = keysNotSet(config, s);
  const on = selected(config, s);
  return {
    id: s.id,
    ...(details ? { name: s.name, homepage: s.homepage } : {}),
    ...(details && s.licence ? { licence: s.licence } : {}),
    ...(details && s.licenceUrl ? { licenceUrl: s.licenceUrl } : {}),
    description: s.description,
    enabled: on && sourceUsable(config, s),
    ...(on ? {} : { disabledBy: "SOURCES" }),
    ...(notSet.length ? { keysNotSet: notSet } : {}),
    ...(details && s.keys?.length ? { keys: keyList(config, s) } : {}),
    tools: shownTools(config, s)
      .filter((t) => toolUsable(config, s, t))
      .map((t) => t.name),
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
      const listed = data.map((s) => sourceInfo(config, s, details));
      return {
        server: { name: "dutch-data", version: VERSION, runtime: `${runtimeName()} ${runtimeVersion()}` },
        sources: listed,
        // once for the whole answer, and only when a key is missing
        ...(listed.some((s) => "keysNotSet" in s) ? { howToSetKey: howToSetKey(config) } : {}),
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

/** Sources selected by SOURCES that have something to use with the keys there are. */
export function enabledSources(config: Config, list: readonly Source[] = sources): Source[] {
  return list.filter((s) => selected(config, s) && sourceUsable(config, s));
}

/**
 * Every usable tool of the enabled sources (raw passthroughs only with RAW_TOOLS; none whose key is missing). Names are
 * unique (tests check).
 */
export function enabledTools(config: Config, list: readonly Source[] = sources): ToolDef[] {
  return enabledSources(config, list).flatMap((s) => shownTools(config, s).filter((t) => toolUsable(config, s, t)));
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
