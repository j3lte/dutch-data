import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkIsolation } from "../../scripts/evals/isolation.ts";
import { parseTranscript, type InitInfo, type Transcript } from "../../scripts/evals/transcript.ts";

const PLUGIN_SKILLS: ReadonlySet<string> = new Set([
  "cbs-data",
  "dutch-data",
  "ndw",
  "rdw",
  "pdok",
  "luchtmeetnet",
  "knmi",
  "tenderned",
  "rijksfinancien",
  "woo",
  "duo",
  "rivm",
  "kiesraad",
  "rijksmonumenten",
  "overheidsorganisaties",
  "geneesmiddelen",
  "overheid-data",
  "politie-data",
  "rechtspraak",
  "rws",
  "tweede-kamer",
  "wetten",
]);
const OPTS = { pluginSkills: PLUGIN_SKILLS, personalSkills: new Set(["my-skill"]) };

function load(name: string): Transcript {
  const lines = readFileSync(join(import.meta.dirname, "..", "fixtures", "evals", name), "utf8").split("\n");
  return parseTranscript(lines, PLUGIN_SKILLS);
}

function mutate(change: (init: InitInfo, t: Transcript) => void): string[] {
  const t = load("skill-then-tool.jsonl");
  if (!t.init) throw new Error("fixture has no init");
  change(t.init, t);
  return checkIsolation(t, OPTS);
}

describe("checkIsolation", () => {
  for (const name of ["skill-then-tool.jsonl", "tool-without-skill.jsonl", "no-tool.jsonl"]) {
    test(`fixture ${name} is clean`, () => {
      expect(checkIsolation(load(name), OPTS)).toEqual([]);
    });
  }

  test("no init message", () => {
    expect(checkIsolation(parseTranscript([], PLUGIN_SKILLS), OPTS)).toHaveLength(1);
  });

  test("extra mcp server", () => {
    const p = mutate((i) => i.mcpServers.push({ name: "other", status: "connected" }));
    expect(p.join("\n")).toContain("mcp");
  });

  test("mcp server not connected", () => {
    const p = mutate((i) => {
      const s = i.mcpServers[0];
      if (s) s.status = "failed";
    });
    expect(p.join("\n")).toContain("connected");
  });

  test("non-builtin extra plugin", () => {
    const p = mutate((i) => i.plugins.push({ name: "x", path: "/somewhere", source: "x@inline" }));
    expect(p.join("\n")).toContain("plugin");
  });

  test("dutch-data plugin from the wrong source", () => {
    const p = mutate((i) => {
      for (const pl of i.plugins) if (pl.name === "dutch-data") pl.source = "dutch-data@marketplace";
    });
    expect(p.join("\n")).toContain("plugin");
  });

  test("memory paths present", () => {
    const p = mutate((i) => {
      i.memoryPaths = { auto: "/x" };
    });
    expect(p.join("\n")).toContain("memory");
  });

  test("empty memory paths are fine", () => {
    expect(mutate((i) => (i.memoryPaths = {}))).toEqual([]);
  });

  test("hook events", () => {
    const p = mutate((_i, t) => (t.hookEvents = 1));
    expect(p.join("\n")).toContain("hook");
  });

  test("foreign namespaced skill", () => {
    const p = mutate((i) => i.skills.push("other:skill"));
    expect(p.join("\n")).toContain("other:skill");
  });

  test("missing plugin skill", () => {
    const p = mutate((i) => (i.skills = i.skills.filter((s) => s !== "dutch-data:wetten")));
    expect(p.join("\n")).toContain("dutch-data:wetten");
  });

  test("personal skill", () => {
    const p = mutate((i) => i.skills.push("my-skill"));
    expect(p.join("\n")).toContain("my-skill");
  });
});
