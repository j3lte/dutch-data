/**
 * The generated docs, all from the registry: the source table and API key table of the README, the index of
 * docs/sources and a page per data source and for the boundary maps. Only what is between markers is written; a new
 * page gets a scaffold for the part written by hand. `--check` (CI) and test/docs-pages.test.ts report what is wrong.
 *   bun run docs [--check]
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { cliMain } from "../src/app/cli.ts";
import { sources } from "../src/app/registry.ts";
import type { Source } from "../src/core/tool.ts";
import { handwrittenProblems, SCAFFOLD } from "./docs/handwritten.ts";
import { renderKeys } from "./docs/keys.ts";
import { between } from "./docs/markdown.ts";
import { allPages, indexBlock, readmeTable, type Page } from "./docs/pages.ts";

const root = join(import.meta.dirname, "..");
const DIR = "docs/sources";
const INDEX = "README.md";

const INDEX_SCAFFOLD = `# Sources

One page per source: what it has, its tools with their parameters, and how to call them from the command line.

The examples write \`dutch-data …\`. Without installing, run it as \`bunx --bun @j3lte/dutch-data …\` or \`npx -y @j3lte/dutch-data …\`.

<!-- index:start -->
<!-- index:end -->
`;

export interface DocsInput {
  list: readonly Source[];
  /** The `--help` text of every CLI-only command, by "<source> <command>". */
  help: ReadonlyMap<string, string>;
  readme: string;
  /** The Markdown files of docs/sources, by file name. */
  pages: ReadonlyMap<string, string>;
}

export interface Docs {
  readme: string;
  pages: Map<string, string>;
  /** Files whose markers are broken: each keeps its old text, and nothing may be written. */
  broken: string[];
  /** Pages of a source that is gone. */
  orphans: string[];
}

/** `render`, or the old text and a line in `broken` when the markers do not allow it. */
function attempt(broken: string[], old: string, render: () => string): string {
  try {
    return render();
  } catch (e) {
    broken.push((e as Error).message);
    return old;
  }
}

function newPage(): string {
  return `<!-- about:start -->\n<!-- about:end -->\n\n${SCAFFOLD}\n<!-- reference:start -->\n<!-- reference:end -->\n`;
}

function pageText(old: string, page: Page, file: string): string {
  return between(between(old, "about", page.about, file), "reference", page.reference, file);
}

export function buildDocs({ list, help, readme, pages }: DocsInput): Docs {
  const broken: string[] = [];
  const out = new Map<string, string>();
  const index = pages.get(INDEX) ?? INDEX_SCAFFOLD;
  out.set(INDEX, attempt(broken, index, () => between(index, "index", indexBlock(list), `${DIR}/${INDEX}`)));
  for (const page of allPages(list, help)) {
    const name = `${page.id}.md`;
    const old = pages.get(name) ?? newPage();
    out.set(name, attempt(broken, old, () => pageText(old, page, `${DIR}/${name}`)));
  }
  const next = attempt(broken, readme, () => between(between(readme, "sources", readmeTable(list), "README.md"), "keys", renderKeys(list), "README.md"));
  return { readme: next, pages: out, broken, orphans: [...pages.keys()].filter((name) => !out.has(name)) };
}

/** What is written by hand on a page: everything between its two generated blocks. */
function handwritten(text: string): string {
  return text.slice(text.indexOf("<!-- about:end -->") + "<!-- about:end -->".length, text.indexOf("<!-- reference:start -->"));
}

function pageProblems(name: string, old: string | undefined, next: string): string[] {
  const file = `${DIR}/${name}`;
  const byHand = name === INDEX ? "" : ", then write the handwritten part";
  if (old === undefined) return [`${file} is missing: run \`bun run docs\`${byHand}`];
  const stale = old === next ? [] : [`${file} is stale: run \`bun run docs\``];
  if (name === INDEX) return stale;
  return [...stale, ...handwrittenProblems(handwritten(old)).map((p) => `${file}: write the handwritten part: ${p}`)];
}

/** Everything wrong with the docs, each line with the file and the step to take. Empty when fine. */
export function docProblems(input: DocsInput): string[] {
  const docs = buildDocs(input);
  const broken = new Set(docs.broken.map((b) => b.split(":")[0]));
  const pages = [...docs.pages].filter(([name]) => !broken.has(`${DIR}/${name}`));
  return [
    ...docs.broken.map((b) => `${b}: repair them by hand`),
    ...(docs.readme === input.readme ? [] : ["README.md is stale: run `bun run docs`"]),
    ...pages.flatMap(([name, next]) => pageProblems(name, input.pages.get(name), next)),
    ...docs.orphans.map((name) => `${DIR}/${name} has no source: delete it`),
  ];
}

/** `dutch-data <source> <command> --help` in an empty environment: no key, no setting, nothing fetched. */
async function helpText(source: string, command: string): Promise<string> {
  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (t: string) => void out.push(t), err: (t: string) => void err.push(t) };
  await Effect.runPromise(cliMain([source, command, "--help"], {}, io)).catch((e: unknown) => {
    throw new Error(`dutch-data ${source} ${command} --help failed: ${err.join("")}`, { cause: e });
  });
  return out.join("").trimEnd();
}

async function commandHelp(list: readonly Source[]): Promise<Map<string, string>> {
  const all = list.flatMap((s) => [...(s.commands?.keys() ?? [])].map((c) => [s.id, c] as const));
  return new Map(await Promise.all(all.map(async ([s, c]) => [`${s} ${c}`, await helpText(s, c)] as const)));
}

function readPages(dir: string): Map<string, string> {
  if (!existsSync(dir)) return new Map();
  const names = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(".md"));
  return new Map(names.map((e) => [e.name, readFileSync(join(dir, e.name), "utf8")]));
}

/** The real docs of this repository, as `--check` and the tests judge them. */
export async function readDocs(): Promise<DocsInput> {
  return { list: sources, help: await commandHelp(sources), readme: readFileSync(join(root, "README.md"), "utf8"), pages: readPages(join(root, DIR)) };
}

function fail(problems: readonly string[]): void {
  for (const p of problems) console.error(p);
  process.exit(1);
}

function write(input: DocsInput): void {
  const docs = buildDocs(input);
  if (docs.broken.length) return fail(docs.broken);
  const files: (readonly [string, string])[] = [...docs.pages].filter(([name, text]) => input.pages.get(name) !== text).map(([name, text]) => [`${DIR}/${name}`, text] as const);
  if (docs.readme !== input.readme) files.push(["README.md", docs.readme]);
  mkdirSync(join(root, DIR), { recursive: true });
  for (const [file, text] of files) {
    writeFileSync(join(root, file), text);
    console.error(`updated ${file}`);
  }
  for (const name of docs.orphans) console.error(`${DIR}/${name} has no source: delete it`);
}

async function main(): Promise<void> {
  const input = await readDocs();
  if (!process.argv.includes("--check")) return write(input);
  const problems = docProblems(input);
  if (problems.length) fail(problems);
}

if (import.meta.main) await main();
