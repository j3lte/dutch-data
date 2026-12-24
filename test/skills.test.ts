// Skills must work in any client: bare tool names that exist, no shell commands, and a pointer to the MCP server.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { SOURCE_SKILLS } from "../scripts/source-skills.ts";
import { FALLBACK_HEADING, REQUIRES_HEADING, withRequires } from "../scripts/skill-requires.ts";
import { sources } from "../src/app/registry.ts";

const skillsDir = join(import.meta.dirname, "..", "skills");
const skills = readdirSync(skillsDir).filter((d) => statSync(join(skillsDir, d)).isDirectory());

const toolNames = new Set<string>();
for (const s of sources) for (const t of s.tools) toolNames.add(t.name);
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

// --- link checks ----------------------------------------------------------------------------------------------------

const repoRoot = join(import.meta.dirname, "..");
const templatesDir = join(repoRoot, "templates");

interface Ref {
  line: number;
  target: string;
}

const FENCE = /^\s*```/;
const MD_LINK = /\]\(([^)\s]+)\)/g;
const BACKTICK_SPAN = /`([^`\n]+)`/g;
const EXTERNAL = /^(?:https?:|mailto:|#)/;
const FILE_LIKE = /^(?:references\/|agents\/)|\.(?:md|rnc|yaml)(?:#[^:]*)?(?::\d+)?$/;
const LINE_SUFFIX = /:\d+$/;
const WHITESPACE = /\s/;

/** The path part of a target: no `#anchor`, no trailing `:<line>`. */
function cleanTarget(raw: string): string {
  const hash = raw.indexOf("#");
  return (hash < 0 ? raw : raw.slice(0, hash)).replace(LINE_SUFFIX, "");
}

function isSpanPointer(span: string): boolean {
  return !WHITESPACE.test(span) && !span.includes("://") && !span.startsWith("/") && FILE_LIKE.test(span);
}

/** File pointers in a Markdown file: relative links and backticked paths, outside fenced code blocks. */
function collectRefs(md: string): Ref[] {
  const refs: Ref[] = [];
  let fenced = false;
  const lines = md.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i] as string;
    if (FENCE.test(text)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const found: string[] = [];
    for (const m of text.matchAll(MD_LINK)) {
      if (!EXTERNAL.test(m[1] as string)) found.push(m[1] as string);
    }
    for (const m of text.matchAll(BACKTICK_SPAN)) {
      if (isSpanPointer(m[1] as string)) found.push(m[1] as string);
    }
    for (const raw of found) {
      const target = cleanTarget(raw);
      if (target !== "" && !raw.includes("<")) refs.push({ line: i + 1, target });
    }
  }
  return refs;
}

/** Every file and directory below `skills/` and `templates/`, absolute: one walk per run, no fs call per link. */
const allPaths = new Set<string>();
const filePaths = new Set<string>();
for (const base of [skillsDir, templatesDir]) {
  allPaths.add(base);
  for (const e of readdirSync(base, { recursive: true, withFileTypes: true })) {
    const p = resolve(e.parentPath, e.name);
    allPaths.add(p);
    if (!e.isDirectory()) filePaths.add(p);
  }
}

/** Resolve a target against the file's own directory, the skill root, then `skills/` (cross-skill paths). */
function resolveRef(file: string, root: string, target: string, known: Set<string>): string | undefined {
  for (const base of [dirname(file), root, skillsDir]) {
    const p = resolve(base, target);
    if (known.has(p)) return p;
  }
  return undefined;
}

function deadLinks(files: string[], root: string): string[] {
  const dead: string[] = [];
  for (const file of files) {
    for (const ref of collectRefs(readFileSync(file, "utf8"))) {
      if (!resolveRef(file, root, ref.target, allPaths)) dead.push(`${relative(repoRoot, file)}:${ref.line} → ${ref.target}`);
    }
  }
  return dead;
}

/** Add what `file` points at to `files` / `dirs` (a directory reaches everything under it). */
function reachedFrom(file: string, root: string, files: Set<string>, dirs: Set<string>): void {
  for (const ref of collectRefs(readFileSync(file, "utf8"))) {
    const p = resolveRef(file, root, ref.target, allPaths);
    if (p) (filePaths.has(p) ? files : dirs).add(p);
  }
}

/** A file is reached when it, or any ancestor directory up to the skill root, was linked. */
function isReached(file: string, root: string, files: Set<string>, dirs: Set<string>): boolean {
  if (files.has(file)) return true;
  for (let d = dirname(file); d.length >= root.length; d = dirname(d)) {
    if (dirs.has(d)) return true;
  }
  return false;
}

describe("collectRefs", () => {
  const cases: [string, string, Ref[]][] = [
    ["a relative link", "See [api](references/api.md).", [{ line: 1, target: "references/api.md" }]],
    ["an external URL", "See [x](https://example.nl/a.md).", []],
    ["a mailto link and an in-page anchor", "[m](mailto:a@b.nl) and [h](#heading)", []],
    ["a backticked path with an anchor", "x\nUse `references/x.md#part`.", [{ line: 2, target: "references/x.md" }]],
    ["a :12 line suffix", "see `references/x.md:12`", [{ line: 1, target: "references/x.md" }]],
    ["a link with an anchor", "[a](references/x.md#top)", [{ line: 1, target: "references/x.md" }]],
    ["a bare .yaml / .rnc name", "`openai.yaml` and `schema.rnc`", [{ line: 1, target: "openai.yaml" }, { line: 1, target: "schema.rnc" }]],
    ["a fenced code block", "```\n`references/x.md`\n[a](references/y.md)\n```\nafter `agents/openai.yaml`", [{ line: 5, target: "agents/openai.yaml" }]],
    ["a <placeholder>", "[t](references/<topic>.md) `references/<topic>.md`", []],
    ["spans with whitespace, a URL or an absolute path", "`see x.md` `https://a.nl/x.md` `/etc/x.md`", []],
  ];
  test.each(cases)("%s", (_label, md, expected) => {
    expect(collectRefs(md)).toEqual(expected);
  });

  test("a dead link is collected and fails to resolve against a fake set", () => {
    const refs = collectRefs("[gone](references/gone.md)");
    expect(refs).toEqual([{ line: 1, target: "references/gone.md" }]);
    const fake = new Set([resolve("/s/x/references/api.md")]);
    expect(resolveRef("/s/x/SKILL.md", "/s/x", "references/gone.md", fake)).toBeUndefined();
    expect(resolveRef("/s/x/SKILL.md", "/s/x", "references/api.md", fake)).toBe(resolve("/s/x/references/api.md"));
  });
});

test("every link in the template resolves", () => {
  expect(deadLinks([join(templatesDir, "SKILL.md")], templatesDir)).toEqual([]);
});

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

  test("links to the page for people, and the script keeps it so", () => {
    const id = Object.entries(SOURCE_SKILLS).find(([, skill]) => skill === name)?.[0];
    const page = name === "dutch-data" ? "README" : id;
    expect(text).toContain(`\n- What this source offers, for people: https://github.com/j3lte/dutch-data/blob/main/docs/sources/${page}.md\n\n## `);
    expect(withRequires(text, name)).toBe(text);
  });

  test("says to give the source, and that the data is not guaranteed", () => {
    expect(text).toContain(
      "4. Never answer from memory. Always give the source (id or link) so the user can check it. Neither the tool\n" +
        "   nor the model can guarantee the data: for a decision that matters, the user should check the source itself.\n",
    );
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

  test("every link to a skill file resolves", () => {
    const root = join(skillsDir, name);
    expect(deadLinks(markdownFiles(root), root)).toEqual([]);
  });

  // references/ only: agents/openai.yaml is packaging metadata, exempt by location.
  test("no orphan reference file", () => {
    const root = join(skillsDir, name);
    const refsDir = join(root, "references");
    const files = new Set<string>();
    const dirs = new Set<string>();
    reachedFrom(join(root, "SKILL.md"), root, files, dirs);
    // one hop: the reference files SKILL.md reaches may point at further reference files
    for (const f of [...files]) if (f.endsWith(".md")) reachedFrom(f, root, files, dirs);
    const orphans = [...filePaths]
      .filter((f) => f.startsWith(refsDir + sep) && !isReached(f, root, files, dirs))
      .map((f) => relative(repoRoot, f));
    expect(orphans).toEqual([]);
  });
});

describe("withRequires", () => {
  test.each(["rdw", "luchtmeetnet", "bekendmakingen", "algoritmeregister"])("keeps the own step 2 of %s: running it again changes nothing", (name) => {
    const text = readFileSync(join(skillsDir, name, "SKILL.md"), "utf8");
    expect(withRequires(text, name)).toBe(text);
  });

  test("a stale copy of the standard step 2 in another skill is replaced; a custom skill keeps its own", () => {
    const cbs = readFileSync(join(skillsDir, "cbs-data", "SKILL.md"), "utf8");
    const stale = cbs.replace("2. **The tools don't cover the question:**", "2. **The tools do not cover it (old text):**");
    expect(stale).not.toBe(cbs);
    expect(withRequires(stale, "cbs-data")).toBe(cbs);
    const rdw = readFileSync(join(skillsDir, "rdw", "SKILL.md"), "utf8");
    expect(withRequires(rdw, "rdw")).toBe(rdw);
    expect(withRequires(rdw, "cbs-data")).not.toBe(rdw);
  });

  test("a skill with the standard block is unchanged", () => {
    const cbs = readFileSync(join(skillsDir, "cbs-data", "SKILL.md"), "utf8");
    expect(withRequires(cbs, "cbs-data")).toBe(cbs);
  });
});
