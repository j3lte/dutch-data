/** What the docs say about API keys, all of it from the declarations: `keys`, `requiresEnv`, `requiresOneOf`. */
import type { SourceEnvName } from "../../src/core/config.ts";
import { everyRequired, keyInfos, optionalKeyNames } from "../../src/core/keys.ts";
import type { Source, ToolDef } from "../../src/core/tool.ts";
import { codes, escapeCell, escapeText, fullStop, table } from "./markdown.ts";

export type KeyStatus = "no" | "optional" | "required" | "for some tools";

/** True when the tool cannot be called without any key. */
function needsKey(s: Source, t: ToolDef): boolean {
  return Boolean(s.requiresEnv?.length || t.requiresEnv?.length || t.requiresOneOf?.length);
}

export function keyStatus(s: Source): KeyStatus {
  if (s.requiresEnv?.length) return "required";
  const locked = s.tools.filter((t) => needsKey(s, t)).length;
  if (locked) return locked === s.tools.length ? "required" : "for some tools";
  return s.keys?.length ? "optional" : "no";
}

/** What does not work without the key `name`: tools and, for a key of the whole source, its CLI commands. */
function requiredBy(s: Source, name: SourceEnvName): string {
  const whole = s.requiresEnv?.includes(name) ?? false;
  const names: string[] = [];
  for (const t of s.tools) {
    if (whole || t.requiresEnv?.includes(name)) names.push(`\`${t.name}\``);
    else if (t.requiresOneOf?.includes(name)) names.push(`\`${t.name}\` (one of ${codes(t.requiresOneOf)})`);
  }
  if (whole) for (const command of s.commands?.keys() ?? []) names.push(`\`dutch-data ${s.id} ${command}\``);
  return names.join(", ") || "optional";
}

/** The API key table of the README: one row per key of every source. */
export function renderKeys(list: readonly Source[]): string {
  const rows = list.flatMap((s) => (s.keys ?? []).map((k) => [`\`${k.name}\``, escapeCell(k.unlocks), requiredBy(s, k.name), `<${k.request}>`]));
  return table(["Variable", "Unlocks", "Required by", "Request it"], rows);
}

/** The tools that are hidden while no key is set. */
function lockedTools(s: Source): string[] {
  return s.tools.filter((t) => needsKey(s, t)).map((t) => t.name);
}

/** The quote under the title of a page whose source needs a key; empty for any other. */
export function keyRemark(s: Source): string {
  const status = keyStatus(s);
  if (status === "no" || status === "optional") return "";
  const unlocks = keyInfos(s, everyRequired(s)).map((k) => `\`${k.name}\` unlocks ${escapeText(k.unlocks)}`);
  const some = status === "for some tools";
  const head = some ? `**API key required for some tools** (${codes(lockedTools(s))}).` : "**API key required.**";
  const without = some ? "Without a key these tools are hidden." : "Without a key its tools are hidden.";
  return `> ${head} ${fullStop(unlocks.join("; "))} ${without} See [API keys](#api-keys).`;
}

/** The tools that either of two keys opens: with one of them they answer only partly. */
function partlyText(s: Source): string {
  const names = s.tools.filter((t) => t.requiresOneOf?.length).map((t) => t.name);
  return names.length ? ` With only one of their keys, these work partly: ${codes(names)}.` : "";
}

const WITHOUT: Readonly<Record<Exclude<KeyStatus, "no">, (s: Source) => string>> = {
  optional: () => "A key is optional. Every tool works without it.",
  required: (s) => `A key is required. Without a key these tools are hidden: ${codes(lockedTools(s))}.${partlyText(s)}`,
  "for some tools": (s) => `A key is required for some tools. Without a key these tools are hidden: ${codes(lockedTools(s))}. The other tools work without one.${partlyText(s)}`,
};

/** The "API keys" section of a source page; empty for a source without keys. */
export function keySection(s: Source): string {
  const status = keyStatus(s);
  if (status === "no") return "";
  const optional = new Set(optionalKeyNames(s));
  const rows = (s.keys ?? []).map((k) => [`\`${k.name}\``, optional.has(k.name) ? "optional" : requiredBy(s, k.name), escapeCell(k.unlocks), `<${k.request}>`]);
  return [
    "## API keys",
    WITHOUT[status](s),
    table(["Variable", "Needed for", "Unlocks", "Request it"], rows),
    "[Where to set a key](../../README.md#where-to-set-a-key).",
  ].join("\n\n");
}
