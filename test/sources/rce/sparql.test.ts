import { describe, expect, test } from "bun:test";
import { conceptRef, literal, monumentNumber, textWords } from "../../../src/sources/rce/sparql.ts";

/** Reads a SPARQL "…" literal back as the server would: it must be one literal, closed only at its end. */
function readLiteral(s: string): string {
  const m = /^"((?:[^"\\\n\r]|\\["\\])*)"$/.exec(s);
  if (!m) throw new Error(`not a closed literal: ${s}`);
  return (m[1] as string).replace(/\\(["\\])/g, "$1");
}

describe("literal: hostile input stays inside one string literal", () => {
  const cases: [string, string, string][] = [
    ["quote", 'a" } INSERT DATA { <x> <y> "b', 'a" } INSERT DATA { <x> <y> "b'],
    ["backslash at the end", "abc\\", "abc\\"],
    ["backslash quote", 'a\\" . }', 'a\\" . }'],
    ["newlines and tab", "a\nb\r\nc\td", "a b  c d"],
    ["NUL, DEL, line separators", "a\u0000b\u007fc\u2028d\u2029e\u0085f", "a b c d e f"],
    ["unicode escape for a quote", "\\u0022 } #", "\\u0022 } #"],
    ["doubled unicode escape", "\\\\u0022\\U00000022", "\\\\u0022\\U00000022"],
    ["braces and comment", "} # { ?s ?p ?o", "} # { ?s ?p ?o"],
    ["regex syntax is plain text", ".*(a|b)$", ".*(a|b)$"],
    ["lone surrogate", "a\ud800b", "a\ufffdb"],
  ];
  test.each(cases)("%s", (_name, input, expected) => {
    expect(readLiteral(literal(input))).toBe(expected);
  });
});

test.each([
  ["518422", "518422"],
  [" 518 422 ", "518422"],
  ["518.422", "518422"],
  ["rijksmonument 518422", "518422"],
  ["nr. 9", "9"],
  ["0", undefined],
  ["12a", undefined],
  ['1" } #', undefined],
  ["", undefined],
  ["12345678", undefined],
])("monumentNumber(%p)", (input, expected) => {
  expect(monumentNumber(input)).toBe(expected);
});

test("conceptRef only takes a concept uuid", () => {
  expect(conceptRef("https://data.cultureelerfgoed.nl/term/id/rn/2/fea024ba-83a0-4418-afbe-3b7b4588797e")).toBe("rm:fea024ba-83a0-4418-afbe-3b7b4588797e");
  expect(conceptRef("https://data.cultureelerfgoed.nl/term/id/rn/2/x> } #")).toBeUndefined();
  expect(conceptRef("https://example.org/fea024ba-83a0-4418-afbe-3b7b4588797e")).toBeUndefined();
});

test("textWords: lower case, at most 6, no empty words", () => {
  expect(textWords('  Art  Nouveau, "tegels" ')).toEqual(["art", "nouveau", "tegels"]);
  expect(textWords("P.J.H. Cuypers")).toEqual(["p.j.h.", "cuypers"]);
  expect(textWords("a b c d e f g h")).toHaveLength(6);
  expect(textWords(' " , ')).toEqual([]);
});
