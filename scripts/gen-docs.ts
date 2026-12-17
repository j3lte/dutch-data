/**
 * Regenerate the README source/tool tables from the registry (between <!-- sources:start --> and
 * <!-- sources:end -->). `--check` fails when the README is out of date (CI).
 *   bun run docs [--check]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sources as effectSources } from "../src/app/registry.ts";
import { sources as oldSources } from "../src/sources/index.ts";
import { allTools as tkTools } from "../src/sources/tk/index.ts";

// Both registries until the old one is removed (Task 24), in the old registry's order (the README's).
const ORDER = ["cbs", "politie", "tk", "rechtspraak", "overheid"];
// tk is split between Effect tools and the old registry until Task 23: list all its tools, in their 0.2.0 order
const byId = new Map([...oldSources, ...effectSources].map((s) => [s.id, s.id === "tk" ? { ...s, tools: tkTools } : s] as const));
const sources = [...ORDER.flatMap((id) => byId.get(id) ?? []), ...[...byId.values()].filter((s) => !ORDER.includes(s.id))];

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
