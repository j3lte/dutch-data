import { describe, expect, test } from "bun:test";
import {
  copyViolations,
  descriptionFromSkillMd,
  normalise,
  quotedPhrases,
  registryToolNames,
  validateRoutingCases,
  validateTriggerCases,
  validateUnique,
  type RoutingCase,
  type TriggerCase,
} from "../../scripts/evals/sets.ts";

const KNOWN: ReadonlySet<string> = new Set(["cbs-data", "tweede-kamer", "dutch-data", "wetten"]);
const TOOLS: ReadonlySet<string> = new Set(["cbs_population", "tk_motions"]);

function trig(over: Partial<TriggerCase> = {}): TriggerCase {
  return { id: "cbs-raak-01", vraag: "Hoeveel mensen wonen er in Zwolle?", verwacht: "cbs-data", soort: "raak", ...over };
}

function route(over: Partial<RoutingCase> = {}): RoutingCase {
  return { id: "route-01", vraag: "Population of Zwolle?", skills: ["cbs-data"], eerste_tool: ["cbs_population"], ...over };
}

describe("registryToolNames", () => {
  test("contains known tools", () => {
    const names = registryToolNames();
    expect(names.has("cbs_population")).toBe(true);
    expect(names.has("tk_motions")).toBe(true);
  });
});

describe("validateTriggerCases", () => {
  test("valid case", () => {
    expect(validateTriggerCases("cbs-data", [trig()], KNOWN)).toEqual([]);
  });

  test("valid bijna with null verwacht", () => {
    const c = trig({ id: "cbs-bijna-01", soort: "bijna", verwacht: null });
    expect(validateTriggerCases("cbs-data", [c], KNOWN)).toEqual([]);
  });

  test("not an array", () => {
    expect(validateTriggerCases("cbs-data", {}, KNOWN)).toHaveLength(1);
  });

  const bad: [string, unknown][] = [
    ["extra key", { ...trig(), extra: 1 }],
    ["missing key", { id: "cbs-raak-01", vraag: "x y", verwacht: "cbs-data" }],
    ["wrong type", trig({ vraag: 5 as unknown as string })],
    ["empty vraag", trig({ vraag: "" })],
    ["untrimmed vraag", trig({ vraag: " hoi " })],
    ["too long vraag", trig({ vraag: "a".repeat(401) })],
    ["leading dash", trig({ vraag: "-h" })],
    ["bad id pattern", trig({ id: "cbs-01" })],
    ["wrong prefix", trig({ id: "tk-raak-01" })],
    ["soort differs from id", trig({ soort: "bijna" })],
    ["unknown verwacht", trig({ verwacht: "nope" })],
    ["raak with other verwacht", trig({ verwacht: "wetten" })],
    ["raak with null verwacht", trig({ verwacht: null })],
    ["bijna verwacht equals file skill", trig({ id: "cbs-bijna-01", soort: "bijna" })],
    ["not an object", "x"],
  ];
  for (const [name, c] of bad) {
    test(`error: ${name}`, () => {
      expect(validateTriggerCases("cbs-data", [c], KNOWN).length).toBeGreaterThan(0);
    });
  }
});

describe("validateRoutingCases", () => {
  test("valid", () => {
    expect(validateRoutingCases([route()], KNOWN, TOOLS)).toEqual([]);
  });
  test("empty skills allowed, 3-digit id allowed", () => {
    expect(validateRoutingCases([route({ id: "route-123", skills: [] })], KNOWN, TOOLS)).toEqual([]);
  });
  const bad: [string, unknown][] = [
    ["bad id", route({ id: "route-1" })],
    ["unknown skill", route({ skills: ["nope"] })],
    ["empty eerste_tool", route({ eerste_tool: [] })],
    ["unknown tool", route({ eerste_tool: ["nope_tool"] })],
    ["extra key", { ...route(), x: 1 }],
    ["skills not strings", { ...route(), skills: [1] }],
    ["empty vraag", route({ vraag: "  " })],
  ];
  for (const [name, c] of bad) {
    test(`error: ${name}`, () => {
      expect(validateRoutingCases([c], KNOWN, TOOLS).length).toBeGreaterThan(0);
    });
  }
});

