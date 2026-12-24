/** Markdown for the generated docs: escaping, anchors and the marker blocks. */

export const REPO = "https://github.com/j3lte/dutch-data";
/** Absolute, because npmjs.com shows the README too. */
export const BLOB = `${REPO}/blob/main`;

/** What Markdown must not touch: a code span (any run of backticks up to the same run) and a bare URL. */
const VERBATIM = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|https?:\/\/[^\s<>`]+/g;
/** `<` (a placeholder would be read as a tag), `*`, and `_` except inside a word, where it cannot emphasise. */
const SPECIAL = /[<*]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu;

interface Part {
  text: string;
  verbatim: boolean;
}

function parts(s: string): Part[] {
  const out: Part[] = [];
  let from = 0;
  for (const m of s.matchAll(VERBATIM)) {
    out.push({ text: s.slice(from, m.index), verbatim: false }, { text: m[0], verbatim: true });
    from = m.index + m[0].length;
  }
  out.push({ text: s.slice(from), verbatim: false });
  return out;
}

function escapePlain(s: string, dollars: boolean): string {
  const out = s.replace(SPECIAL, "\\$&");
  return dollars ? out.replaceAll("$", "\\$") : out;
}

/** Plain text from the code as Markdown that shows it as it is. Code spans and URLs stay. */
export function escapeText(s: string): string {
  const all = parts(s);
  // GitHub reads a pair of dollars as math
  const dollars = all.reduce((n, p) => (p.verbatim ? n : n + p.text.split("$").length - 1), 0) > 1;
  return all.map((p) => (p.verbatim ? p.text : escapePlain(p.text, dollars))).join("");
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** `escapeText` for a table cell: one line, and no `|` that ends the cell, in code spans too. */
export function escapeCell(s: string): string {
  return escapeText(oneLine(s)).replaceAll("|", "\\|");
}

/** One line per paragraph. */
export function paragraphs(s: string): string {
  return s
    .split(/\n\s*\n/)
    .map((p) => escapeText(oneLine(p)))
    .join("\n\n");
}

export function firstSentence(s: string): string {
  const i = s.search(/\.\s/);
  return i < 0 ? s : s.slice(0, i + 1);
}

export function fullStop(s: string): string {
  return /[.!?]$/.test(s) ? s : `${s}.`;
}

export function codes(names: readonly string[]): string {
  return names.map((n) => `\`${n}\``).join(", ");
}

/** The anchor GitHub gives a heading, so links to the old headings keep working. */
export function githubSlug(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M} _-]/gu, "")
    .replaceAll(" ", "-");
}

export function fenced(language: string, body: string): string {
  return `\`\`\`${language}\n${body}\n\`\`\``;
}

export function table(head: readonly string[], rows: readonly (readonly string[])[]): string {
  const line = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;
  return [line(head), `|${head.map(() => "---").join("|")}|`, ...rows.map(line)].join("\n");
}

/** `text` with `body` between the lines <!-- name:start --> and <!-- name:end -->, each there exactly once. */
export function between(text: string, name: string, body: string, file: string): string {
  const [before, rest, ...more] = text.split(`<!-- ${name}:start -->`);
  const [, after, ...extra] = (rest ?? "").split(`<!-- ${name}:end -->`);
  if (after === undefined || more.length || extra.length || before?.includes(`<!-- ${name}:end -->`)) {
    throw new Error(`${file}: markers <!-- ${name}:start --> and <!-- ${name}:end --> are missing, doubled or out of order`);
  }
  return `${before}<!-- ${name}:start -->\n\n${body.trimEnd()}\n\n<!-- ${name}:end -->${after}`;
}
