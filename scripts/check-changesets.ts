/**
 * Pending changesets become CHANGELOG.md entries verbatim, so each stays short: what a user gets, not how it was
 * built (that belongs in the PR description and the docs). Changesets itself has no length setting.
 *   bun run check:changesets    fail when a .changeset/*.md body is over MAX_CHARS characters or MAX_LINES lines
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const MAX_CHARS = 500;
export const MAX_LINES = 6;

const DIR = join(import.meta.dirname, "..", ".changeset");
const FRONT_MATTER = /^---\n[\s\S]*?\n?---\n?/;

/** The entry text: everything after the front matter, trimmed. */
export function changesetBody(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(FRONT_MATTER, "").trim();
}

/** What is wrong with one changeset; empty when it is fine. Blank lines don't count, characters are code points. */
export function changesetProblems(name: string, text: string): string[] {
  const body = changesetBody(text);
  const chars = [...body].length;
  const lines = body.split("\n").filter((l) => l.trim() !== "").length;
  const out: string[] = [];
  if (chars > MAX_CHARS) out.push(`${name}: ${chars} characters, at most ${MAX_CHARS}`);
  if (lines > MAX_LINES) out.push(`${name}: ${lines} lines, at most ${MAX_LINES}`);
  return out;
}

function pending(): string[] {
  return readdirSync(DIR).filter((f) => f.endsWith(".md") && f !== "README.md");
}

if (import.meta.main) {
  const problems = pending().flatMap((f) => changesetProblems(f, readFileSync(join(DIR, f), "utf8")));
  for (const p of problems) console.error(p);
  if (problems.length > 0) {
    console.error("Shorten the entry: one sentence on what users get, at most a few short bullets. Details go in the PR.");
    process.exit(1);
  }
  console.error(`${pending().length} changesets within ${MAX_CHARS} characters and ${MAX_LINES} lines`);
}