describe("validateUnique", () => {
  test("duplicate ids", () => {
    const errors = validateUnique([trig(), trig({ vraag: "Iets heel anders hier" })]);
    expect(errors.join("\n")).toContain("cbs-raak-01");
  });
  test("duplicate normalised question text", () => {
    const errors = validateUnique([trig(), trig({ id: "cbs-raak-02", vraag: "hoeveel mensen wonen er in zwolle" })]);
    expect(errors).toHaveLength(1);
  });
  test("unique passes", () => {
    expect(validateUnique([trig(), trig({ id: "cbs-raak-02", vraag: "Andere vraag over Utrecht" })])).toEqual([]);
  });
});

describe("normalise", () => {
  test.each([
    ["Hoeveel Café's?", "hoeveel cafe s"],
    ["  A--B  c ", "a b c"],
    ["ÉÉN", "een"],
    ["how did PVV vote on…", "how did pvv vote on"],
  ])("%s", (input, expected) => {
    expect(normalise(input)).toBe(expected);
  });
});

describe("quotedPhrases", () => {
  test("straight and curly quotes", () => {
    const d = 'Use when ("how did PVV vote on…", "wie zit er in de commissie") or “hoeveel zetels had de VVD” done.';
    expect(quotedPhrases(d)).toEqual(["how did PVV vote on…", "wie zit er in de commissie", "hoeveel zetels had de VVD"]);
  });
  test("none", () => {
    expect(quotedPhrases("no quotes here")).toEqual([]);
  });
});

describe("descriptionFromSkillMd", () => {
  test("plain scalar", () => {
    expect(descriptionFromSkillMd("---\nname: a\ndescription: Hello there\n---\nbody")).toBe("Hello there");
  });
  test("double-quoted with escapes", () => {
    expect(descriptionFromSkillMd('---\nname: a\ndescription: "Say \\"hi\\" now"\n---\n')).toBe('Say "hi" now');
  });
  test("single-quoted", () => {
    expect(descriptionFromSkillMd("---\nname: a\ndescription: 'it''s \"x\"'\n---\n")).toBe('it\'s "x"');
  });
  test("folded block", () => {
    expect(descriptionFromSkillMd("---\nname: a\ndescription: >\n  one\n  two\nother: 1\n---\n")).toBe("one two");
  });
  test("missing", () => {
    expect(descriptionFromSkillMd("---\nname: a\n---\n")).toBe("");
  });
});

describe("copyViolations", () => {
  const phrases = ["how did PVV vote on…", "agenda Tweede Kamer morgen", "stikstof"];
  const q = (id: string, vraag: string): TriggerCase => trig({ id, vraag });

  test("question contains a multi-word phrase", () => {
    const v = copyViolations([q("a", "Wat is de agenda Tweede Kamer morgen precies?")], phrases);
    expect(v).toEqual([{ id: "a", phrase: "agenda Tweede Kamer morgen" }]);
  });
  test("single-word phrase contained is allowed", () => {
    expect(copyViolations([q("a", "Wat zegt de wet over stikstof in Gelderland?")], phrases)).toEqual([]);
  });
  test("question inside the phrase", () => {
    expect(copyViolations([q("a", "how did PVV vote")], phrases)).toHaveLength(1);
  });
  test("Jaccard >= 0.7", () => {
    // 4 shared of 5 distinct words: 0.8
    expect(copyViolations([q("a", "agenda Tweede Kamer morgen avond")], ["agenda Tweede Kamer morgen"]).length).toBe(1);
  });
  test("unrelated passes", () => {
    expect(copyViolations([q("a", "Hoeveel inwoners heeft Zwolle?")], phrases)).toEqual([]);
  });
  test("works for routing cases too", () => {
    expect(copyViolations([route({ id: "route-01", vraag: "agenda Tweede Kamer morgen graag" })], phrases)).toHaveLength(1);
  });
});
