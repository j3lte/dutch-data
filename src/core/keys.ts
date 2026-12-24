/**
 * API keys: what a source says about each of its keys, and the only place that turns a key into a header or a sentence.
 * A value goes into the request's header and `secret` (which `Upstream` keeps out of errors and bodies), never anywhere
 * else.
 */
import { Effect } from "effect";
import { AppConfig, type Config, type SourceEnvName } from "./config.ts";
import { ToolInputError, UpstreamError } from "./errors.ts";
import type { RequestSpec } from "./http/upstream.ts";
import type { Source, ToolDef } from "./tool.ts";

export interface KeyInfo {
  /** The variable, one of SOURCE_ENV. */
  readonly name: SourceEnvName;
  /** The header the API reads it from, bare value (e.g. "x-api-key"). */
  readonly header: string;
  /** The exact hosts it may be sent to. Never another one. */
  readonly hosts: readonly string[];
  /** What it unlocks, a phrase that fits after "It unlocks " (no final full stop). */
  readonly unlocks: string;
  /** The page where a user requests it. */
  readonly request: string;
}

/** "proxy": KEYS_FROM_PROXY says something between this process and the API adds it. */
export type KeyState = "set" | "proxy" | "not set";

export function keyState(config: Config, name: SourceEnvName): KeyState {
  if (config.sourceEnv[name]) return "set";
  return config.keysFromProxy.includes(name) ? "proxy" : "not set";
}

export function keyUsable(config: Config, name: SourceEnvName): boolean {
  return keyState(config, name) !== "not set";
}

/** The source's keys that no tool needs: they raise a limit or add something. */
export function optionalKeyNames(source: Source): SourceEnvName[] {
  const required = new Set([...(source.requiresEnv ?? []), ...source.tools.flatMap((t) => [...(t.requiresEnv ?? []), ...(t.requiresOneOf ?? [])])]);
  return (source.keys ?? []).map((k) => k.name).filter((name) => !required.has(name));
}

/** What the functions below need of a source: an overheid registry entry hands in the source that covers it. */
export type KeyedSource = Pick<Source, "requiresEnv" | "keys" | "tools">;

/** The keys without which `tool` (or, without it, anything of the source) cannot work. */
export function requiredKeys(source: KeyedSource, tool?: ToolDef): SourceEnvName[] {
  return [...new Set([...(source.requiresEnv ?? []), ...(tool?.requiresEnv ?? [])])];
}

/** Every name the source or one of its tools requires, alone or as one of several. */
export function everyRequired(source: KeyedSource): SourceEnvName[] {
  return [...new Set([...requiredKeys(source), ...source.tools.flatMap((t) => [...(t.requiresEnv ?? []), ...(t.requiresOneOf ?? [])])])];
}

/** The `requiredKeys` that are not there. */
export function missingKeys(config: Config, source: KeyedSource, tool?: ToolDef): SourceEnvName[] {
  return requiredKeys(source, tool).filter((name) => !keyUsable(config, name));
}

/** The `requiresOneOf` keys a tool lacks: all of them when it has none to work with, else those it does more with. */
export function missingOneOf(config: Config, tool?: ToolDef): SourceEnvName[] {
  return (tool?.requiresOneOf ?? []).filter((name) => !keyUsable(config, name));
}

/** True when one of the tool's `requiresOneOf` keys is there, or it has none. */
export function oneOfMet(config: Config, tool: ToolDef): boolean {
  return !tool.requiresOneOf || tool.requiresOneOf.some((name) => keyUsable(config, name));
}

/** True when the tool can be called: every `requiresEnv` key is there, and one of `requiresOneOf`. */
export function toolUsable(config: Config, source: KeyedSource, tool: ToolDef): boolean {
  return requiredKeys(source, tool).every((name) => keyUsable(config, name)) && oneOfMet(config, tool);
}

/** The source's tools as RAW_TOOLS shows them, key or not. */
export function shownTools(config: Config, source: KeyedSource): ToolDef[] {
  return source.tools.filter((t) => config.rawTools || !t.raw);
}

/** The shown tools that can be called with the keys there are. */
export function usableTools(config: Config, source: KeyedSource): ToolDef[] {
  return shownTools(config, source).filter((t) => toolUsable(config, source, t));
}

/**
 * A source is of use when one of its tools is; one without tools to show (CLI commands only), when its own keys are
 * there. This is `enabled` in `dutch_data_sources`, which is about tools: the CLI commands of a source whose tools are
 * all locked still run.
 */
export function sourceUsable(config: Config, source: KeyedSource): boolean {
  if (shownTools(config, source).length) return usableTools(config, source).length > 0;
  return requiredKeys(source).every((name) => keyUsable(config, name));
}

/** The `keys` entry of each name. Throws for a name without one: a bug that a registry test catches. */
export function keyInfos(source: Pick<Source, "keys"> & Partial<Pick<Source, "id">>, names: readonly SourceEnvName[]): KeyInfo[] {
  return names.map((name) => {
    const info = source.keys?.find((k) => k.name === name);
    if (!info) throw new Error(`source ${source.id ?? "(registry)"} requires ${name} but has no keys entry for it`);
    return info;
  });
}

const NOT_IN_CHAT = "a key does not belong in this chat.";
const PROXY_HINT = "If a proxy adds the key to the requests, name the variable in KEYS_FROM_PROXY.";

function whereToSet(config: Config): string {
  return config.processMode === "server"
    ? `Set a key in the settings of the dutch-data plugin, or in the env block of this server in the MCP client's configuration, then restart the client; ${NOT_IN_CHAT}`
    : "Set a key in the environment, or put NAME=value in a file and pass --env-file <file>.";
}

