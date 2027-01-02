/**
 * Environment parsing: the single source of truth for every env var the app reads, and the AppConfig service that
 * carries it. Parsed once into a frozen, typed object. Invalid values fail fast with a ConfigError that names the
 * variable. Empty strings count as unset (plugin configs expand missing vars to "").
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { Context, Effect, Layer } from "effect";
import { ConfigError } from "./errors.ts";
import { isLogLevel, type LogLevel } from "./log.ts";

/**
 * API keys/tokens a source may use. Add new ones here, in .claude-plugin/plugin.json (userConfig), .mcp.json,
 * deploy/.env.example and the README. Each is read from DUTCH_DATA_<NAME>, then <NAME>.
 * A key belongs to the source whose own tools use it, never to a raw passthrough for another host. RDW_APP_TOKEN is an
 * optional Socrata app token (a higher request limit) for the rdw tools. Each source describes its keys (header, hosts)
 * with `KeyInfo` (keys.ts).
 */
export const SOURCE_ENV = ["RDW_APP_TOKEN", "DSO_API_KEY", "DSO_PLANNEN_API_KEY", "KADASTER_BAG_API_KEY"] as const satisfies readonly string[];
export type SourceEnvName = (typeof SOURCE_ENV)[number];

/** The two variables a key is read from, the one that wins first. */
export function keyForms(name: string): readonly [string, string] {
  return [`DUTCH_DATA_${name}`, name];
}

/**
 * `env` for a child process: no API key, in either form, no AUTH_TOKEN and no MCP_PATH (a long random one is a secret
 * too). A child needs none of them.
 */
export function withoutSecrets(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const secret = new Set(["AUTH_TOKEN", "MCP_PATH", ...SOURCE_ENV.flatMap(keyForms)]);
  return Object.fromEntries(Object.entries(env).filter(([name]) => !secret.has(name)));
}

export interface Config {
  host: string;
  port: number;
  mcpPath: string;
  /**
   * AUTH_TOKEN as set (trimmed; empty = unset), placeholders included: only `serve` uses it, and checks it at startup
   * (checkServeConfig). stdio and CLI runs ignore it.
   */
  authToken: string | undefined;
  /** Normalised origins (scheme://host[:port]); ["*"] allows any. Empty: only requests without Origin. */
  allowedOrigins: readonly string[];
  rateLimitPerMin: number;
  trustProxy: boolean;
  /**
   * With trustProxy: how many proxies you run in front of the server. The client key is the Nth X-Forwarded-For
   * entry from the right (each proxy appends the address it saw; entries further left are client-controlled).
   */
  trustedProxyHops: number;
  cacheDir: string;
  cacheDisabled: boolean;
  /** CACHE_MAX_MB: the response-cache budget of every source, over each source's own `cacheMaxMb`; undefined = unset. */
  cacheMaxMb: number | undefined;
  logLevel: LogLevel;
  /** LOG_LEVEL was set explicitly (CLI runs stay quiet otherwise). */
  logLevelSet: boolean;
  /** Register the raw passthrough tools (`<source>_raw` & co). */
  rawTools: boolean;
  /** Source ids to load (SOURCES=cbs,tk); undefined = all. Fewer sources = a smaller tool list in every prompt. */
  sources: readonly string[] | undefined;
  /** Text encoding of MCP tool results: TOON (default, fewer tokens) or JSON. */
  outputFormat: OutputFormat;
  sourceEnv: Readonly<Partial<Record<SourceEnvName, string>>>;
  /** KEYS_FROM_PROXY: keys a proxy adds to the requests after they leave this process, so it never sees them. */
  keysFromProxy: readonly SourceEnvName[];
  /**
   * Not an env var: the CLI sets it for `serve`. The person who reads a message there is not the one who can set the
   * server's environment.
   */
  hosted: boolean;
  /**
   * Not an env var: the CLI sets it from the command. "server" (`mcp`, `serve`) keeps running, so long work can run
   * in the background there; "cli" (one-shot commands, the default) exits after its answer.
   */
  processMode: ProcessMode;
  /**
   * Not an env var: the CLI's --full, for one call. Raw tools then return their whole reply instead of refusing or
   * cutting it at their cap; meant for writing to a file, never set by the MCP servers.
   */
  fullOutput: boolean;
  /** WETTEN_INDEX: build the local wetten search index automatically (default on; off|false|0 disables it). */
  wettenIndex: boolean;
  /** PUBLIC_URL as set, not validated: only `serve` uses it (download links) and checks it (checkServeConfig). */
  publicUrl: string | undefined;
}

