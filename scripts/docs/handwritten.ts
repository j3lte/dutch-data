/** The part of a source page that a person writes, between the two generated blocks: what it must hold. */

const HEADINGS = ["## Example questions", "## Sample answers", "## Known limits"] as const;

export const SCAFFOLD = `${HEADINGS.map((h) => `${h}\n\nTODO`).join("\n\n")}\n`;

interface Line {
  text: string;
  /** Inside a fenced block, where `## ` and `- ` are output, not Markdown. */
  code: boolean;
  /** The language, on the line that opens a fence. */
  opens?: string;
}

function lines(markdown: string): Line[] {
  let open = false;
  return markdown.split("\n").map((text) => {
    const fence = /^\s*```(\S*)/.exec(text);
    if (!fence) return { text, code: open };
    open = !open;
    return { text, code: true, ...(open ? { opens: fence[1] } : {}) };
  });
}

/** A live source also names the time: "Answer on 2026-01-02 at 15:05:". */
const ANSWER = /^Answer on \d{4}-\d{2}-\d{2}(:|[ ,].*:)/;

/** The lines under each heading of level `prefix`, in order. */
function sections(all: readonly Line[], prefix: string): { heading: string; body: Line[] }[] {
  const out: { heading: string; body: Line[] }[] = [];
  for (const line of all) {
    if (!line.code && line.text.startsWith(prefix)) out.push({ heading: line.text.trim(), body: [] });
    else out.at(-1)?.body.push(line);
  }
  return out;
}

function bullets(body: readonly Line[]): number {
  return body.filter((l) => !l.code && /^[-*] \S/.test(l.text)).length;
}

function sampleProblems(body: readonly Line[]): string[] {
  const samples = sections(body, "### ");
  const problems = samples.length === 1 || samples.length === 2 ? [] : ["## Sample answers: 1 or 2 `###` questions"];
  for (const { heading, body: sample } of samples) {
    if (sample.filter((l) => l.opens === "sh").length !== 1) problems.push(`${heading}: exactly one \`sh\` block with the command`);
    if (!sample.some((l) => !l.code && ANSWER.test(l.text))) problems.push(`${heading}: a line that starts "Answer on YYYY-MM-DD:"`);
  }
  return problems;
}

const CHECKS: Readonly<Record<(typeof HEADINGS)[number], (body: readonly Line[]) => string[]>> = {
  "## Example questions": (body) => (bullets(body) >= 2 && bullets(body) <= 4 ? [] : ["## Example questions: 2 to 4 bullets"]),
  "## Sample answers": sampleProblems,
  "## Known limits": (body) => (bullets(body) ? [] : ["## Known limits: at least one bullet"]),
};

export function handwrittenProblems(markdown: string): string[] {
  if (/\bTODO\b/.test(markdown)) return ["a TODO is left"];
  const found = sections(lines(markdown), "## ");
  if (found.map((s) => s.heading).join() !== HEADINGS.join()) return [`the headings ${HEADINGS.join(", ")}, in this order`];
  return found.flatMap((s) => CHECKS[s.heading as (typeof HEADINGS)[number]](s.body));
}