/** One sentence on where a key is set, for whoever reads the message. */
export function howToSetKey(config: Config): string {
  if (config.hosted) return `Only the owner of this server can set a key, in the server's environment; ${NOT_IN_CHAT}`;
  return `${whereToSet(config)} ${PROXY_HINT}`;
}

function missing(key: KeyInfo, status = ""): string {
  return `${key.name} is not set here${status}. It unlocks ${key.unlocks}. Request it at ${key.request}.`;
}

/** How several missing keys relate: all are needed, any one is enough, or (a whole source) it differs per tool. */
export type KeyNeed = "all" | "one" | "per tool";

const NEED_TEXT: Readonly<Record<KeyNeed, string>> = { all: "", one: ", one of these is enough", "per tool": ", but not every tool needs all of these" };

/** The refusal of a call (`what`) that cannot be made without `keys`. */
export function keyNeeded(config: Config, keys: readonly KeyInfo[], what: string, need: KeyNeed = "all"): ToolInputError {
  const which = keys.length > 1 ? NEED_TEXT[need] : "";
  return new ToolInputError({ message: `${what} needs an API key${which}: ${keys.map((k) => missing(k)).join(" ")}`, hint: howToSetKey(config) });
}

/** Why a part that needs `key` is left out, and how to set it; empty when the key is there. */
export function keyGapReason(config: Config, key: KeyInfo): string {
  return keyState(config, key.name) === "not set" ? `${missing(key)} ${howToSetKey(config)}` : "";
}

/** The note in a partial answer on the `part` left out for want of `key`. Why and how to set it only for a key that is not set. */
export function keyGap(config: Config, key: KeyInfo, part: string): string {
  const reason = keyGapReason(config, key);
  return reason ? `Not checked: ${part}. ${reason}` : `Not checked: ${part}.`;
}

/**
 * What a refusal says per state of the key. On a hosted server the reader cannot act: say first who can. A key that was
 * sent, by us or by a proxy, gets whereToSet: the KEYS_FROM_PROXY advice of howToSetKey is of no use then.
 */
const REFUSED: Readonly<Record<KeyState, (config: Config, key: KeyInfo, status: number) => string>> = {
  set: (config, key, status) => {
    const head = `the API refused the key in ${key.name} (HTTP ${status})`;
    if (config.hosted) return `${head}. Only the owner of this server can replace it (request page: ${key.request}).`;
    return `${head}: check it, or request a new one at ${key.request}. ${whereToSet(config)}`;
  },
  proxy: (config, key, status) => {
    const head = `the API answered HTTP ${status}: no valid key arrived. KEYS_FROM_PROXY says a proxy adds ${key.name}; this program cannot see whether it did or whether the API refused the key.`;
    if (config.hosted) return `${head} Only the owner of this server can check it (request page: ${key.request}).`;
    return `${head} Key request: ${key.request}. Check the proxy, or set the key here. ${whereToSet(config)}`;
  },
  "not set": (config, key, status) => `${missing(key, ` (HTTP ${status})`)} ${howToSetKey(config)}`,
};

/**
 * A source's error for an answer that means "no valid key": `refused`, so never retried, counted or served stale.
 * `note` is a last sentence of the source's own. `Upstream` drops the key header on a redirect to another origin, also
 * between two hosts of the same key, so a 401 after such a redirect can mean "not sent".
 */
export function keyRefused(config: Config, key: KeyInfo, spec: Pick<RequestSpec, "source" | "url">, status: number, note?: string): UpstreamError {
  const text = REFUSED[keyState(config, key.name)](config, key, status);
  const message = note === undefined ? text : `${text.replace(/\.?$/, ".")} ${note}`;
  return new UpstreamError({ source: spec.source, status, message, url: spec.url, reason: "refused" });
}

/** A key never leaves for a host its source did not name, nor unencrypted: such a URL is a bug here, whatever the state. */
function checkTarget(url: string, key: KeyInfo): Effect.Effect<void> {
  // the URL itself stays out of the message
  const target = URL.canParse(url) ? new URL(url) : undefined;
  if (target?.protocol === "https:" && key.hosts.includes(target.host)) return Effect.void;
  const where = target ? `${target.protocol}//${target.host}` : "an invalid URL";
  return Effect.die(new Error(`${key.name} may only be sent over https to ${key.hosts.join(", ")}, not to ${where}`));
}

function keyed<S extends RequestSpec>(spec: S, key: KeyInfo, value: string): S {
  return { ...spec, headers: { ...spec.headers, [key.header]: value }, secret: value };
}

/** `spec` with the key; as it is when a proxy adds it; fails when there is no key. */
export const withKey = Effect.fn("core.withKey")(function* <S extends RequestSpec>(spec: S, key: KeyInfo): Effect.fn.Return<S, ToolInputError, AppConfig> {
  yield* checkTarget(spec.url, key);
  const config = yield* AppConfig;
  const value = config.sourceEnv[key.name];
  if (value) return keyed(spec, key, value);
  if (keyUsable(config, key.name)) return spec;
  return yield* Effect.fail(keyNeeded(config, [key], `This ${spec.source} request`));
});

/** `spec` with the key when it is set, else as it is. */
export const withOptionalKey = Effect.fn("core.withOptionalKey")(function* <S extends RequestSpec>(spec: S, key: KeyInfo): Effect.fn.Return<S, never, AppConfig> {
  yield* checkTarget(spec.url, key);
  const value = (yield* AppConfig).sourceEnv[key.name];
  return value ? keyed(spec, key, value) : spec;
});
