import { describe, expect, test } from "bun:test";
import { changesetBody, changesetProblems, MAX_CHARS, MAX_LINES } from "../scripts/check-changesets.ts";

const HEAD = '---\n"@j3lte/dutch-data": minor\n---\n\n';

describe("changesetBody", () => {
  test("the text after the front matter, trimmed", () => {
    expect(changesetBody(`${HEAD}New source \`x\`.\n`)).toBe("New source `x`.");
  });
  test("an empty changeset has an empty body", () => {
    expect(changesetBody("---\n---\n")).toBe("");
  });
});

describe("changesetProblems", () => {
  test("a short entry passes", () => {
    expect(changesetProblems("a.md", `${HEAD}New tool \`x_y\`: does z.\n\n- one\n- two\n`)).toEqual([]);
  });
  test(`more than ${MAX_CHARS} characters fails, naming the file and the count`, () => {
    const [p] = changesetProblems("long.md", `${HEAD}${"a".repeat(MAX_CHARS + 1)}\n`);
    expect(p).toContain("long.md");
    expect(p).toContain(`${MAX_CHARS + 1} characters`);
  });
  test(`more than ${MAX_LINES} lines fails; blank lines don't count`, () => {
    const seven = Array.from({ length: MAX_LINES + 1 }, (_, i) => `- ${i}`).join("\n");
    expect(changesetProblems("lines.md", `${HEAD}${seven}\n`)[0]).toContain(`${MAX_LINES + 1} lines`);
    expect(changesetProblems("ok.md", `${HEAD}one\n\n\n\ntwo\n`)).toEqual([]);
  });
  test("characters are code points (ë counts once)", () => {
    expect(changesetProblems("nl.md", `${HEAD}${"ë".repeat(MAX_CHARS)}\n`)).toEqual([]);
  });
});