export type OutputFormat = "toon" | "json";
export type ProcessMode = "cli" | "server";

type Env = Record<string, string | undefined>;

/** A value a launcher failed to expand (e.g. "${user_config.x}") counts as unset. */
const PLACEHOLDER = /^\$\{[^}]*\}$/;

/** Empty, whitespace, or a placeholder a launcher left unexpanded: the variable counts as not set. */
export function isUnset(value: string | undefined): boolean {
  const v = value?.trim();
  return !v || PLACEHOLDER.test(v);
}

function str(env: Env, name: string): string | undefined {
  return isUnset(env[name]) ? undefined : env[name]?.trim();
}

function int(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = str(env, name);
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) throw new ConfigError({ message: `${name} must be an integer, got "${raw}"` });
  const n = Number(raw);
  if (n < min || n > max) throw new ConfigError({ message: `${name} must be between ${min} and ${max}, got ${n}` });
  return n;
}

/** A positive whole number of megabytes (no 0, sign, decimals or units), or undefined when unset. */
function positiveMb(env: Env, name: string): number | undefined {
  const raw = str(env, name);
  if (raw === undefined) return undefined;
  const n = /^\d+$/.test(raw) ? Number(raw) : 0;
  if (!Number.isSafeInteger(n) || n < 1) throw new ConfigError({ message: `${name} must be a positive whole number of megabytes, got "${raw}"` });
  return n;
}

const TRUE = new Set(["1", "true", "yes", "on"]);
const FALSE = new Set(["0", "false", "no", "off"]);

function bool(env: Env, name: string, fallback: boolean): boolean {
  const raw = str(env, name)?.toLowerCase();
  if (raw === undefined) return fallback;
  if (TRUE.has(raw)) return true;
  if (FALSE.has(raw)) return false;
  throw new ConfigError({ message: `${name} must be true or false, got "${raw}"` });
}

function origins(env: Env): string[] {
  const raw = str(env, "ALLOWED_ORIGINS");
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const o = part.trim();
    if (!o) continue;
    if (o === "*") return ["*"];
    let url: URL;
    try {
      url = new URL(o);
    } catch {
      throw new ConfigError({ message: `ALLOWED_ORIGINS: "${o}" is not a valid origin (expected e.g. https://claude.ai)` });
    }
    out.push(url.origin);
  }
  return out;
}

function sourceList(env: Env): readonly string[] | undefined {
  const raw = str(env, "SOURCES")?.toLowerCase();
  if (!raw || raw === "all" || raw === "*") return undefined;
  const ids = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return ids.length ? Object.freeze(ids) : undefined;
}

function cacheDir(env: Env): string {
  return (
    str(env, "CACHE_DIR") ??
    str(env, "DUTCH_DATA_CACHE_DIR") ??
    join(str(env, "XDG_CACHE_HOME") ?? join(homedir(), ".cache"), "dutch-data")
  );
}

/** Printable ASCII without the space: what an API key can consist of and still travel in a header. */
const HEADER_SAFE = /^[\x21-\x7e]+$/;

/** The set values of `names`, each read from DUTCH_DATA_<NAME>, then <NAME>. Exported for tests. */
export function readSourceEnv<N extends string>(env: Env, names: readonly N[]): Partial<Record<N, string>> {
  const out: Partial<Record<N, string>> = {};
  for (const name of names) {
    // DUTCH_DATA_<NAME> is what the Claude Code plugin passes (from its userConfig), so it does not shadow a key
    // already exported in the shell; it wins when set
    const read = keyForms(name).find((form) => str(env, form) !== undefined);
    if (read === undefined) continue;
    const v = str(env, read) as string;
    // fetch puts an invalid header value in its error text, so such a key is refused here, without showing it
    if (!HEADER_SAFE.test(v)) throw new ConfigError({ message: `${read}: the value has a space, line break or other character that an API key cannot have` });
    out[name] = v;
  }
  return out;
}

