// The source lists in the docs and manifests must follow the source registry, so a new source cannot be forgotten.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sources } from "../src/app/registry.ts";
import { SOURCE_ENV } from "../src/core/config.ts";

const root = join(import.meta.dirname, "..");

function read(path: string): string {
  return readFileSync(join(root, path), "utf8");
}

function readJson(path: string): unknown {
  return JSON.parse(read(path));
}

/** Data sources only: the registry also holds the meta source `dutch-data`. */
const dataIds = sources.map((s) => s.id).filter((id) => id !== "dutch-data");

// The registry names are long; running text uses the short brand name.
const SHORT_FORMS: Readonly<Record<string, string>> = {
  cbs: "CBS",
  politie: "Politie",
  tk: "Tweede Kamer",
  rechtspraak: "Rechtspraak",
  wetten: "wetten",
  rws: "Rijkswaterstaat",
  ndw: "NDW",
  rdw: "RDW",
  pdok: "PDOK",
  lucht: "Luchtmeetnet",
  knmi: "KNMI",
  tenderned: "TenderNed",
  bekendmakingen: "Officiële bekendmakingen",
  raad: "Raadsinformatie",
  algoritmes: "Algoritmeregister",
  rijksfin: "Rijksfinanciën",
  woo: "Woo documents",
  duo: "DUO",
  rivm: "RIVM",
  kiesraad: "Kiesraad",
  rce: "Rijksmonumenten",
  roo: "Register van Overheidsorganisaties",
  cbg: "CBG registered medicines",
  dso: "Omgevingswet",
  kadaster: "Kadaster",
  bodem: "BRO (ondergrond)",
  overheid: "data.overheid.nl",
};

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasWord(text: string, word: string): boolean {
  return new RegExp(`(?<![\\w-])${escapeRegExp(word)}(?![\\w-])`).test(text);
}

function missing(text: string, words: readonly string[]): string[] {
  return words.filter((w) => !hasWord(text, w));
}

/** The ids of a comma-separated list, order-free; fails with a clear message when the list can't be found. */
function idList(text: string, pattern: RegExp, where: string): string[] {
  const m = pattern.exec(text);
  if (!m?.[1]) throw new Error(`${where}: source list not found (pattern ${pattern})`);
  return m[1]
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x !== "")
    .sort();
}

function objectAt(value: unknown, key: string): Record<string, unknown> {
  const v = (value as Record<string, unknown>)[key];
  if (typeof v !== "object" || v === null) throw new Error(`missing object "${key}"`);
  return v as Record<string, unknown>;
}

function stringAt(value: unknown, key: string): string {
  const v = (value as Record<string, unknown>)[key];
  if (typeof v !== "string") throw new Error(`missing string "${key}"`);
  return v;
}

describe("source id lists", () => {
  test("the short-form map has exactly the registry's data sources", () => {
    expect(Object.keys(SHORT_FORMS).sort()).toEqual([...dataIds].sort());
  });

  const expected = [...dataIds].sort();

  test(".claude-plugin/plugin.json sources option lists exactly the sources", () => {
    const options = objectAt(objectAt(readJson(".claude-plugin/plugin.json"), "userConfig"), "sources");
    const ids = idList(stringAt(options, "description"), /\(([^)]*)\)/, "plugin.json userConfig.sources.description");
    expect(ids).toEqual(expected);
  });

  test("deploy/.env.example SOURCES comment lists exactly the sources", () => {
    const text = read("deploy/.env.example");
    const ids = idList(text, /# Load only these sources \(comma-separated:([^)]*)\)/, "deploy/.env.example");
    expect(ids).toEqual(expected);
  });

  test("README configuration table SOURCES row lists exactly the sources", () => {
    const row = read("README.md")
      .split("\n")
      .find((l) => l.startsWith("| `SOURCES` |"));
    if (row === undefined) throw new Error("README.md: SOURCES row not found");
    expect(idList(row, /^\| `SOURCES` \|[^`]*`([^`]*)`/, "README.md SOURCES row")).toEqual(expected);
  });
});

describe("short source names", () => {
  const shorts = dataIds.map((id) => SHORT_FORMS[id] ?? id);
  const marketplace = readJson(".claude-plugin/marketplace.json");
  const plugins = (marketplace as { plugins: unknown[] }).plugins;

  function readmeIntro(): string {
    const lines = read("README.md").split("\n");
    const start = lines.findIndex((l) => l.startsWith("Dutch public data for LLM agents:"));
    expect(start).toBeGreaterThanOrEqual(0);
    let end = start;
    while (end < lines.length && (lines[end] ?? "").trim() !== "") end++;
    return lines.slice(start, end).join(" ");
  }

  test("README intro", () => {
    expect(missing(readmeIntro(), shorts)).toEqual([]);
  });

  test("package.json description", () => {
    expect(missing(stringAt(readJson("package.json"), "description"), shorts)).toEqual([]);
  });

  test(".claude-plugin/plugin.json description", () => {
    expect(missing(stringAt(readJson(".claude-plugin/plugin.json"), "description"), shorts)).toEqual([]);
  });

  test(".claude-plugin/marketplace.json metadata description", () => {
    const meta = objectAt(marketplace, "metadata");
    expect(missing(stringAt(meta, "description"), shorts)).toEqual([]);
  });

  test.each(plugins.map((p, i) => [i, p] as const))("marketplace.json plugin %i description", (_i, p) => {
    expect(missing(stringAt(p, "description"), shorts)).toEqual([]);
  });
});

/** What is missing for the key `name`, one line per file to change. */
function unwired(name: string): string[] {
  const option = name.toLowerCase();
  const manifest = objectAt(readJson(".claude-plugin/plugin.json"), "userConfig")[option] as { sensitive?: unknown } | undefined;
  const env = objectAt(objectAt(objectAt(readJson(".mcp.json"), "mcpServers"), "dutch-data"), "env");
  const table = /<!-- keys:start -->([\s\S]*?)<!-- keys:end -->/.exec(read("README.md"))?.[1] ?? "";
  const checks: readonly (readonly [boolean, string])[] = [
    [manifest?.sensitive === true, `.claude-plugin/plugin.json: add userConfig.${option} with "sensitive": true`],
    [env[`DUTCH_DATA_${name}`] === `\${user_config.${option}}`, `.mcp.json: add "DUTCH_DATA_${name}": "\${user_config.${option}}" to env`],
    [new RegExp(`^#?${name}=`, "m").test(read("deploy/.env.example")), `deploy/.env.example: add a "#${name}=" line`],
    [new RegExp(`^\\| \`${name}\` \\(or \`DUTCH_DATA_${name}\`\\)`, "m").test(read("README.md")), `README.md: no row for ${name} in the configuration table`],
    [table.includes(`\n| \`${name}\` |`), `README.md: no row for ${name} in the API keys table; add it to the source's keys and run \`bun run docs\``],
  ];
  return checks.filter(([ok]) => !ok).map(([, message]) => message);
}

describe("key wiring", () => {
  test.each([...SOURCE_ENV])("%s reaches the plugin, the deploy example and the README", (name) => {
    expect(unwired(name)).toEqual([]);
  });

  test("a key that is nowhere is reported per file", () => {
    const problems = unwired("FAKE_API_KEY");
    expect(problems.map((p) => p.split(":")[0])).toEqual([".claude-plugin/plugin.json", ".mcp.json", "deploy/.env.example", "README.md", "README.md"]);
  });
});
