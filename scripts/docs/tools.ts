/** One tool as a docs section: description, command line and parameters, from the same data as `--help`. */
import { commandLine, toolFlags, type ToolFlag } from "../../src/app/cli.ts";
import type { Source, ToolDef } from "../../src/core/tool.ts";
import { codes, escapeCell, fenced, firstSentence, paragraphs, table } from "./markdown.ts";

/** "1–100", "at least 1", "greater than 0, at most 100"; `unit` for the number of items of a list. */
function range(min: number | undefined, max: number | undefined, above: number | undefined, unit = ""): string {
  if (min !== undefined && max !== undefined) return `${min}–${max}${unit}`;
  const low = above === undefined ? min === undefined ? [] : [`at least ${min}${unit}`] : [`greater than ${above}`];
  return [...low, ...(max === undefined ? [] : [`at most ${max}${unit}`])].join(", ");
}

function baseType(f: ToolFlag): string {
  const values = f.values && codes(f.values);
  if (f.type === "array") return `list of ${values ?? f.items}`;
  if (values) return `one of ${values}`;
  return (f.alternatives ?? [f.type]).join(" or ");
}

function typeText(f: ToolFlag): string {
  // an integer without a bound of its own can still carry the largest one there is: that says nothing
  const max = f.max === Number.MAX_SAFE_INTEGER ? undefined : f.max;
  return [baseType(f), range(f.min, max, f.above), range(f.minItems, f.maxItems, undefined, " items")].filter(Boolean).join(", ");
}

function defaultText(f: ToolFlag): string {
  if (f.required) return "required";
  if (f.default === undefined) return "";
  return `\`${typeof f.default === "string" ? f.default : JSON.stringify(f.default)}\``;
}

function parameterTable(tool: ToolDef): string {
  const flags = toolFlags(tool);
  if (!flags.length) return "No parameters.";
  const rows = flags.map((f) => [`\`${f.name}\``, `\`${f.flag}\``, typeText(f), defaultText(f), f.description ?? ""].map(escapeCell));
  return table(["Parameter", "CLI flag", "Type", "Default", "Description"], rows);
}

/** `usage`: what the `text` block shows, for a tool whose command line is not `<source> <command>`. */
export function toolSection(tool: ToolDef, usage: string): string {
  return [
    `### \`${tool.name}\``,
    paragraphs(tool.description),
    ...(tool.raw ? ["A raw passthrough. Hidden with `RAW_TOOLS=false`."] : []),
    fenced("text", usage),
    parameterTable(tool),
  ].join("\n\n");
}

function toolTable(tools: readonly ToolDef[]): string {
  const rows = tools.map((t) => [`[\`${t.name}\`](#${t.name})`, escapeCell(t.title ?? firstSentence(t.description))]);
  return table(["Tool", "What it does"], rows);
}

/** `## Tools`: the table of them and a section each. */
export function toolsBlock(tools: readonly ToolDef[], usage: (tool: ToolDef) => string): string {
  return ["## Tools", toolTable(tools), ...tools.map((t) => toolSection(t, usage(t)))].join("\n\n");
}

export function sourceUsage(source: Source): (tool: ToolDef) => string {
  return (tool) => commandLine(source, tool);
}