/** KEYS_FROM_PROXY as names out of `names`. Exported for tests. */
export function readKeysFromProxy<N extends string>(env: Env, names: readonly N[]): readonly N[] {
  const byName = new Map(names.map((n) => [n.toUpperCase(), n]));
  const out = new Set<N>();
  const entries = (str(env, "KEYS_FROM_PROXY") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const [i, entry] of entries.entries()) {
    const name = byName.get(entry.toUpperCase().replace(/^DUTCH_DATA_/, ""));
    // the entry is not repeated: someone may have pasted the key itself here
    if (name === undefined) throw new ConfigError({ message: `KEYS_FROM_PROXY: entry ${i + 1} is not a known name (known: ${names.join(", ")})` });
    out.add(name);
  }
  return Object.freeze([...out]);
}

/** Shortest AUTH_TOKEN serve accepts: the failed-auth throttle is per client, so guessing must be hopeless anyway. */
export const MIN_AUTH_TOKEN_LENGTH = 16;

/**
 * AUTH_TOKEN is the exception to "a placeholder counts as unset": it is kept as is, and checkServeConfig refuses it,
 * because silently running without auth when a launcher failed to expand ${AUTH_TOKEN} would expose the server.
 */
function authToken(env: Env): string | undefined {
  return env.AUTH_TOKEN?.trim() || undefined;
}

/** Where `http:` may stand in PUBLIC_URL: `URL` normalises every IPv4 loopback spelling to 127.x.y.z. */
const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;

