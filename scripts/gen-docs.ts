/**
 * Regenerate the README source/tool tables from the registry (between <!-- sources:start --> and
 * <!-- sources:end -->). `--check` fails when the README is out of date (CI).
 *   bun run docs [--check]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sources } from "../src/app/registry.ts";

const root = join(import.meta.dirname, "..");
const readmePath = join(root, "README.md");
const START = "<!-- sources:start -->";
const END = "<!-- sources:end -->";

function cell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

function firstSentence(s: string): string {
  const i = s.search(/\.\s/);
  return i < 0 ? s : s.slice(0, i + 1);
}

export function renderSources(): string {
  const out: string[] = [];
  for (const s of sources) {
    if (s.id === "dutch-data") continue;
    const keys = [...(s.requiresEnv ?? []).map((k) => `${k} (required)`), ...(s.optionalEnv ?? [])];
    out.push(`### ${s.name} (\`${s.id}\`)`, "", `${s.description}. ${s.homepage}${keys.length ? `  \nKeys: ${keys.map((k) => `\`${k}\``).join(", ")}` : ""}`, "");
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

function main(): void {
  const readme = readFileSync(readmePath, "utf8");
  const a = readme.indexOf(START);
  const b = readme.indexOf(END);
  if (a < 0 || b < a) throw new Error("README markers missing");
  const next = `${readme.slice(0, a + START.length)}\n\n${renderSources()}\n${readme.slice(b)}`;
  if (process.argv.includes("--check")) {
    if (next !== readme) {
      console.error("README source tables are stale: run `bun run docs`");
      process.exit(1);
    }
    return;
  }
  writeFileSync(readmePath, next);
  console.error("README source tables updated");
}

main();
