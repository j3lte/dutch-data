// Which skill belongs to a source page: every data source has one, and that skill is about its tools.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SOURCE_SKILLS } from "../scripts/source-skills.ts";
import { sources } from "../src/app/registry.ts";

const data = sources.filter((s) => s.id !== "dutch-data");
const skills = join(import.meta.dirname, "..", "skills");

test("SOURCE_SKILLS in scripts/source-skills.ts names every data source, and nothing else", () => {
  expect(Object.keys(SOURCE_SKILLS).sort()).toEqual(data.map((s) => s.id).sort());
});

describe.each(data)("$id", (source) => {
  test("its skill exists and names one of its tools", () => {
    const skill = SOURCE_SKILLS[source.id];
    if (!skill) throw new Error(`add "${source.id}" to SOURCE_SKILLS in scripts/source-skills.ts`);
    const text = readFileSync(join(skills, skill, "SKILL.md"), "utf8");
    expect(source.tools.filter((t) => text.includes(`\`${t.name}`))).not.toBeEmpty();
  });
});
