/**
 * Insert (or refresh) the standard "Data access" section (MCP tools first, raw tool second, direct API as fallback)
 * in every skills/<name>/SKILL.md, right before the first "## " heading. Idempotent. test/skills.test.ts checks
 * that every skill has it, and a "Direct API fallback" section (written per skill).
 *   bun run scripts/skill-requires.ts
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SOURCE_SKILLS } from "./source-skills.ts";

export const REQUIRES_HEADING = "## Data access: MCP tools first, direct API as fallback";
/** Earlier heading of the same block, replaced on the next run. */
const LEGACY_HEADINGS = ["## Requires the dutch-data MCP server"];
/** Every skill ends with this section: public endpoints and ready-to-run requests for when the tools are missing. */
export const FALLBACK_HEADING = "## Direct API fallback";

export const REQUIRES_BLOCK = `${REQUIRES_HEADING}

1. **Use the tools** of the \`dutch-data\` MCP server. The tools are named here as the server names them (for
   example \`cbs_query\`); your client may show them with its own prefix in front. They resolve regions and
   periods, page, cache, and keep results small.
2. **The tools don't cover the question:** use this source's raw passthrough tool (named below), if the server
   offers it (\`RAW_TOOLS\` can switch it off).
3. **No tools, or a tool keeps failing** on an upstream error that other input doesn't fix: say so, then query the
   public API yourself with what you have (a web fetch tool, \`curl\`). "${FALLBACK_HEADING.slice(3)}" at the end of this
   skill lists endpoints and ready-to-run requests. Keep requests small (a row limit, only the fields you need,
   filters), respect the rate limits, and cite the URL you used.
4. Never answer from memory. Always give the source (id or link) so the user can check it. Neither the tool
   nor the model can guarantee the data: for a decision that matters, the user should check the source itself.

Connect the server:
- Claude Code: \`/plugin marketplace add j3lte/dutch-data\`, then \`/plugin install dutch-data@dutch-data\`
- Other MCP clients (Claude Desktop, Cursor, Codex, Gemini CLI, …): \`bunx --bun @j3lte/dutch-data mcp\`
  (or \`npx -y @j3lte/dutch-data mcp\`)
- claude.ai, ChatGPT and other web clients: the URL of a self-hosted server
- Setup per client: https://github.com/j3lte/dutch-data/blob/main/docs/clients.md
`;

/** The standard step 2 of the block (an item that runs up to step 3). */
const STEP2 = /^2\. [\s\S]*?(?=^3\. )/m;

/**
 * Skills with a step 2 of their own: sources without a raw tool name their fallback there. Every other skill gets the
 * standard text, so a stale copy of it is replaced when the standard changes.
 */
export const CUSTOM_STEP2 = new Set(["rdw", "luchtmeetnet", "bekendmakingen", "raadsinformatie", "algoritmeregister", "woo", "duo", "rivm", "kiesraad", "rijksmonumenten", "overheidsorganisaties", "geneesmiddelen", "omgevingswet", "kadaster", "bodem"]);

/** The own step 2 of a skill in CUSTOM_STEP2, as the existing block has it. */
function ownStep2(name: string | undefined, existing: string): string | undefined {
  if (name === undefined || !CUSTOM_STEP2.has(name)) return undefined;
  return STEP2.exec(existing)?.[0];
}

const PAGES = "https://github.com/j3lte/dutch-data/blob/main/docs/sources/";

const SKILL_PAGES = new Map([["dutch-data", "README"], ...Object.entries(SOURCE_SKILLS).map(([id, skill]) => [skill, id] as const)]);

/** The last line of a skill's block: the docs page of its source (the router skill: the list of pages). */
function pageLine(name: string | undefined): string {
  const page = name === undefined ? undefined : SKILL_PAGES.get(name);
  return page === undefined ? "" : `- What this source offers, for people: ${PAGES}${page}.md\n`;
}

/** The block of one skill: its own step 2 where it has one, and the link to its page. */
function requiresBlock(name: string | undefined, existing: string): string {
  const step2 = ownStep2(name, existing);
  return `${step2 === undefined ? REQUIRES_BLOCK : REQUIRES_BLOCK.replace(STEP2, () => step2)}${pageLine(name)}`;
}

/** The skill text with the block inserted before the first "## " heading (replacing an existing block; a skill in CUSTOM_STEP2 keeps its own step 2). */
export function withRequires(text: string, name?: string): string {
  let heading = REQUIRES_HEADING;
  let start = text.indexOf(heading);
  for (const h of LEGACY_HEADINGS) {
    if (start >= 0) break;
    heading = h;
    start = text.indexOf(h);
  }
  if (start >= 0) {
    const next = text.indexOf("\n## ", start + heading.length);
    const block = requiresBlock(name, text.slice(start, next >= 0 ? next : undefined));
    return `${text.slice(0, start)}${block}${next >= 0 ? text.slice(next) : ""}`;
  }
  const first = text.search(/^## /m);
  if (first < 0) return `${text.trimEnd()}\n\n${requiresBlock(name, "")}`;
  return `${text.slice(0, first)}${requiresBlock(name, "")}\n${text.slice(first)}`;
}

function main(): void {
  const dir = join(import.meta.dirname, "..", "skills");
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const file = join(dir, d.name, "SKILL.md");
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const next = withRequires(text, d.name);
    if (next !== text) {
      writeFileSync(file, next);
      console.error(`updated ${file}`);
    }
  }
}

if (import.meta.main) main();
