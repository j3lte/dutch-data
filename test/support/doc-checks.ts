// Checks of what the docs promise: that a command line in them parses, and that a link leads somewhere. Offline: a tool
// call runs through the real argv parser and the real runner, with a handler that does nothing.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Effect } from "effect";
import { findTool, parseToolArgs, splitFlag, toolFlags } from "../../src/app/cli.ts";
import { mapTool } from "../../src/app/map/tool.ts";
import { metaSource, sources } from "../../src/app/registry.ts";
import { runTool, type ToolOutcome } from "../../src/core/runner.ts";
import type { Source, ToolDef } from "../../src/core/tool.ts";
import { githubSlug } from "../../scripts/docs/markdown.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");

// ---------- command lines ----------

const PREFIXES = [["dutch-data"], ["bunx", "--bun", "@j3lte/dutch-data"], ["npx", "-y", "@j3lte/dutch-data"]];

const WORD = /(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^\s"'\\])+/g;
const QUOTED = /"((?:\\.|[^"\\])*)"|'([^']*)'|\\(.)/g;
/** Where the command ends: a comment, a redirect or the next command. */
const END = /^(?:#|>|2>|\||&&|;)/;

/** The words of one command line as a shell passes them on. */
function shellWords(line: string): { word: string; bare: boolean }[] {
  const out: { word: string; bare: boolean }[] = [];
  for (const [raw] of line.matchAll(WORD)) {
    if (END.test(raw)) break;
    const word = raw.replace(QUOTED, (_, double: string | undefined, single: string | undefined, escaped: string | undefined) => double?.replace(/\\(["\\$`])/g, "$1") ?? single ?? escaped ?? "");
    out.push({ word, bare: word === raw });
  }
  return out;
}

/** The lines of every `sh` block, continuation lines joined, without blank lines and comments. */
function shBlocks(markdown: string): string[][] {
  const blocks = [...markdown.matchAll(/^[ \t]*```sh\n([\s\S]*?)^[ \t]*```/gm)].map((m) => m[1] as string);
  return blocks.map((b) => b.replace(/[ \t]*\\\n\s*/g, " ").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")));
}

/** The dutch-data command lines of every `sh` block. */
export function examples(markdown: string): string[] {
  return shBlocks(markdown).flat().filter((l) => PREFIXES.some((p) => l.startsWith(`${p.join(" ")} `)));
}

/** What a source page may not have in an `sh` block: anything but one plain `dutch-data …` command. */
export function blockProblems(markdown: string): string[] {
  return shBlocks(markdown).flatMap((lines) => {
    if (lines.length !== 1) return [`an sh block has ${lines.length} commands, not 1: ${lines.join("; ")}`];
    const line = lines[0] as string;
    if (!line.startsWith("dutch-data ")) return [`${line}: does not start with "dutch-data "`];
    return line.replace(QUOTED, "").includes("|") ? [`${line}: has a pipe`] : [];
  });
}

const OUTPUT = new Set(["--json", "--toon", "--pretty", "--full"]);
const HELP = new Set(["--help", "-h"]);

/**
 * The command line refuses `--flag true` and `--flag false`; after `--flag yes|no|1|0` the word becomes a positional
 * argument, added to the last one without a word of complaint. So the docs write neither.
 */
function booleanProblem(tool: ToolDef, args: readonly string[]): string | undefined {
  const booleans = new Set(toolFlags(tool).filter((f) => f.type === "boolean").map((f) => f.flag));
  const at = args.findIndex((a, i) => booleans.has(a) && /^(?:true|false|yes|no|1|0)$/i.test(args[i + 1] ?? ""));
  return at < 0 ? undefined : `${args[at]} takes no value (unexpected argument "${args[at + 1]}")`;
}

async function toolProblem(source: Source | undefined, tool: ToolDef, args: readonly string[]): Promise<string | undefined> {
  const boolean = booleanProblem(tool, args);
  if (boolean) return boolean;
  const stub: ToolDef = { ...tool, handler: () => Effect.succeed({}) };
  let input: Record<string, unknown>;
  try {
    input = parseToolArgs(stub, args, source);
  } catch (e) {
    return (e as Error).message.split("\n")[0];
  }
  // decoding needs no service, and the stub uses none
  const outcome = await Effect.runPromise(runTool(stub, input, { decode: true, deadline: false, format: "json" }) as Effect.Effect<ToolOutcome>);
  return outcome.isError ? outcome.text : undefined;
}

/** `map list [word]`, `map get <regio> …`, `map <regio> …`; `--download` is the command line's own flag. */
async function mapProblem(args: readonly string[]): Promise<string | undefined> {
  const rest = [...args];
  const at = rest.findIndex((a) => splitFlag(a).flag === "download");
  if (at >= 0) {
    const inline = splitFlag(rest[at] as string).value;
    if (inline === undefined && !rest[at + 1]) return "--download needs a file name";
    rest.splice(at, inline === undefined ? 2 : 1);
  }
  const [first] = rest;
  if (first === "list" || first === "get") rest.shift();
  if (first === "get" && !rest.length) return "map get needs a region type";
  return toolProblem(undefined, mapTool, rest);
}

/** The flags of a CLI-only command by its help, and whether each takes a value: `  --km 10  radius` does. */
function helpFlags(help: string): Map<string, boolean> {
  return new Map([...help.matchAll(/^\s*--([a-z][a-z-]*)( \S)?/gm)].map((m) => [m[1] as string, m[2] !== undefined]));
}

/** A command that only the command line has takes flags alone: each is in its help, with a value where it needs one. */
function commandProblem(help: string, args: readonly string[]): string | undefined {
  const known = helpFlags(help);
  const rest = [...args];
  for (let arg = rest.shift(); arg !== undefined; arg = rest.shift()) {
    if (!arg.startsWith("--")) return `unexpected argument "${arg}"`;
    const { flag, value } = splitFlag(arg);
    const takesValue = known.get(flag);
    if (takesValue === undefined) return `unknown flag --${flag}`;
    if (takesValue && !(value ?? rest.shift())) return `--${flag} needs a value`;
  }
  return undefined;
}

/** `dutch-data <source> <command> …` */
async function sourceProblem(id: string, args: readonly string[], help: ReadonlyMap<string, string>): Promise<string | undefined> {
  const source = sources.find((s) => s.id === id);
  if (!source) return `unknown source or command "${id}"`;
  const [command, ...rest] = args.filter((a) => !OUTPUT.has(a));
  if (command === undefined || HELP.has(command)) return undefined;
  const asksHelp = rest.some((a) => HELP.has(a));
  if (source.commands?.has(command)) return commandProblem(help.get(`${id} ${command}`) ?? "", rest.filter((a) => !HELP.has(a)));
  const tool = findTool(source, command);
  if (!tool) return `unknown command "${command}" for ${id}`;
  return asksHelp ? undefined : toolProblem(source, tool, rest);
}

const CACHE = new Set(["stats", "clear", "query"]);

function cacheProblem([sub, id]: readonly string[]): string | undefined {
  if (sub === undefined) return undefined;
  if (!CACHE.has(sub)) return `unknown cache command "${sub}"`;
  return sub === "stats" || id === undefined || sources.some((s) => s.id === id) ? undefined : `unknown source "${id}"`;
}

const SERVER_FLAGS = new Set(["--toon", "--json"]);

function serverProblem(args: readonly string[]): string | undefined {
  const unknown = args.find((a) => !SERVER_FLAGS.has(a));
  return unknown && `unexpected argument "${unknown}"`;
}

type Builtin = (args: readonly string[]) => string | undefined | Promise<string | undefined>;

const BUILTINS = new Map<string, Builtin>([
  ["mcp", serverProblem],
  ["serve", serverProblem],
  ["cache", cacheProblem],
  ["map", (args) => mapProblem(args.filter((a) => !OUTPUT.has(a) && !HELP.has(a)))],
  ["--version", () => undefined],
  ["--help", () => undefined],
]);

/** `--env-file <file>` is taken off before anything reads the command line. */
function withoutEnvFile(words: readonly string[]): string[] {
  return words.filter((w, i) => !w.startsWith("--env-file") && words[i - 1] !== "--env-file");
}

/** Why `line` would not run as written, or nothing. `placeholders`: a line with `<source>` and the like is skipped. */
export async function exampleProblem(line: string, help: ReadonlyMap<string, string>, placeholders = false): Promise<string | undefined> {
  const words = shellWords(line);
  if (words.some((w) => w.bare && /^\[?<[a-z-]+>/.test(w.word))) return placeholders ? undefined : "a placeholder: it does not run as written";
  const all = words.map((w) => w.word);
  const prefix = PREFIXES.find((p) => p.every((word, i) => all[i] === word));
  if (!prefix) return "not a dutch-data command";
  const [command = "--help", ...args] = withoutEnvFile(all.slice(prefix.length));
  const builtin = BUILTINS.get(command);
  if (builtin) return builtin(args);
  // `dutch-data sources` is the meta source's tool
  return command === "sources" ? sourceProblem(metaSource.id, ["sources", ...args], help) : sourceProblem(command, args, help);
}

// ---------- links ----------

/** The two ways an absolute link leads into this repository. */
const INTO_REPO = ["https://github.com/j3lte/dutch-data/blob/main/", "https://raw.githubusercontent.com/j3lte/dutch-data/main/"];
const LINK = /\]\(([^)\s]+)\)|\b(?:href|src|srcset)="([^"]+)"/g;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** `markdown` without its fenced blocks: nothing in one is a link or a heading. */
function prose(markdown: string): string {
  return markdown.replace(/^[ \t]*```[\s\S]*?^[ \t]*```/gm, "");
}

export function links(markdown: string): string[] {
  return [...prose(markdown).replace(/`[^`\n]*`/g, "").matchAll(LINK)].map((m) => (m[1] ?? m[2]) as string);
}

function anchors(markdown: string): Set<string> {
  const text = prose(markdown);
  const headings = [...text.matchAll(/^#{1,6} (.+)$/gm)].map((m) => githubSlug((m[1] as string).trim()));
  return new Set([...headings, ...[...text.matchAll(/<a id="([^"]+)"/g)].map((m) => m[1] as string)]);
}

/** Why `path#anchor` (absolute path) leads nowhere, or nothing. */
function targetProblem(path: string, anchor: string | undefined): string | undefined {
  if (!existsSync(path)) return "no such file";
  if (!anchor || !path.endsWith(".md") || !statSync(path).isFile()) return undefined;
  return anchors(readFileSync(path, "utf8")).has(anchor) ? undefined : "no such anchor";
}

/** `file` is a path from the repository root. An external link is not followed. */
export function linkProblem(file: string, link: string): string | undefined {
  const repo = INTO_REPO.find((p) => link.startsWith(p));
  if (!repo && SCHEME.test(link)) return undefined;
  const [path = "", anchor] = (repo ? link.slice(repo.length) : link).split("#");
  if (repo) return targetProblem(join(ROOT, path), anchor);
  const own = join(ROOT, file);
  return targetProblem(path ? resolve(dirname(own), path) : own, anchor);
}
