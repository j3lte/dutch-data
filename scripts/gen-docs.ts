/**
 * Regenerate the README source/tool tables from the registry (between <!-- sources:start --> and
 * <!-- sources:end -->) and the API key table (between <!-- keys:start --> and <!-- keys:end -->). `--check` fails when
 * the README is out of date (CI).
 *   bun run docs [--check]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sources } from "../src/app/registry.ts";
import { optionalKeyNames } from "../src/core/keys.ts";
import type { SourceEnvName } from "../src/core/config.ts";
import type { Source } from "../src/core/tool.ts";

const root = join(import.meta.dirname, "..");
const readmePath = join(root, "README.md");

function cell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

function firstSentence(s: string): string {
  const i = s.search(/\.\s/);
  return i < 0 ? s : s.slice(0, i + 1);
}

function codes(names: readonly string[]): string {
  return names.map((n) => `\`${n}\``).join(", ");
}

/** The keys that single tools need, the tools with the same need together: "`A` (`t1`, `t2`); one of `B`, `C` (`t3`)". */
function toolKeys(s: Source): string {
  const tools = new Map<string, string[]>();
  for (const t of s.tools) {
    const needs = [
      ...(t.requiresEnv?.length ? [codes(t.requiresEnv)] : []),
      ...(t.requiresOneOf?.length ? [`one of ${codes(t.requiresOneOf)}`] : []),
    ];
    for (const need of needs) {
      const list = tools.get(need);
      if (list) list.push(t.name);
      else tools.set(need, [t.name]);
    }
  }
  return [...tools].map(([need, names]) => `${need} (${codes(names)})`).join("; ");
}

/** "Keys:" for what the whole source needs, then what single tools need, then the optional ones, each on its own line. */
export function keyLines(s: Source): string {
  const lines = [
    ["Keys", codes(s.requiresEnv ?? [])],
    ["Keys for some tools", toolKeys(s)],
    ["Optional key", codes(optionalKeyNames(s))],
  ] as const;
  return lines.map(([label, text]) => (text ? `  \n${label}: ${text}` : "")).join("");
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

/** The API key table: one row per key of every source. */
export function renderKeys(list: readonly Source[]): string {
  const rows = list.flatMap((s) =>
    (s.keys ?? []).map((k) => `| \`${k.name}\` | ${cell(k.unlocks)} | ${requiredBy(s, k.name)} | <${k.request}> |`),
  );
  return ["| Variable | Unlocks | Required by | Request it |", "|---|---|---|---|", ...rows].join("\n");
}

export function renderSources(): string {
  const out: string[] = [];
  for (const s of sources) {
    if (s.id === "dutch-data") continue;
    out.push(`### ${s.name} (\`${s.id}\`)`, "", `${s.description}. ${s.homepage}${keyLines(s)}`, "");
    out.push("| Tool | What it does |", "|---|---|");
    for (const t of s.tools) out.push(`| \`${t.name}\` | ${cell(t.title ?? firstSentence(t.description))} |`);
    out.push("");
    if (s.commands?.size) {
      out.push("CLI only (not MCP tools):", "");
      for (const [name, c] of s.commands) out.push(`- \`dutch-data ${s.id} ${name}\`: ${cell(c.summary)}`);
      out.push("");
    }
  }
  return out.join("\n");
}

/** `text` with `body` between the lines <!-- name:start --> and <!-- name:end -->. */
function between(text: string, name: string, body: string): string {
  const start = `<!-- ${name}:start -->`;
  const a = text.indexOf(start);
  const b = text.indexOf(`<!-- ${name}:end -->`);
  if (a < 0 || b < a) throw new Error(`README markers missing: ${name}`);
  return `${text.slice(0, a + start.length)}\n\n${body}\n${text.slice(b)}`;
}

function main(): void {
  const readme = readFileSync(readmePath, "utf8");
  const next = between(between(readme, "sources", renderSources()), "keys", `${renderKeys(sources)}\n`);
  if (process.argv.includes("--check")) {
    if (next !== readme) {
      console.error("README source or key tables are stale: run `bun run docs`");
      process.exit(1);
    }
    return;
  }
  writeFileSync(readmePath, next);
  console.error("README source and key tables updated");
}

if (import.meta.main) main();