/** PUBLIC_URL as the base of a download link: path prefix kept, no trailing slash. Messages never echo the value. */
export function publicBase(raw: string): string {
  if (!URL.canParse(raw)) throw new ConfigError({ message: "PUBLIC_URL is not a valid absolute URL (expected e.g. https://mcp.example.org)" });
  const url = new URL(raw);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.test(url.hostname)))
    throw new ConfigError({ message: "PUBLIC_URL must be https (http only for localhost)" });
  // `href` keeps an empty "?" or "#", which `search` and `hash` do not report
  if (url.username || url.password || /[?#]/.test(url.href))
    throw new ConfigError({ message: "PUBLIC_URL cannot carry credentials, a query or a fragment" });
  return url.origin + url.pathname.replace(/(?<!\/)\/+$/, "");
}

/** Whether `base` (a `publicBase`) ends in the whole segments of `mcpPath`, encoded as a URL has them. */
function endsInPath(base: string, mcpPath: string): boolean {
  const path = new URL(`http://localhost${mcpPath}`).pathname.replace(/(?<!\/)\/+$/, "");
  return path !== "" && path !== "/" && new URL(base).pathname.replace(/(?<!\/)\/+$/, "").endsWith(path);
}

/**
 * The download route is under /download, so MCP cannot be. Links start with PUBLIC_URL: one that ends in MCP_PATH
 * would not work, and would show a secret path to whoever gets a link.
 */
function checkDownloads(publicUrl: string, mcpPath: string): void {
  if (endsInPath(publicBase(publicUrl), mcpPath))
    throw new ConfigError({ message: "PUBLIC_URL is the address in front of MCP_PATH: leave MCP_PATH out of it" });
  if (mcpPath === "/download" || mcpPath.startsWith("/download/")) throw new ConfigError({ message: "MCP_PATH cannot be under /download while PUBLIC_URL is set" });
}

/**
 * Checks for `serve` only, run at its startup: stdio and CLI runs never use AUTH_TOKEN, so an unexpanded plugin
 * placeholder must not stop them. Never puts the token itself in a message. PUBLIC_URL is checked here for the same
 * reason: `loadConfig` never throws on it, as another program's PUBLIC_URL must not stop the CLI.
 */
export function checkServeConfig(config: Config): void {
  if (config.publicUrl !== undefined) checkDownloads(config.publicUrl, config.mcpPath);
  const token = config.authToken;
  if (token === undefined) return;
  if (PLACEHOLDER.test(token))
    throw new ConfigError({ message: `AUTH_TOKEN is an unexpanded placeholder ("${token}"): set a real token, or unset it to run without auth` });
  if (token.length < MIN_AUTH_TOKEN_LENGTH)
    throw new ConfigError({
      message: `AUTH_TOKEN is too short: use at least ${MIN_AUTH_TOKEN_LENGTH} characters, e.g. a random one from \`openssl rand -hex 32\``,
    });
}

export function loadConfig(env: Env = process.env): Config {
  const mcpPath = str(env, "MCP_PATH") ?? "/mcp";
  if (!mcpPath.startsWith("/")) throw new ConfigError({ message: `MCP_PATH must start with "/", got "${mcpPath}"` });
  if (mcpPath === "/healthz") throw new ConfigError({ message: "MCP_PATH cannot be /healthz" });

  const rawLogLevel = str(env, "LOG_LEVEL");
  const logLevel = (rawLogLevel ?? "info").toLowerCase();
  if (!isLogLevel(logLevel)) throw new ConfigError({ message: `LOG_LEVEL must be error, warn, info or debug, got "${logLevel}"` });

  const outputFormat = (str(env, "OUTPUT_FORMAT") ?? "toon").toLowerCase();
  if (outputFormat !== "toon" && outputFormat !== "json")
    throw new ConfigError({ message: `OUTPUT_FORMAT must be toon or json, got "${outputFormat}"` });

  return Object.freeze({
    host: str(env, "HOST") ?? "127.0.0.1",
    port: int(env, "PORT", 3000, 0, 65535),
    mcpPath,
    authToken: authToken(env),
    allowedOrigins: Object.freeze(origins(env)),
    rateLimitPerMin: int(env, "RATE_LIMIT_PER_MIN", 60, 0, 1_000_000),
    trustProxy: bool(env, "TRUST_PROXY", false),
    trustedProxyHops: int(env, "TRUSTED_PROXY_HOPS", 1, 1, 10),
    cacheDir: cacheDir(env),
    cacheDisabled: bool(env, "CACHE_DISABLED", false),
    cacheMaxMb: positiveMb(env, "CACHE_MAX_MB"),
    rawTools: bool(env, "RAW_TOOLS", true),
    sources: sourceList(env),
    logLevel,
    logLevelSet: rawLogLevel !== undefined,
    outputFormat,
    sourceEnv: Object.freeze(readSourceEnv(env, SOURCE_ENV)),
    keysFromProxy: readKeysFromProxy(env, SOURCE_ENV),
    hosted: false,
    processMode: "cli",
    fullOutput: false,
    wettenIndex: bool(env, "WETTEN_INDEX", true),
    publicUrl: str(env, "PUBLIC_URL"),
  });
}

export class AppConfig extends Context.Service<AppConfig, Config>()("dutch-data/AppConfig") {}

export function configLayer(config: Config): Layer.Layer<AppConfig> {
  return Layer.succeed(AppConfig, config);
}

/** Overrides from the command line, applied over the parsed env. */
export interface ConfigOverrides {
  /** A --toon/--json flag: wins over OUTPUT_FORMAT. */
  outputFormat?: OutputFormat;
  processMode?: ProcessMode;
  /** `serve`: see `Config.hosted`. */
  hosted?: boolean;
  /** --full on a tool command. */
  fullOutput?: boolean;
}

/** Parse `env`, then apply `o`. Invalid env fails with ConfigError. */
export function configFromEnv(env: Record<string, string | undefined>, o: ConfigOverrides = {}): Layer.Layer<AppConfig, ConfigError> {
  return Layer.effect(
    AppConfig,
    Effect.try({
      try: () => {
        const config = loadConfig(env);
        const overrides = Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
        return Object.keys(overrides).length === 0 ? config : Object.freeze({ ...config, ...overrides });
      },
      catch: (e) => (e instanceof ConfigError ? e : new ConfigError({ message: e instanceof Error ? e.message : String(e) })),
    }),
  );
}

/** Pull `--toon` / `--json` out of `args`. Other arguments stay in `rest` (the caller rejects leftovers). */
export function parseFormatFlags(args: readonly string[]): { format?: OutputFormat; rest: string[] } | { error: string } {
  let format: OutputFormat | undefined;
  const rest: string[] = [];
  for (const arg of args) {
    if (arg !== "--toon" && arg !== "--json") {
      rest.push(arg);
      continue;
    }
    const flag = arg === "--toon" ? "toon" : "json";
    if (format !== undefined && format !== flag) return { error: "use either --toon or --json, not both" };
    format = flag;
  }
  return { format, rest };
}
