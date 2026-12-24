// What the evals do with sources that need an API key.
import { sources } from "../../src/app/registry.ts";
import type { Config } from "../../src/core/config.ts";
import { everyRequired, requiredKeys, toolUsable } from "../../src/core/keys.ts";

/**
 * Env of a trigger or routing run. Such a run is stopped at its first tool call, which is denied, so no request is
 * made. Without a key the server would hide the keyed tools and their cases could never pass. Naming every required
 * key in KEYS_FROM_PROXY shows them. A key that is set stays set.
 */
export function withKeyedToolsShown(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const names = new Set([...(env.KEYS_FROM_PROXY?.split(",") ?? []), ...sources.flatMap((s) => everyRequired(s))]);
  names.delete("");
  return names.size === 0 ? env : { ...env, KEYS_FROM_PROXY: [...names].join(",") };
}

/** Why a task cannot run here: none of the tools it expects can be called with the keys there are. */
export function lockedReason(tools: readonly string[], config: Config): string | undefined {
  const named = sources.flatMap((s) => s.tools.filter((t) => tools.includes(t.name)).map((t) => ({ s, t })));
  if (named.length === 0 || named.some(({ s, t }) => toolUsable(config, s, t))) return undefined;
  const keys = new Set(named.flatMap(({ s, t }) => [...requiredKeys(s, t), ...(t.requiresOneOf ?? [])]));
  return `needs ${[...keys].join(" or ")} in the environment`;
}
