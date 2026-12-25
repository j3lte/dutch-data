/** One tool as a docs section: description, command line and parameters, from the same data as `--help`. */
import { commandLine, toolFlags, type ToolFlag } from "../../src/app/cli.ts";
import type { Source, ToolDef } from "../../src/core/tool.ts";
import { codes, escapeCell, fenced, firstSentence, paragraphs, table } from "./markdown.ts";

/** "1–100", "at least 1", "greater than 0, at most 100". */
function range(min: number | undefined, max: number | undefined, above: number | undefined): string {
  if (min !== undefined && max !== undefined) return `${min}–${max}`;
  const low = above === undefined ? min === undefined ? [] : [`at least ${min}`] : [`greater than ${above}`];
  return [...low, ...(max === undefined ? [] : [`at most ${max}`])].join(", ");
}

/** The length of a list: "exactly 4 items", "at least 1 item", "1–50 items". */
function itemCount(min: number | undefined, max: number | undefined): string {
  if (min === undefined && max === undefined) return "";
  const count = min === max ? `exactly ${min}` : range(min, max, undefined);
  return `${count} ${(max ?? min) === 1 ? "item" : "items"}`;
}

function baseType(f: ToolFlag): string {
  const values = f.values && codes(f.values);
  if (f.type === "array") return `list of ${values ?? f.items}`;
  if (values) return `one of ${values}`;
  return (f.alternatives ?? [f.type]).join(" or ");
}

function typeText(f: ToolFlag): string {
  // an integer without a bound of its own can still carry the smallest and largest one there is: they say nothing
  const min = f.min === Number.MIN_SAFE_INTEGER ? undefined : f.min;
  const max = f.max === Number.MAX_SAFE_INTEGER ? undefined : f.max;
  return [baseType(f), range(min, max, f.above), itemCount(f.minItems, f.maxItems)].filter(Boolean).join(", ");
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

// the command line refuses `--flag true`: the word could also start a free-text argument
const SWITCH_OFF = "A boolean flag takes no value: `--<flag>` switches it on, `--no-<flag>` off.";
const LISTS = "Write a list with commas (`--<flag> a,b`) or repeat the flag.";

/** How to write the flag types of these tools that need explaining. */
function flagNotes(tools: readonly ToolDef[]): string[] {
  const types = new Set(tools.flatMap((t) => toolFlags(t).map((f) => f.type)));
  const notes = [...(types.has("boolean") ? [SWITCH_OFF] : []), ...(types.has("array") ? [LISTS] : [])];
  return notes.length ? [notes.join(" ")] : [];
}

/** `## Tools`: the table of them and a section each. */
export function toolsBlock(tools: readonly ToolDef[], usage: (tool: ToolDef) => string): string {
  return ["## Tools", toolTable(tools), ...flagNotes(tools), ...tools.map((t) => toolSection(t, usage(t)))].join("\n\n");
}

export function sourceUsage(source: Source): (tool: ToolDef) => string {
  return (tool) => commandLine(source, tool);
}
