// Validates the real question sets under evals/ (passes while there are none).
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uncoveredTools } from "../../scripts/evals/score.ts";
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
