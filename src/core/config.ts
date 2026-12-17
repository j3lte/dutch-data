/**
 * AppConfig service: the typed env config as an Effect service. Parsing is the pure `loadConfig` from src/config.ts
 * (shared with the old tree until it is removed); its throw becomes a `ConfigError` here.
 */
import { Context, Effect, Layer } from "effect";
import { loadConfig, type Config, type OutputFormat } from "../config.ts";
import { ConfigError } from "./errors.ts";

export type { Config, OutputFormat };

export class AppConfig extends Context.Service<AppConfig, Config>()("dutch-data/AppConfig") {}

export function configLayer(config: Config): Layer.Layer<AppConfig> {
  return Layer.succeed(AppConfig, config);
}

/** Parse `env`; `o.outputFormat` (a --toon/--json flag) wins over OUTPUT_FORMAT. Invalid env fails with ConfigError. */
export function configFromEnv(
  env: Record<string, string | undefined>,
  o: { outputFormat?: OutputFormat } = {},
): Layer.Layer<AppConfig, ConfigError> {
  return Layer.effect(
    AppConfig,
    Effect.try({
      try: () => {
        const config = loadConfig(env);
        return o.outputFormat === undefined ? config : Object.freeze({ ...config, outputFormat: o.outputFormat });
      },
      catch: (e) => new ConfigError({ message: e instanceof Error ? e.message : String(e) }),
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
