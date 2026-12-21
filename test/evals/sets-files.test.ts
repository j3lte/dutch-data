// Validates the real question sets under evals/ (passes while there are none).
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAMILIES, toolFamily, uncoveredTools } from "../../scripts/evals/score.ts";
import { loadSets, registryToolNames } from "../../scripts/evals/sets.ts";

const root = join(import.meta.dirname, "..", "..");
const sets = loadSets(root);

describe("evals/ files", () => {
  test("every set file is valid, ids and questions unique, no copied description phrases", () => {
    expect(sets.errors).toEqual([]);
  });

  test("every registry tool is some routing case's first expected tool", () => {
    if (sets.routing.length === 0) return;
    const missing = uncoveredTools(registryToolNames(), sets.routing);
    if (missing.length > 0) throw new Error(`tools in no routing case's eerste_tool (see evals/README.md): ${missing.join(", ")}`);
  });

  test("every registry tool belongs to a scored routing family", () => {
    const families: readonly string[] = FAMILIES;
    const orphans = [...registryToolNames()].filter((t) => !families.includes(toolFamily(t)));
    expect(orphans).toEqual([]);
  });

  test("every routing family has registry tools", () => {
    const derived = new Set([...registryToolNames()].map(toolFamily));
    expect(FAMILIES.filter((f) => !derived.has(f))).toEqual([]);
  });

  test("loading works with an empty or missing evals directory", () => {
    const tmp = mkdtempSync(join(tmpdir(), "dd-sets-"));
    try {
      mkdirSync(join(tmp, "skills", "wetten"), { recursive: true });
      writeFileSync(join(tmp, "skills", "wetten", "SKILL.md"), "---\nname: wetten\ndescription: x\n---\n");
      const empty = loadSets(tmp);
      expect(empty.errors).toEqual([]);
      expect(empty.triggers.size).toBe(0);
      expect(empty.routing).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
