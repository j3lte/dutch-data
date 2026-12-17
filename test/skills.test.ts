// Skills must work in any client: bare tool names that exist, no shell commands, and a pointer to the MCP server.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { FALLBACK_HEADING, REQUIRES_HEADING } from "../scripts/skill-requires.ts";
import { sources as effectSources } from "../src/app/registry.ts";
import { sources as oldSources } from "../src/sources/index.ts";
import { effectTools as tkEffectTools } from "../src/sources/tk/index.ts";

// both registries until the old one is removed (Task 24), plus the tk tools in neither until Task 23
const sources = [...oldSources, ...effectSources];

const skillsDir = join(import.meta.dirname, "..", "skills");
const skills = readdirSync(skillsDir).filter((d) => statSync(join(skillsDir, d)).isDirectory());

const toolNames = new Set<string>();
for (const s of sources) for (const t of s.tools) toolNames.add(t.name);
for (const t of tkEffectTools) toolNames.add(t.name);
const prefixes = [...new Set(sources.map((s) => s.id.replace(/-/g, "_")))];
/** Upstream API field names that look like tool names. */
const NOT_TOOLS = new Set(["rechtspraak_id"]);
// `cbs_query`, `tk_votes`, … in backticks (optionally followed by an argument list)
const TOOL_REF = new RegExp(`\`((?:${prefixes.join("|")})_[a-z0-9_]+)`, "g");

function markdownFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...markdownFiles(p));
    else if (e.name.endsWith(".md")) out.push(p);
  }
  return out;
}

describe.each(skills)("skill %s", (name) => {
  const text = readFileSync(join(skillsDir, name, "SKILL.md"), "utf8");

  test("frontmatter is valid YAML: name matches the folder, description of 80 to 1 024 characters", () => {
    // strict parsers (Codex, the claude.ai skill upload) reject what lenient ones accept, e.g. ": " in a plain scalar
    const fm = Bun.YAML.parse(/^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "") as { name?: unknown; description?: unknown };
    expect(fm.name).toBe(name);
    expect(typeof fm.description).toBe("string");
    const length = String(fm.description).length;
    expect(length).toBeGreaterThan(80);
    expect(length).toBeLessThanOrEqual(1024); // Agent Skills spec limit
  });

  test("has Codex metadata (agents/openai.yaml) with a picker name and short description", () => {
    const meta = Bun.YAML.parse(readFileSync(join(skillsDir, name, "agents", "openai.yaml"), "utf8")) as {
      interface?: { display_name?: unknown; short_description?: unknown };
      policy?: { allow_implicit_invocation?: unknown };
    };
    const display = meta.interface?.display_name;
    const short = meta.interface?.short_description;
    expect(typeof display === "string" && display.length > 0 && display.length <= 64).toBe(true);
    expect(typeof short === "string" && short.length > 0 && short.length <= 80).toBe(true);
    // every skill here should fire on its own (model-invoked), like the SKILL.md frontmatter says
    expect(meta.policy?.allow_implicit_invocation).not.toBe(false);
  });

  test("says where the tools come from, and how to fall back to the public API", () => {
    expect(text).toContain(REQUIRES_HEADING);
    const at = text.indexOf(`\n${FALLBACK_HEADING}\n`);
    expect(at).toBeGreaterThan(0);
    const next = text.indexOf("\n## ", at + 1);
    const section = text.slice(at, next < 0 ? undefined : next);
    expect(section).toMatch(/https:\/\/[a-z0-9.-]+\.nl\//);
  });

  test("no shell commands or client-specific tool prefixes", () => {
    for (const file of markdownFiles(join(skillsDir, name))) {
      const md = readFileSync(file, "utf8");
      expect(md).not.toMatch(/\bbun (run |scripts\/|\.\.\/)/);
      expect(md).not.toMatch(/scripts\/\w+\.ts/);
      expect(md).not.toMatch(/mcp__/);
    }
  });

  test("every referenced tool exists", () => {
    const unknown = new Set<string>();
    for (const file of markdownFiles(join(skillsDir, name))) {
      for (const m of readFileSync(file, "utf8").matchAll(TOOL_REF)) {
        const ref = m[1] as string;
        // a source prefix with a wildcard (`cbs_*`) is a reference to the whole source
        if (!toolNames.has(ref) && !NOT_TOOLS.has(ref) && !ref.endsWith("_")) unknown.add(ref);
      }
    }
    expect([...unknown]).toEqual([]);
  });
});
